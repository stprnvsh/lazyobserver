/**
 * One-time backfill (`lzo migrate --backfill`), run while the daemon is
 * stopped (it writes LanceDB directly).
 *
 * From the transcripts still on disk it builds, per session, a timeline of
 * (time, branch, ticket, repo) and the usage of every assistant message,
 * then:
 *  - recovers messages the store lacks (the capture loss before 11-23),
 *    embedded, with the tailer's ids and redaction;
 *  - sets branch and ticket on every message, and branch, ticket, repo id
 *    and refs on every event, from the nearest timeline line of its session
 *    (never from what is checked out today); api_request rows get their
 *    session's repo;
 *  - writes the usage ledger (use-<message id>) and recomputes the session
 *    totals from it, plus the session's ticket fields.
 * Rows that would not change are not written, so a second run is a no-op.
 */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import {
  chunkText,
  collapseDuplicates,
  extractRefs,
  formatRefs,
  isSelfCaptureSession,
  redactSecrets,
  repoIdOf,
  resolveMainRepo,
  Store,
  TABLES,
  ticketFromBranch,
  ticketFromPath,
  ticketsInText,
  type Config,
  type TableName,
} from "@lazyobserver/core";

import { Attributor, type Attribution } from "./attribution.js";
import type { EmbedFn } from "./ingest/writer.js";
import { parseTranscriptLine } from "./transcript/parser.js";

export interface BackfillOptions {
  cfg: Config;
  roots: { profile: string; dir: string }[];
  embed: EmbedFn;
  /** transcripts last modified before this (epoch ms) are skipped */
  since?: number;
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface BackfillResult {
  transcripts: number;
  lines: number;
  messagesRecovered: number;
  messagesAttributed: number;
  eventsAttributed: number;
  usageRows: number;
  sessionsUpdated: number;
  /** duplicate rows collapsed per table */
  collapsed: Record<string, number>;
}

interface Point extends Attribution {
  ts: number;
}

interface Usage {
  session: string;
  ts: number;
  in: number;
  out: number;
  cacheRead: number;
  cacheCreation: number;
  model: string;
}

type Row = Record<string, unknown>;

const BATCH = 2_000;
const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** The timeline point nearest to `ts` (a hook fires a moment before its line). */
function nearest(points: Point[] | undefined, ts: number): Point | undefined {
  if (!points || points.length === 0) return undefined;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].ts < ts) lo = mid + 1;
    else hi = mid;
  }
  const after = points[lo];
  const before = points[lo - 1];
  if (!before) return after;
  return Math.abs(after.ts - ts) < Math.abs(ts - before.ts) ? after : before;
}

function plain(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v && typeof v === "object" && typeof (v as { length?: unknown }).length === "number" ? Array.from(v as ArrayLike<number>) : v;
  }
  return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The columns of `cols` the table has (a dry run on an unmigrated store lacks the new ones). */
async function existing(tbl: { schema(): Promise<{ fields: { name: string }[] }> }, cols: string[]): Promise<string[]> {
  const have = new Set((await tbl.schema()).fields.map((f) => f.name));
  return cols.filter((c) => have.has(c));
}

/** Rewrite whole rows with `patches` applied (read back by id, vectors kept). */
async function applyPatches(store: Store, table: TableName, patches: Map<string, Row>): Promise<void> {
  const tbl = await store.table(table);
  const ids = [...patches.keys()];
  for (let i = 0; i < ids.length; i += BATCH) {
    const chunk = ids.slice(i, i + BATCH);
    const rows = (await tbl.query().where(`id IN (${chunk.map(quote).join(",")})`).toArray()) as Row[];
    // one row per id: a duplicate in the source multiplies the target
    const merged = new Map<string, Row>();
    for (const r of rows) merged.set(String(r.id), { ...plain(r), ...patches.get(String(r.id)) });
    if (merged.size) await tbl.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([...merged.values()]);
  }
}

/** Only the fields that differ from the stored row. */
function diff(row: Row, want: Row): Row | null {
  const patch: Row = {};
  for (const [k, v] of Object.entries(want)) {
    if (v === undefined) continue;
    const have = row[k];
    if (typeof v === "number" ? Math.abs(Number(have) - v) > 1e-9 : (have ?? "") !== v) patch[k] = v;
  }
  return Object.keys(patch).length ? patch : null;
}

