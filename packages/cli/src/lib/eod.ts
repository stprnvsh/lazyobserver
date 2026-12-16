/**
 * End-of-day distillation.
 *
 * gather -> distill -> apply:
 *  - gather: pull the day's sessions, event stats, journal notes and the
 *    conversation narrative from the store (reads only).
 *  - distill: one `claude -p` call (the user's own account) that turns the
 *    material into STRICT JSON: a day document, codebase-memory upserts and
 *    decision records. Injectable runner; `--offline` produces a mechanical
 *    day doc with zero LLM.
 *  - apply: queue everything through the spool (the daemon stays the single
 *    writer), then project MEMORY.md blocks per repo.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  cleanNarrative,
  distillWorkDir,
  fitLines,
  MAX_PROMPT_CHARS,
  parseRefs,
  isSelfCaptureSession,
  localDate,
  paths,
  redactSecrets,
  sampleNarrative,
  SKIP_CAPTURE_ENV,
  Store,
  TABLES,
  type NarrativeItem,
} from "@lazyobserver/core";
import { queueMemWrite } from "@lazyobserver/daemon/memwrite";

// --------------------------------------------------------------------------
// gather
// --------------------------------------------------------------------------

export interface DayMaterial {
  date: string;
  sessions: {
    id: string;
    /** first 8 chars: how the narrative and the distiller name the session */
    key: string;
    repo: string;
    workspace: string;
    branch: string;
    ticket: string;
    tickets: string;
    surface: string;
    model: string;
    /** active minutes that day: 5-minute slices with an event or message */
    minutes: number;
    tokens_in: number;
    tokens_out: number;
  }[];
  /** ticket -> the day's commits and PRs attributed to it */
  refs: Record<string, { commits: string[]; prs: string[] }>;
  eventStats: Record<string, number>; // kind -> count
  filesEdited: string[];
  commands: string[];
  notes: { title: string; body: string }[];
  narrative: NarrativeItem[]; // whole-day sample of the conversation
}

/** Characters of conversation handed to the distiller. */
const NARRATIVE_BUDGET = 60_000;
export { MAX_PROMPT_CHARS };
/** Per-chunk cap, so one pasted log cannot eat the budget. */
const CHUNK_CAP = 700;
/** Activity slice: a session is active for a slice with any event or message. */
const SLICE_MS = 5 * 60_000;

/** Rows from lazyobserver's own runs (the distiller) are not day material. */
const notOwn = (r: Record<string, unknown>): boolean =>
  !isSelfCaptureSession({ cwd: String(r.repo ?? "") || undefined });

function dayRangeMs(date: string): { from: number; to: number } {
  return {
    from: Date.parse(`${date}T00:00:00`),
    to: Date.parse(`${date}T23:59:59.999`),
  };
}

