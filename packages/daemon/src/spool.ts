/**
 * Spool ingestion: hook-emitted event files -> `events` rows.
 *
 * Each spool file is one hook firing: the hook JSON payload (as Claude Code
 * wrote it to the script's stdin) followed by a final `_lzo` envelope line
 * (surface hints + timestamp). Files are deleted only AFTER the rows they
 * produced are durable (Writer.isDurable) — at-least-once, made harmless by
 * filename-derived deterministic ids. Until then they are "in flight" and
 * not queued again. Events from lazyobserver's own runs (the eod distiller)
 * are dropped: hooks installed before the LAZYOBSERVER_SKIP guard still
 * fire for them.
 */
import { mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

import {
  extractRefs,
  formatRefs,
  isSelfCaptureSession,
  loadConfig,
  paths,
  redactRecord,
  redactSecrets,
  redactText,
  type Config,
} from "@lazyobserver/core";

import { Attributor } from "./attribution.js";
import type { EventRow, Writer } from "./ingest/writer.js";
import { embeddingText, isMemFile, type MemWrite } from "./memwrite.js";

const PAYLOAD_CAP = 8 * 1024;

const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

interface LzoEnvelope {
  term?: string;
  bundle?: string;
  /** LAZYOBSERVER_TASK_ID from the SESSION's env (set by `lzo work`) */
  task?: string;
  ts?: number;
}

export interface SpoolEvent {
  payload: Record<string, unknown>;
  envelope: LzoEnvelope;
}

/** Parse a spool file: JSON payload + trailing `{"_lzo":{...}}` line. */
export function parseSpoolFile(content: string): SpoolEvent | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const lastNl = trimmed.lastIndexOf("\n");
  let payloadPart = trimmed;
  let envelope: LzoEnvelope = {};
  if (lastNl >= 0) {
    const lastLine = trimmed.slice(lastNl + 1);
    try {
      const parsed = JSON.parse(lastLine) as { _lzo?: LzoEnvelope };
      if (parsed._lzo) {
        envelope = parsed._lzo;
        payloadPart = trimmed.slice(0, lastNl);
      }
    } catch {
      /* no envelope — whole content is payload */
    }
  }
  try {
    return {
      payload: JSON.parse(payloadPart) as Record<string, unknown>,
      envelope,
    };
  } catch {
    return null;
  }
}

export function surfaceFromEnvelope(env: LzoEnvelope): string {
  const term = (env.term ?? "").toLowerCase();
  const bundle = (env.bundle ?? "").toLowerCase();
  if (term.includes("vscode") || bundle.includes("vscode")) return "vscode";
  if (term || bundle) return "cli";
  return "unknown";
}

function kindAndActor(payload: Record<string, unknown>): {
  kind: string;
  actor: string;
} {
  const event = String(payload.hook_event_name ?? "unknown");
  switch (event) {
    case "UserPromptSubmit":
      return { kind: "prompt", actor: "user" };
    case "PostToolUse": {
      const tool = String(payload.tool_name ?? "");
      if (FILE_EDIT_TOOLS.has(tool)) return { kind: "file_edit", actor: "agent" };
      if (tool === "Bash") return { kind: "command", actor: "agent" };
      return { kind: "tool_call", actor: "agent" };
    }
    case "SessionStart":
      return { kind: "session_start", actor: "system" };
    case "SessionEnd":
      return { kind: "session_end", actor: "system" };
    case "Stop":
      return { kind: "stop", actor: "system" };
    case "SubagentStop":
      return { kind: "subagent_stop", actor: "system" };
    case "PreCompact":
      return { kind: "pre_compact", actor: "system" };
    default:
      return { kind: event.toLowerCase(), actor: "system" };
  }
}

const STR_CAP = 300;
const OUTPUT_HEAD = 400;

const cut = (v: unknown, n: number): unknown =>
  typeof v === "string" && v.length > n ? v.slice(0, n) : v;

/**
 * A value with every string cut to `n` chars, arrays to their first 5
 * items, and nesting below 3 levels dropped (Stop events carried a 2.9 KB
 * background_tasks array on average).
 */
function cutStrings(o: unknown, n: number, depth = 0): unknown {
  if (typeof o === "string") return cut(o, n);
  if (!o || typeof o !== "object") return o;
  if (depth >= 3) return "[…]";
  if (Array.isArray(o)) return o.slice(0, 5).map((x) => cutStrings(x, Math.min(n, 120), depth + 1));
  return Object.fromEntries(
    Object.entries(o as Record<string, unknown>).map(([k, v]) => [k, cutStrings(v, depth ? Math.min(n, 120) : n, depth + 1)]),
  );
}