export async function backfill(store: Store, opts: BackfillOptions): Promise<BackfillResult> {
  const log = opts.log ?? (() => undefined);
  const result: BackfillResult = {
    transcripts: 0, lines: 0, messagesRecovered: 0, messagesAttributed: 0,
    eventsAttributed: 0, usageRows: 0, sessionsUpdated: 0, collapsed: {},
  };
  const redact = opts.cfg.settings.redaction.enabled;
  if (!opts.dryRun) {
    await store.migrate();
    // rows sharing an id: collapse them once, before any rewrite multiplies them
    const collapsed = await collapseDuplicates(store);
    for (const [t, n] of Object.entries(collapsed)) log(`${t}: ${n} duplicate row(s) collapsed`);
    result.collapsed = collapsed;
  }

  const msgTbl = await store.table(TABLES.messages);
  const stored = new Map<string, Row>();
  const msgCols = await existing(msgTbl, ["id", "session_id", "ts", "branch", "ticket"]);
  for (const r of (await msgTbl.query().select(msgCols).toArray()) as Row[]) {
    stored.set(String(r.id), { branch: null, ticket: null, ...r });
  }

  // 1. read the transcripts: timelines, missing messages, usage
  const timelines = new Map<string, Point[]>();
  const usage = new Map<string, Usage>();
  const missing: Row[] = [];
  // `lzo tag` overrides already recorded apply to history too
  const attributor = new Attributor();
  await attributor.load();
  for (const root of opts.roots) {
    let entries;
    try {
      entries = await readdir(root.dir, { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const file = path.join(e.parentPath, e.name);
      if (isSelfCaptureSession({ transcriptPath: file })) continue;
      try {
        if ((await stat(file)).mtimeMs < (opts.since ?? 0)) continue;
      } catch {
        continue;
      }
      result.transcripts++;
      const rl = readline.createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.includes('"sessionId"')) continue;
        const { messages, meta } = parseTranscriptLine(line);
        if (!meta || meta.ts === undefined) continue;
        if (isSelfCaptureSession({ cwd: meta.cwd })) continue;
        result.lines++;
        for (const m of messages) if (m.role === "user") attributor.notePrompt(meta.sessionId, m.text);
        const at = attributor.resolve(opts.cfg, { sessionId: meta.sessionId, cwd: meta.cwd, branch: meta.gitBranch }, { gitBranch: false });
        const points = timelines.get(meta.sessionId) ?? [];
        points.push({ ...at, ts: meta.ts });
        timelines.set(meta.sessionId, points);
        if (meta.usage) {
          const prev = usage.get(meta.usage.id);
          usage.set(meta.usage.id, {
            session: meta.sessionId,
            ts: prev?.ts ?? meta.ts,
            in: Math.max(prev?.in ?? 0, meta.usage.input),
            out: Math.max(prev?.out ?? 0, meta.usage.output),
            cacheRead: Math.max(prev?.cacheRead ?? 0, meta.usage.cacheRead),
            cacheCreation: Math.max(prev?.cacheCreation ?? 0, meta.usage.cacheCreation),
            model: meta.model ?? prev?.model ?? "",
          });
        }
        for (const m of messages) {
          for (const chunk of chunkText(m.text)) {
            const id = `${m.uuid}#${m.blockIx}#${chunk.seq}`;
            if (stored.has(id)) continue;
            stored.set(id, { id, session_id: m.sessionId, ts: m.ts });
            missing.push({
              id, session_id: m.sessionId, ts: m.ts, role: m.role, seq: chunk.seq,
              content: redact ? redactSecrets(chunk.text).text : chunk.text,
              repo: at.repo, profile: root.profile, branch: at.branch, ticket: at.ticket,
            });
          }
        }
      }
    }
  }
  for (const points of timelines.values()) points.sort((a, b) => a.ts - b.ts);
  result.messagesRecovered = missing.length;
  log(`transcripts: ${result.transcripts}, lines ${result.lines}, sessions ${timelines.size}, messages to recover ${missing.length}`);

  // 2. messages: attribution of stored rows
  const msgPatches = new Map<string, Row>();
  for (const r of stored.values()) {
    if (!("branch" in r)) continue; // recovered just now: attributed already
    const p = nearest(timelines.get(String(r.session_id)), Number(r.ts));
    if (!p) continue;
    const patch = diff(r, { branch: p.branch, ticket: p.ticket });
    if (patch) msgPatches.set(String(r.id), patch);
  }
  result.messagesAttributed = msgPatches.size;

  // 3. events: attribution, refs, api_request repo
  const evTbl = await store.table(TABLES.events);
  const evRows = (await evTbl
    .query()
    .select(await existing(evTbl, ["id", "ts", "session_id", "kind", "repo", "workspace", "branch", "ticket", "step", "repo_id", "refs"]))
    .toArray()) as Row[];
  const refsById = new Map<string, string>();
  /** sessions without a transcript: each prompt starts a turn (its one ticket, or none) */
  const promptTurns = new Map<string, { ts: number; ticket: string }[]>();
  for (const r of (await evTbl
    .query()
    .where("(kind = 'command' AND (payload LIKE '%commit%' OR payload LIKE '%/pull/%')) OR kind = 'prompt'")
    .select(["id", "kind", "ts", "session_id", "payload"])
    .toArray()) as Row[]) {
    let payload: Row = {};
    try {
      payload = JSON.parse(str(r.payload)) as Row;
    } catch {
      continue;
    }
    if (r.kind === "command") {
      const input = (payload.tool_input ?? {}) as Row;
      const resp = (payload.tool_response ?? {}) as Row;
      const refs = formatRefs(extractRefs(str(input.command), [str(resp.stdout), str(resp.stderr)].join("\n")));
      if (refs) refsById.set(String(r.id), refs);
    } else {
      const found = ticketsInText(str(payload.prompt));
      const turns = promptTurns.get(String(r.session_id)) ?? [];
      turns.push({ ts: Number(r.ts), ticket: found.length === 1 ? found[0] : "" });
      promptTurns.set(String(r.session_id), turns);
    }
  }
  for (const t of promptTurns.values()) t.sort((a, b) => a.ts - b.ts);
  /** the ticket of the prompt turn an event falls in */
  const turnTicket = (sid: string, ts: number): string => {
    let ticket = "";
    for (const t of promptTurns.get(sid) ?? []) {
      if (t.ts > ts) break;
      ticket = t.ticket;
    }
    return ticket;
  };
  const sessionRows = (await (await store.table(TABLES.sessions)).query().toArray()) as Row[];
  const sessionById = new Map(sessionRows.map((s) => [String(s.id), s]));
  const repoIds = new Map<string, string>();
  const repoIdFor = (repo: string): string => {
    if (!repo) return "";
    if (!repoIds.has(repo)) repoIds.set(repo, resolveMainRepo(repo) !== null ? repoIdOf(repo) : "");
    return repoIds.get(repo)!;
  };
  const evPatches = new Map<string, Row>();
  for (const r of evRows) {
    const sid = String(r.session_id);
    const p = nearest(timelines.get(sid), Number(r.ts));
    const sess = sessionById.get(sid);
    const repo = str(r.repo) || p?.repo || str(sess?.repo);
    const want: Row = {
      repo,
      workspace: str(r.workspace) || p?.workspace || str(sess?.workspace),
      branch: str(r.branch) || p?.branch || "",
      // the transcript timeline decides when there is one; else branch, prompt turn, folder
      ticket: str(r.ticket) || (p ? p.ticket : ticketFromBranch(str(r.branch)) || turnTicket(sid, Number(r.ts)) || ticketFromPath(repo)),
      step: str(r.step),
      repo_id: str(r.repo_id) || p?.repo_id || repoIdFor(repo),
      refs: str(r.refs) || refsById.get(String(r.id)) || "",
    };
    const patch = diff(r, want);
    if (patch) evPatches.set(String(r.id), patch);
  }
  result.eventsAttributed = evPatches.size;

  // 4. usage ledger rows that are new or changed
  const ledgerValues = new Map<string, Row>();
  for (const r of (await evTbl.query().where("kind = 'usage'").select(["id", "tokens_in", "tokens_out"]).toArray()) as Row[]) {
    ledgerValues.set(String(r.id), r);
  }
  const ledgerRows: Row[] = [];
  for (const [id, u] of usage) {
    const have = ledgerValues.get(`use-${id}`);
    if (have && Number(have.tokens_in) === u.in && Number(have.tokens_out) === u.out) continue;
    const p = nearest(timelines.get(u.session), u.ts);
    ledgerRows.push({
      id: `use-${id}`, ts: u.ts, session_id: u.session, surface: "", actor: "agent", kind: "usage",
      repo: p?.repo ?? "", workspace: p?.workspace ?? "", branch: p?.branch ?? "", task_id: "",
      payload: JSON.stringify({ model: u.model, cache_read: u.cacheRead, cache_creation: u.cacheCreation }),
      tokens_in: u.in, tokens_out: u.out, cost_usd: 0,
      ticket: p?.ticket ?? "", step: "", repo_id: p?.repo_id ?? "", refs: "",
    });
  }
  result.usageRows = ledgerRows.length;

  // 5. sessions: totals from the ledger, ticket fields from the timeline
  const costBySession = new Map<string, number>();
  for (const r of (await evTbl.query().where("kind = 'api_request'").select(["session_id", "cost_usd"]).toArray()) as Row[]) {
    costBySession.set(String(r.session_id), (costBySession.get(String(r.session_id)) ?? 0) + (Number(r.cost_usd) || 0));
  }
  const tokensBySession = new Map<string, { in: number; out: number }>();
  for (const u of usage.values()) {
    const t = tokensBySession.get(u.session) ?? { in: 0, out: 0 };
    t.in += u.in;
    t.out += u.out;
    tokensBySession.set(u.session, t);
  }
  const sesPatches = new Map<string, Row>();
  for (const s of sessionRows) {
    const sid = String(s.id);
    const points = timelines.get(sid);
    const want: Row = {};
    const t = tokensBySession.get(sid);
    if (t) {
      want.tokens_in = t.in;
      want.tokens_out = t.out;
    }
    if (costBySession.has(sid)) want.cost_usd = costBySession.get(sid);
    if (points?.length) {
      const last = points[points.length - 1];
      const tickets = [...new Set(points.map((p) => p.ticket).filter(Boolean))];
      const lastTicketed = [...points].reverse().find((p) => p.ticket);
      Object.assign(want, {
        branch: last.branch || str(s.branch),
        ticket: lastTicketed?.ticket ?? "",
        tickets: tickets.join(","),
        ticket_source: lastTicketed?.ticket_source ?? "",
        repo_id: last.repo_id || repoIdFor(str(s.repo)),
      });
    } else {
      const ticket = ticketFromBranch(str(s.branch)) || ticketFromPath(str(s.repo));
      Object.assign(want, {
        repo_id: str(s.repo_id) || repoIdFor(str(s.repo)),
        ticket: str(s.ticket) || ticket,
        tickets: str(s.tickets) || ticket,
        ticket_source: str(s.ticket_source) || (ticket ? (ticketFromBranch(str(s.branch)) ? "branch" : "path") : ""),
      });
    }
    const patch = diff(s, want);
    if (patch) sesPatches.set(sid, patch);
  }
  result.sessionsUpdated = sesPatches.size;
  log(
    `to write: ${missing.length} messages recovered, ${msgPatches.size} messages / ${evPatches.size} events / ${sesPatches.size} sessions attributed, ${ledgerRows.length} usage rows`,
  );
  if (opts.dryRun) return result;

  // 6. writes
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const vectors: number[][] = [];
    for (let j = 0; j < batch.length; j += 32) {
      vectors.push(...(await opts.embed(batch.slice(j, j + 32).map((m) => String(m.content)))));
    }
    await msgTbl
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(batch.map((m, k) => ({ ...m, vector: vectors[k] })));
    log(`messages recovered: ${Math.min(i + BATCH, missing.length)}/${missing.length}`);
  }
  await applyPatches(store, TABLES.messages, msgPatches);
  for (let i = 0; i < ledgerRows.length; i += BATCH) {
    await evTbl.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(ledgerRows.slice(i, i + BATCH));
  }
  await applyPatches(store, TABLES.events, evPatches);
  await applyPatches(store, TABLES.sessions, sesPatches);
  for (const t of [TABLES.messages, TABLES.events, TABLES.sessions]) {
    await (await store.table(t)).optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) }); // only the current version stays
  }
  return result;
}