export async function gatherDayMaterial(
  store: Store,
  date: string,
): Promise<DayMaterial> {
  const { from, to } = dayRangeMs(date);

  const sessions = (
    (await (await store.table(TABLES.sessions))
      .query()
      .where(`ended_at >= ${from} AND started_at <= ${to}`)
      .limit(500)
      .toArray()) as Record<string, unknown>[]
  ).filter(notOwn).map((s) => ({
    id: String(s.id),
    key: String(s.id).slice(0, 8),
    repo: String(s.repo ?? ""),
    workspace: String(s.workspace ?? ""),
    branch: String(s.branch ?? ""),
    ticket: String(s.ticket ?? ""),
    tickets: String(s.tickets ?? ""),
    surface: String(s.surface ?? ""),
    model: String(s.model ?? ""),
    minutes: 0, // from activity below
    tokens_in: Number(s.tokens_in ?? 0),
    tokens_out: Number(s.tokens_out ?? 0),
  }));

  const events = (
    (await (await store.table(TABLES.events))
      .query()
      .where(`ts >= ${from} AND ts <= ${to}`)
      .limit(20_000)
      .toArray()) as Record<string, unknown>[]
  ).filter(notOwn);
  const eventStats: Record<string, number> = {};
  const filesEdited = new Set<string>();
  const commands: string[] = [];
  const slices = new Map<string, Set<number>>();
  const active = (session: unknown, ts: unknown): void => {
    const set = slices.get(String(session)) ?? new Set<number>();
    set.add(Math.floor(Number(ts) / SLICE_MS));
    slices.set(String(session), set);
  };
  const refs: DayMaterial["refs"] = {};
  for (const e of events) {
    active(e.session_id, e.ts);
    const r = parseRefs(String(e.refs ?? ""));
    const t = String(e.ticket ?? "");
    if (t && (r.commits.length || r.prs.length)) {
      const x = (refs[t] ??= { commits: [], prs: [] });
      for (const c of r.commits) if (!x.commits.includes(c)) x.commits.push(c);
      for (const p of r.prs) if (!x.prs.includes(p)) x.prs.push(p);
    }
    const kind = String(e.kind);
    eventStats[kind] = (eventStats[kind] ?? 0) + 1;
    try {
      const payload = JSON.parse(String(e.payload ?? "{}"));
      const input = payload.tool_input ?? {};
      if (kind === "file_edit" && input.file_path)
        filesEdited.add(String(input.file_path));
      if (kind === "command" && input.command && commands.length < 60)
        commands.push(String(input.command).slice(0, 160));
    } catch {
      /* payload not JSON — skip detail */
    }
  }

  const notes = (
    (await (await store.table(TABLES.dailyMemory))
      .query()
      .where(`date = '${date}' AND kind = 'entry'`)
      .limit(200)
      .toArray()) as Record<string, unknown>[]
  ).map((n) => ({ title: String(n.title ?? ""), body: String(n.body ?? "") }));

  // All of the day's chunks (no limit: a limit before sorting kept whatever
  // LanceDB returned first), then cleaned and sampled evenly over the day.
  const messages = (await (await store.table(TABLES.messages))
    .query()
    .where(`ts >= ${from} AND ts <= ${to} AND role != 'thinking'`)
    .select(["session_id", "ts", "role", "content", "repo"])
    .toArray()) as Record<string, unknown>[];
  for (const m of messages) active(m.session_id, m.ts);
  for (const s of sessions) s.minutes = (slices.get(s.id)?.size ?? 0) * (SLICE_MS / 60_000);
  const narrative = sampleNarrative(
    cleanNarrative(
      messages.filter(notOwn).map((m) => ({
        session_id: String(m.session_id ?? ""),
        ts: Number(m.ts),
        role: String(m.role),
        content: String(m.content ?? ""),
      })),
    ).map((n) => ({ ...n, content: n.content.slice(0, CHUNK_CAP) })),
    NARRATIVE_BUDGET,
  );

  return {
    date,
    sessions,
    refs,
    eventStats,
    filesEdited: [...filesEdited].slice(0, 120),
    commands,
    notes,
    narrative,
  };
}

// --------------------------------------------------------------------------
// distill
// --------------------------------------------------------------------------

export interface Distillation {
  day_doc: { title: string; body: string };
  memory_upserts: {
    kind: string;
    title: string;
    body: string;
    repo?: string;
    supersedes?: string;
  }[];
  decisions: {
    context: string;
    options: string[];
    choice: string;
    rationale: string;
    proposed_by: string;
    decided_by: string;
    repo?: string;
    /** 8-char keys of the sessions the decision was taken in */
    sessions?: string[];
  }[];
  /** one or two sentences per session, keyed by its 8-char key */
  session_summaries: { session: string; summary: string }[];
}

/** Local HH:MM. */
const clock = (ts: number): string => new Date(ts).toTimeString().slice(0, 5);

/** The distiller prompt; always redacted (it is handed to `claude -p`). */
export function buildDistillPrompt(material: DayMaterial): string {
  const head = redactSecrets(`You are the end-of-day memory distiller for a software engineer's work-observability tool.
Analyse the day's material below and return ONLY a JSON object (no markdown fence, no prose) with this exact shape:
{
  "day_doc": {"title": "...", "body": "markdown: what was worked on, what was discussed, the thought process, what the USER contributed vs what the AGENT did, open threads"},
  "memory_upserts": [{"kind": "decision|feature|gotcha|runbook|reference|preference", "title": "...", "body": "durable knowledge about the CODEBASE worth remembering long-term", "repo": "/abs/path/if/known"}],
  "decisions": [{"context": "...", "options": ["..."], "choice": "...", "rationale": "...", "proposed_by": "user|agent", "decided_by": "user|agent", "repo": "/abs/path/if/known", "sessions": ["8-char session key"]}],
  "session_summaries": [{"session": "8-char session key", "summary": "one or two sentences: what this session did and where it ended"}]
}
Rules: memory_upserts must be DURABLE codebase knowledge (architecture, gotchas, how things work) — not activity logs. The day_doc IS the activity narrative. Extract real decisions with their why, and name the session keys they were taken in. Write a summary for every session with real work. Be faithful to the material; do not invent. Empty arrays are fine.

MATERIAL (${material.date}):
sessions: ${JSON.stringify(material.sessions.slice(0, 60).map((s) => ({ ...s, repo: s.repo.slice(-80), branch: s.branch.slice(0, 80) })))}
event_counts: ${JSON.stringify(material.eventStats)}
files_edited: ${JSON.stringify(material.filesEdited.slice(0, 60).map((f) => f.slice(-120)))}
commands_sample: ${JSON.stringify(material.commands.slice(0, 30))}
journal_notes: ${JSON.stringify(material.notes.slice(0, 30).map((n) => ({ title: n.title.slice(0, 120), body: n.body.slice(0, 400) })))}
conversation (sampled across the day; [time session role]):
`).text;
  const lines = material.narrative.map((n) => redactSecrets(`[${clock(n.ts)} ${n.session_id.slice(0, 8)} ${n.role}] ${n.content}`).text);
  return head + fitLines(lines, MAX_PROMPT_CHARS - head.length - 100).join("\n");
}