/**
 * The part of a hook payload worth keeping. Bash: the command, its
 * description and the head of stdout/stderr (refs are extracted before
 * this). Other tools: the input, no response. Prompts and file edits stay
 * whole (capPayload bounds them); every other string is cut to 300 chars.
 */
export function slimPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const event = String(payload.hook_event_name ?? "");
  if (event === "UserPromptSubmit") return payload;
  const tool = String(payload.tool_name ?? "");
  if (event === "PostToolUse" && FILE_EDIT_TOOLS.has(tool)) return payload;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === "tool_input" || k === "tool_response") continue;
    out[k] = cutStrings(v, STR_CAP);
  }
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  if (event === "PostToolUse" && tool === "Bash") {
    out.tool_input = {
      command: cut(input.command, 2_000),
      ...(input.description ? { description: cut(input.description, STR_CAP) } : {}),
    };
    const r = (payload.tool_response ?? {}) as Record<string, unknown>;
    const resp: Record<string, unknown> = {};
    if (typeof r.stdout === "string") resp.stdout = r.stdout.slice(0, OUTPUT_HEAD);
    if (typeof r.stderr === "string" && r.stderr) resp.stderr = r.stderr.slice(0, 200);
    if (r.interrupted) resp.interrupted = true;
    out.tool_response = resp;
  } else if (payload.tool_input !== undefined) {
    out.tool_input = cutStrings(input, STR_CAP);
  }
  return out;
}

/** Commits and PRs a Bash hook event made, as the refs column value. */
function refsOf(payload: Record<string, unknown>): string {
  if (payload.tool_name !== "Bash") return "";
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  const r = (payload.tool_response ?? {}) as Record<string, unknown>;
  const output = [r.stdout, r.stderr].filter((x) => typeof x === "string").join("\n");
  return formatRefs(extractRefs(String(input.command ?? ""), output));
}

function capPayload(payload: Record<string, unknown>): string {
  const full = JSON.stringify(payload);
  if (full.length <= PAYLOAD_CAP) return full;
  // Keep the identifying fields, truncating every unbounded string —
  // the result must be VALID JSON BY CONSTRUCTION. (Blind-slicing the
  // stringified object once cut a huge prompt mid-string; the invalid row
  // then broke every consumer that parsed payloads.)
  const slim: Record<string, unknown> = {
    _truncated: true,
    _bytes: full.length,
  };
  for (const key of ["hook_event_name", "session_id", "cwd", "tool_name"]) {
    if (payload[key] !== undefined) slim[key] = payload[key];
  }
  if (typeof payload.prompt === "string") {
    slim.prompt = payload.prompt.slice(0, 2000);
  }
  const input = payload.tool_input as Record<string, unknown> | undefined;
  if (input) {
    slim.tool_input = {
      file_path: input.file_path,
      command: typeof input.command === "string" ? input.command.slice(0, 2000) : undefined,
      description: typeof input.description === "string" ? input.description.slice(0, 500) : undefined,
    };
  }
  const out = JSON.stringify(slim);
  // belt-and-braces: if somehow still over cap, drop to a minimal valid object
  return out.length <= PAYLOAD_CAP
    ? out
    : JSON.stringify({
        _truncated: true,
        _bytes: full.length,
        hook_event_name: payload.hook_event_name,
        session_id: payload.session_id,
      });
}

/** Is this event from one of lazyobserver's own runs? By cwd or transcript path. */
function fromOwnRun({ payload }: SpoolEvent): boolean {
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  return isSelfCaptureSession({ cwd: str(payload.cwd), transcriptPath: str(payload.transcript_path) });
}