export type DistillRunner = (prompt: string) => Promise<string>;

/**
 * Default runner: headless `claude -p` on the user's own account. What it
 * sends to Claude (Anthropic) is the prompt and nothing else: no tools, no
 * MCP servers (a strict, empty MCP config), no slash commands, no saved
 * session, at most MAX_PROMPT_CHARS. It runs with the skip marker (hooks
 * write no events) and in the distill work dir, so eod never captures
 * itself. LAZYOBSERVER_CLAUDE_BIN replaces the binary (tests).
 */
export const CLAUDE_ARGS = [
  "-p",
  "--output-format",
  "json",
  "--tools",
  "",
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
  "--disable-slash-commands",
  "--no-session-persistence",
];

export const claudeRunner: DistillRunner = (prompt) =>
  new Promise<string>((resolve, reject) => {
    if (prompt.length > MAX_PROMPT_CHARS) {
      reject(new Error(`prompt of ${prompt.length} chars is over the ${MAX_PROMPT_CHARS}-char cap: nothing sent`));
      return;
    }
    const cwd = distillWorkDir();
    mkdirSync(cwd, { recursive: true });
    const child = spawn(process.env.LAZYOBSERVER_CLAUDE_BIN || "claude", CLAUDE_ARGS, {
      cwd,
      env: { ...process.env, [SKIP_CAPTURE_ENV]: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 600_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`claude -p exited ${code}: ${stderr.slice(0, 300)}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as { result?: string };
        resolve(parsed.result ?? stdout);
      } catch {
        resolve(stdout);
      }
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });

export function parseDistillation(raw: string): Distillation {
  // tolerate accidental markdown fences or prose around the JSON
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("distiller returned no JSON");
  const d = JSON.parse(raw.slice(start, end + 1)) as Partial<Distillation>;
  return {
    day_doc: {
      title: d.day_doc?.title ?? "Day document",
      body: d.day_doc?.body ?? "",
    },
    memory_upserts: Array.isArray(d.memory_upserts) ? d.memory_upserts : [],
    decisions: Array.isArray(d.decisions) ? d.decisions : [],
    session_summaries: Array.isArray(d.session_summaries)
      ? d.session_summaries.filter((x) => x && typeof x.session === "string" && typeof x.summary === "string")
      : [],
  };
}

/** Mechanical fallback — no LLM, still a useful day doc. */
export function offlineDistillation(material: DayMaterial): Distillation {
  const repos = [...new Set(material.sessions.map((s) => s.repo))].filter(Boolean);
  const body = [
    `## Sessions (${material.sessions.length})`,
    ...material.sessions.map(
      (s) =>
        `- ${s.id.slice(0, 8)} — ${s.repo.split("/").pop()}@${s.branch} (${s.surface}, ${s.minutes}m, ${s.tokens_in + s.tokens_out} tok)`,
    ),
    `\n## Activity`,
    ...Object.entries(material.eventStats).map(([k, v]) => `- ${k}: ${v}`),
    material.filesEdited.length
      ? `\n## Files edited (${material.filesEdited.length})\n` +
        material.filesEdited.slice(0, 40).map((f) => `- ${f}`).join("\n")
      : "",
    material.notes.length
      ? `\n## Journal notes\n` +
        material.notes.map((n) => `- ${n.title || n.body.slice(0, 100)}`).join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    day_doc: {
      title: `Work on ${material.date} (${repos.map((r) => r.split("/").pop()).join(", ")})`,
      body,
    },
    memory_upserts: [],
    decisions: [],
    session_summaries: [],
  };
}

// --------------------------------------------------------------------------
// apply
// --------------------------------------------------------------------------

/**
 * Stable id for an eod record: (date, kind, normalized title). Re-running eod
 * for a date then updates the same rows (the daemon upserts by id).
 */
export function eodRecordId(
  prefix: "mem" | "dec",
  date: string,
  kind: string,
  title: string,
): string {
  const normalized = String(title ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  const hash = createHash("sha1")
    .update(`${kind}\n${normalized}`)
    .digest("hex")
    .slice(0, 16);
  return `${prefix}-eod-${date}-${hash}`;
}

export interface ApplyResult {
  dayDocId: string;
  memoryIds: string[];
  decisionIds: string[];
}

export async function applyDistillation(
  d: Distillation,
  date: string,
  workspaces: string[],
  material?: Pick<DayMaterial, "sessions" | "refs">,
): Promise<ApplyResult> {
  // 8-char keys -> full session ids and their tickets
  const byKey = new Map((material?.sessions ?? []).map((s) => [s.key, s]));
  const sessionsOf = (keys: string[] | undefined) =>
    (keys ?? []).map((k) => byKey.get(String(k).slice(0, 8))).filter((s): s is NonNullable<typeof s> => !!s);
  const now = Date.now();
  const dayDocId = `day-${date}`;
  await queueMemWrite({
    table: TABLES.dailyMemory,
    row: {
      id: dayDocId,
      date,
      kind: "day_doc",
      workspaces: JSON.stringify(workspaces),
      title: d.day_doc.title,
      body: d.day_doc.body,
      session_id: "",
      created_at: now,
    },
  });

  const memoryIds: string[] = [];
  for (const m of d.memory_upserts) {
    const id = eodRecordId("mem", date, m.kind || "feature", m.title);
    memoryIds.push(id);
    await queueMemWrite({
      table: TABLES.codebaseMemory,
      row: {
        id,
        repo: m.repo ?? "",
        scope: "repo",
        kind: m.kind || "feature",
        title: m.title,
        body: m.body,
        status: "active",
        supersedes: m.supersedes ?? "",
        created_at: now,
        updated_at: now,
        source_session: `eod-${date}`,
      },
    });
  }

  const decisionIds: string[] = [];
  for (const dec of d.decisions) {
    const id = eodRecordId("dec", date, "decision", dec.context);
    decisionIds.push(id);
    const sessions = sessionsOf(dec.sessions);
    const tickets = [...new Set(sessions.flatMap((s) => (s.tickets || s.ticket).split(",")).filter(Boolean))];
    const links = {
      sessions: sessions.map((s) => s.id),
      tickets,
      commits: [...new Set(tickets.flatMap((t) => material?.refs[t]?.commits ?? []))],
      prs: [...new Set(tickets.flatMap((t) => material?.refs[t]?.prs ?? []))],
    };
    await queueMemWrite({
      table: TABLES.decisions,
      row: {
        id,
        date,
        session_id: sessions[0]?.id ?? "",
        repo: dec.repo ?? "",
        context: dec.context,
        options: JSON.stringify(dec.options ?? []),
        choice: dec.choice,
        rationale: dec.rationale,
        proposed_by: dec.proposed_by || "user",
        decided_by: dec.decided_by || "user",
        links: JSON.stringify(links),
      },
    });
  }

  for (const s of d.session_summaries ?? []) {
    const session = byKey.get(s.session.slice(0, 8));
    if (!session || !s.summary.trim()) continue;
    await queueMemWrite({ table: TABLES.sessions, row: { id: session.id, summary: s.summary.trim() } });
  }

  return { dayDocId, memoryIds, decisionIds };
}

/** Export the day doc as markdown, always redacted (exports leave the store). */
export async function writeDayDocExport(
  date: string,
  doc: { title: string; body: string },
): Promise<string> {
  await mkdir(paths.exports(), { recursive: true });
  const file = path.join(paths.exports(), `day-${date}.md`);
  await writeFile(file, redactSecrets(`# ${doc.title}\n\n${doc.body}\n`).text, "utf8");
  return file;
}

/** Wait for the daemon to drain queued mem writes (so projection sees them). */
export async function waitForSpoolDrain(timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pending = (await readdir(paths.spool())).filter((f) =>
        f.startsWith("mem-"),
      );
      if (pending.length === 0) return true;
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export { localDate };