export function toEventRow(
  fileName: string,
  evt: SpoolEvent,
  cfg: Config,
  attributor: Attributor = new Attributor(),
): EventRow {
  const raw = evt.payload;
  const { kind, actor } = kindAndActor(raw);
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  const sessionId = String(raw.session_id ?? "");
  if (kind === "prompt" && typeof raw.prompt === "string") attributor.notePrompt(sessionId, raw.prompt);
  // worktrees and subdirectories count as their main repo; branch from git at the cwd
  const at = attributor.resolve(cfg, { sessionId, cwd: cwd || undefined });
  const refs = refsOf(raw);
  const payload = slimPayload(raw);
  return {
    id: fileName.replace(/^evt-/, "").replace(/\.json$/, ""),
    ts: evt.envelope.ts ?? Date.now(),
    session_id: String(payload.session_id ?? ""),
    surface: surfaceFromEnvelope(evt.envelope),
    actor,
    kind,
    repo: at.repo,
    workspace: at.workspace,
    branch: at.branch,
    task_id: String(evt.envelope.task ?? ""),
    // field by field, before the cap: a pattern run over the serialized JSON
    // could span two fields and swallow the structure between them
    payload: capPayload(
      cfg.settings.redaction.enabled ? (JSON.parse(redactText(JSON.stringify(payload)).text) as Record<string, unknown>) : payload,
    ),
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    ticket: at.ticket,
    step: at.step,
    repo_id: at.repo_id,
    refs,
  };
}

/** A `lzo tag` request: set or override a session's ticket and step. */
export interface TagRequest {
  session_id: string;
  ticket?: string;
  step?: string;
  ts?: number;
}

export function isTagFile(name: string): boolean {
  return name.startsWith("tag-") && name.endsWith(".json");
}

let sharedAttributor: Promise<Attributor> | null = null;
/** One Attributor per process when the caller passes none (tags loaded once). */
function defaultAttributor(): Promise<Attributor> {
  sharedAttributor ??= (async () => {
    const a = new Attributor();
    await a.load();
    return a;
  })();
  return sharedAttributor;
}

/** spool files whose rows are queued but not yet durable: name -> mark */
const inFlight = new WeakMap<Writer, Map<string, number>>();

/** failed attempts per mem file; a file that keeps failing is parked */
const memFailures = new Map<string, number>();
const MEM_MAX_ATTEMPTS = 5;

/** Move a spool file that cannot be ingested to $LAZYOBSERVER_HOME/parked/. */
async function parkSpoolFile(dir: string, file: string, why: unknown): Promise<void> {
  const parked = path.join(paths.home(), "parked");
  await mkdir(parked, { recursive: true });
  await rename(path.join(dir, file), path.join(parked, file)).catch(() => undefined);
  memFailures.delete(file);
  console.error(`[spool] parked ${file} -> ${parked}:`, why);
}

/**
 * One sweep: parse every new spool file and queue its rows, flush (unless
 * `flush: false` — the daemon's timer flushes), then delete the files whose
 * rows are durable.
 */
export async function processSpoolOnce(
  writer: Writer,
  opts: { flush?: boolean; attributor?: Attributor } = {},
): Promise<number> {
  const attributor = opts.attributor ?? (await defaultAttributor());
  const dir = paths.spool();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  const waiting = inFlight.get(writer) ?? new Map<string, number>();
  inFlight.set(writer, waiting);
  // while writes are paused (low disk) new files stay on disk, unqueued
  const fresh = writer.paused ? [] : entries.filter((f) => !waiting.has(f));

  const cfgForRedaction = await loadConfig();
  const redactionOn = cfgForRedaction.settings.redaction.enabled;

  // memory-plane writes queued by MCP / import / eod (single-writer protocol)
  const memFiles = fresh.filter(isMemFile);
  let memIngested = 0;
  for (const file of memFiles) {
    let content: string;
    let write: MemWrite;
    try {
      content = await readFile(path.join(dir, file), "utf8");
    } catch {
      continue; // renamed away or unreadable right now — next sweep
    }
    try {
      write = JSON.parse(content) as MemWrite;
    } catch (err) {
      await parkSpoolFile(dir, file, err); // never parsable: no retry
      continue;
    }
    try {
      if (write.table === "sessions" && typeof write.row?.id === "string") {
        const summary = String(write.row.summary ?? "");
        await writer.setSessionSummary(write.row.id, redactionOn ? redactSecrets(summary).text : summary);
        writer.touchSession({ id: write.row.id });
        waiting.set(file, writer.mark());
      } else if (write.table === "events" && typeof write.row?.id === "string") {
        // events carry no vector — go through the batched event queue
        const row = redactionOn ? redactRecord(write.row).row : write.row;
        writer.queueEvent(row as unknown as EventRow);
        waiting.set(file, writer.mark());
      } else {
        if (write.table && write.row && typeof write.row.id === "string") {
          const row = redactionOn ? redactRecord(write.row).row : write.row;
          // commits on the write lane before returning
          await writer.upsertMemoryRow(write.table, row, embeddingText(write.table, row));
        }
        await unlink(path.join(dir, file)).catch(() => undefined);
      }
      memIngested++;
      memFailures.delete(file);
    } catch (err) {
      // not committed right now: retry next sweep, park after MEM_MAX_ATTEMPTS
      const n = (memFailures.get(file) ?? 0) + 1;
      memFailures.set(file, n);
      if (n >= MEM_MAX_ATTEMPTS) await parkSpoolFile(dir, file, err);
    }
  }

  const cfg = cfgForRedaction; // one config read per sweep
  let ingested = 0;
  // tags first: they attribute the events of the same sweep
  for (const file of fresh.filter(isTagFile).sort()) {
    try {
      const tag = JSON.parse(await readFile(path.join(dir, file), "utf8")) as TagRequest;
      if (tag.session_id && (tag.ticket || tag.step)) {
        await attributor.applyTag(tag.session_id, { ticket: tag.ticket, step: tag.step });
        const at = attributor.resolve(cfg, { sessionId: tag.session_id });
        const ts = tag.ts ?? Date.now();
        writer.queueEvent({
          id: file.replace(/\.json$/, ""), ts, session_id: tag.session_id, surface: "", actor: "user",
          kind: "tag", repo: "", workspace: "", branch: "", task_id: "",
          payload: JSON.stringify({ ticket: tag.ticket ?? "", step: tag.step ?? "" }),
          tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: at.ticket, step: at.step, repo_id: "", refs: "",
        });
        writer.touchSession({ id: tag.session_id, ticket: at.ticket, ticket_source: at.ticket_source, step: at.step });
      }
      waiting.set(file, writer.mark());
      ingested++;
    } catch {
      /* unreadable right now — retry next sweep */
    }
  }

  const files = fresh.filter((f) => f.startsWith("evt-") && f.endsWith(".json"));
  for (const file of files) {
    try {
      const content = await readFile(path.join(dir, file), "utf8");
      const evt = parseSpoolFile(content);
      if (evt && !fromOwnRun(evt)) {
        const row = toEventRow(file, evt, cfg, attributor);
        writer.queueEvent(row);
        if (row.session_id) {
          writer.touchSession({
            id: row.session_id,
            started_at: row.ts,
            ended_at: row.ts,
            repo: row.repo,
            workspace: row.workspace,
            branch: row.branch,
            surface: row.surface !== "unknown" ? row.surface : "",
            ticket: row.ticket,
            ticket_source: row.ticket ? attributor.resolve(cfg, { sessionId: row.session_id, cwd: String(evt.payload.cwd ?? "") || undefined }).ticket_source : "",
            step: row.step,
            repo_id: row.repo_id,
          });
        }
      }
      // unparsable and own-run files are released too (never re-loop)
      waiting.set(file, writer.mark());
      ingested++;
    } catch {
      /* unreadable right now — retry next sweep */
    }
  }

  if ((opts.flush ?? true) && waiting.size > 0) await writer.flush();
  for (const [file, mark] of waiting) {
    if (!writer.isDurable(mark)) continue;
    await unlink(path.join(dir, file)).catch(() => undefined);
    waiting.delete(file);
  }
  return ingested + memIngested;
}

/**
 * Delete temp files abandoned in the spool: a hook killed mid-write leaves
 * `.tmp.XXXXXXXXXX`, queueMemWrite writes `.<name>.tmp`. Younger ones may
 * still be renamed into place, so only files older than `maxAgeMs` go.
 */
export async function cleanStaleSpoolTmp(
  dir: string = paths.spool(),
  maxAgeMs: number = 60 * 60 * 1000,
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(".tmp.") && !(name.startsWith(".") && name.endsWith(".tmp"))) continue;
    const file = path.join(dir, name);
    try {
      if (Date.now() - (await stat(file)).mtimeMs < maxAgeMs) continue;
      await unlink(file);
      removed++;
    } catch {
      /* renamed or removed meanwhile */
    }
  }
  return removed;
}

/** evt-/mem- files waiting in the spool (health) */
export async function spoolBacklog(dir: string = paths.spool()): Promise<number> {
  try {
    return (await readdir(dir)).filter(
      (f) => (f.startsWith("evt-") || f.startsWith("mem-") || f.startsWith("tag-")) && f.endsWith(".json"),
    ).length;
  } catch {
    return 0;
  }
}
