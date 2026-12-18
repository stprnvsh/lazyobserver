/**
 * Workflow recall: what the store knows about a ticket, an area of the
 * code, and the decisions taken. The CLI (`lzo ticket`), the MCP tools
 * (ticket_recall, area_recall, decisions) and curation share these.
 * Everything returned is redacted.
 */
import { redactSecrets } from "./redact.js";
import { parseRefs } from "./refs.js";
import type { Store } from "./store/index.js";
import { TABLES } from "./store/schemas.js";
import { ticketFromBranch } from "./ticket.js";

type Row = Record<string, unknown>;

const q = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const scrub = (s: string): string => redactSecrets(s).text;
const json = (s: unknown): Row => {
  try {
    const v = JSON.parse(str(s)) as unknown;
    return v && typeof v === "object" ? (v as Row) : {};
  } catch {
    return {};
  }
};

export interface RecallSession {
  id: string;
  repo: string;
  repo_id: string;
  branch: string;
  started_at: number;
  ended_at: number;
  step: string;
  summary: string;
  tokens_out: number;
}

export interface RecallDecision {
  id: string;
  date: string;
  repo: string;
  context: string;
  options: string[];
  choice: string;
  rationale: string;
  decided_by: string;
  tickets: string[];
  sessions: string[];
  commits: string[];
  prs: string[];
}

export interface TicketRecall {
  ticket: string;
  sessions: RecallSession[];
  repos: string[];
  branches: string[];
  firstSeen: number | null;
  lastSeen: number | null;
  prompts: { ts: number; session_id: string; text: string }[];
  files: { path: string; edits: number }[];
  commits: string[];
  prs: string[];
  decisions: RecallDecision[];
  steps: string[];
}

function toSession(r: Row): RecallSession {
  return {
    id: str(r.id),
    repo: str(r.repo),
    repo_id: str(r.repo_id),
    branch: str(r.branch),
    started_at: Number(r.started_at) || 0,
    ended_at: Number(r.ended_at) || 0,
    step: str(r.step),
    summary: scrub(str(r.summary)),
    tokens_out: Number(r.tokens_out) || 0,
  };
}

function toDecision(r: Row): RecallDecision {
  const links = json(r.links);
  const list = (k: string): string[] => (Array.isArray(links[k]) ? (links[k] as unknown[]).map(String) : []);
  let options: string[] = [];
  try {
    const o = JSON.parse(str(r.options)) as unknown;
    if (Array.isArray(o)) options = o.map((x) => scrub(String(x)));
  } catch {
    /* free text */
  }
  return {
    id: str(r.id),
    date: str(r.date),
    repo: str(r.repo),
    context: scrub(str(r.context)),
    options,
    choice: scrub(str(r.choice)),
    rationale: scrub(str(r.rationale)),
    decided_by: str(r.decided_by),
    tickets: list("tickets"),
    sessions: [...new Set([str(r.session_id), ...list("sessions")].filter(Boolean))],
    commits: list("commits"),
    prs: list("prs"),
  };
}

const filePath = (payload: unknown): string => {
  const p = json(payload);
  const input = (p.tool_input ?? {}) as Row;
  return str(input.file_path) || str(input.notebook_path);
};

const hasTicket = (row: Row, ticket: string): boolean =>
  str(row.ticket) === ticket ||
  str(row.tickets)
    .split(",")
    .map((x) => x.trim())
    .includes(ticket);

/** Everything captured for one ticket, across repos and days. */
export async function ticketRecall(
  store: Store,
  ticketIn: string,
  opts: { maxPrompts?: number } = {},
): Promise<TicketRecall> {
  const ticket = ticketFromBranch(ticketIn) || ticketIn;
  const sessions = ((await (await store.table(TABLES.sessions))
    .query()
    .where(`ticket = ${q(ticket)} OR tickets LIKE ${q(`%${ticket}%`)}`)
    .select(["id", "repo", "repo_id", "branch", "started_at", "ended_at", "step", "summary", "tokens_out", "ticket", "tickets"])
    .toArray()) as Row[])
    .filter((r) => hasTicket(r, ticket))
    .map(toSession)
    .sort((a, b) => a.started_at - b.started_at);
  const events = ((await (await store.table(TABLES.events))
    .query()
    .where(`ticket = ${q(ticket)}`)
    .select(["id", "ts", "session_id", "kind", "repo_id", "branch", "step", "refs", "payload"])
    .toArray()) as Row[]).sort((a, b) => Number(a.ts) - Number(b.ts));

  const prompts = events
    .filter((e) => e.kind === "prompt")
    .map((e) => ({ ts: Number(e.ts), session_id: str(e.session_id), text: scrub(str(json(e.payload).prompt)).slice(0, 2_000) }))
    .filter((p) => p.text);
  const maxPrompts = opts.maxPrompts ?? 50;
  prompts.splice(0, Math.max(0, prompts.length - maxPrompts)); // keep the newest
  const fileCounts = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== "file_edit") continue;
    const f = filePath(e.payload);
    if (f) fileCounts.set(f, (fileCounts.get(f) ?? 0) + 1);
  }
  const commits = new Set<string>();
  const prs = new Set<string>();
  for (const e of events) {
    const r = parseRefs(str(e.refs));
    r.commits.forEach((c) => commits.add(c));
    r.prs.forEach((p) => prs.add(p));
  }
  const steps: string[] = [];
  for (const e of events) {
    const s = str(e.step);
    if (s && steps[steps.length - 1] !== s) steps.push(s);
  }
  const sessionIds = new Set(sessions.map((s) => s.id));
  const decisions = ((await (await store.table(TABLES.decisions)).query().toArray()) as Row[])
    .map(toDecision)
    .filter((d) => d.tickets.includes(ticket) || d.sessions.some((s) => sessionIds.has(s)))
    .sort((a, b) => a.date.localeCompare(b.date));
  const times = [
    ...sessions.flatMap((s) => [s.started_at, s.ended_at]),
    ...events.map((e) => Number(e.ts)),
  ].filter((t) => t > 0);
  return {
    ticket,
    sessions,
    repos: [...new Set([...sessions.map((s) => s.repo_id), ...events.map((e) => str(e.repo_id))].filter(Boolean))].sort(),
    branches: [...new Set([...sessions.map((s) => s.branch), ...events.map((e) => str(e.branch))].filter((b) => b && ticketFromBranch(b) === ticket))].sort(),
    firstSeen: times.length ? Math.min(...times) : null,
    lastSeen: times.length ? Math.max(...times) : null,
    prompts,
    files: [...fileCounts].map(([p, edits]) => ({ path: p, edits })).sort((a, b) => b.edits - a.edits || a.path.localeCompare(b.path)),
    commits: [...commits],
    prs: [...prs],
    decisions,
    steps,
  };
}

const day = (ms: number | null): string => (ms ? new Date(ms).toLocaleString("sv-SE").slice(0, 16) : "—");

export function renderTicketRecall(r: TicketRecall): string {
  if (r.sessions.length === 0 && r.prompts.length === 0 && r.files.length === 0) {
    return `# ${r.ticket}\n\nNothing captured for ${r.ticket}.`;
  }
  const out = [
    `# ${r.ticket}`,
    "",
    `${r.sessions.length} session(s) in ${r.repos.join(", ") || "—"}, ${day(r.firstSeen)} to ${day(r.lastSeen)}. Branches: ${r.branches.join(", ") || "—"}. Steps: ${r.steps.join(" → ") || "—"}.`,
    "",
    "## Sessions",
    ...r.sessions.map((s) => `- ${s.id.slice(0, 8)} ${day(s.started_at)} ${s.repo_id || s.repo} @ ${s.branch || "—"}${s.step ? ` [${s.step}]` : ""}${s.summary ? `: ${s.summary}` : ""}`),
    "",
    "## Commits and pull requests",
    ...(r.commits.length + r.prs.length ? [...r.commits.map((c) => `- commit ${c}`), ...r.prs.map((p) => `- ${p}`)] : ["- none recorded"]),
    "",
    "## Files touched",
    ...(r.files.length ? r.files.slice(0, 40).map((f) => `- ${f.path} (${f.edits})`) : ["- none recorded"]),
    "",
    "## Decisions",
    ...(r.decisions.length ? r.decisions.map((d) => `- ${d.date} ${d.context}: **${d.choice}**. ${d.rationale}`) : ["- none recorded"]),
    "",
    "## Prompts",
    ...(r.prompts.length ? r.prompts.slice(-15).map((p) => `- ${day(p.ts)} ${p.text.replace(/\s+/g, " ").slice(0, 300)}`) : ["- none recorded"]),
  ];
  return scrub(out.join("\n"));
}

export interface AreaQuery {
  paths: string[];
  /** user-story or PSD ids (US-12, PSD-3) and other exact identifiers */
  storyIds: string[];
  keywords: string[];
  limit?: number;
}

export interface AreaRecall {
  tickets: { ticket: string; sessions: number; lastSeen: number }[];
  sessions: RecallSession[];
  files: { path: string; edits: number }[];
  decisions: RecallDecision[];
  memories: { id: string; kind: string; title: string; body: string; repo: string }[];
  dayDocs: { date: string; excerpt: string }[];
}

/** What was learned before about an area: paths, story/PSD ids, keywords. */
export async function areaRecall(store: Store, a: AreaQuery): Promise<AreaRecall> {
  const limit = a.limit ?? 20;
  const needles = [...a.paths, ...a.storyIds, ...a.keywords].map((s) => s.trim()).filter(Boolean);
  const like = (cols: string[]): string =>
    needles.length ? needles.flatMap((n) => cols.map((c) => `${c} LIKE ${q(`%${n}%`)}`)).join(" OR ") : "false";

  const edits = a.paths.length
    ? ((await (await store.table(TABLES.events))
        .query()
        .where(`kind = 'file_edit' AND (${a.paths.map((p) => `payload LIKE ${q(`%${p}%`)}`).join(" OR ")})`)
        .select(["ts", "session_id", "ticket", "payload"])
        .toArray()) as Row[])
    : [];
  const files = new Map<string, number>();
  const bySession = new Set<string>();
  const byTicket = new Map<string, { sessions: Set<string>; lastSeen: number }>();
  for (const e of edits) {
    const f = filePath(e.payload);
    if (!f || !a.paths.some((p) => f.includes(p))) continue;
    files.set(f, (files.get(f) ?? 0) + 1);
    bySession.add(str(e.session_id));
    const t = str(e.ticket);
    if (t) {
      const x = byTicket.get(t) ?? { sessions: new Set<string>(), lastSeen: 0 };
      x.sessions.add(str(e.session_id));
      x.lastSeen = Math.max(x.lastSeen, Number(e.ts));
      byTicket.set(t, x);
    }
  }
  const sessions = bySession.size
    ? ((await (await store.table(TABLES.sessions))
        .query()
        .where(`id IN (${[...bySession].map(q).join(",")})`)
        .select(["id", "repo", "repo_id", "branch", "started_at", "ended_at", "step", "summary", "tokens_out"])
        .toArray()) as Row[]).map(toSession).sort((x, y) => y.ended_at - x.ended_at)
    : [];
  const decisions = ((await (await store.table(TABLES.decisions))
    .query()
    .where(like(["context", "choice", "rationale", "links"]))
    .limit(limit)
    .toArray()) as Row[]).map(toDecision).sort((x, y) => y.date.localeCompare(x.date));
  const memories = ((await (await store.table(TABLES.codebaseMemory))
    .query()
    .where(`status = 'active' AND (${like(["title", "body"])})`)
    .select(["id", "kind", "title", "body", "repo"])
    .limit(limit)
    .toArray()) as Row[]).map((m) => ({
    id: str(m.id), kind: str(m.kind), title: scrub(str(m.title)), body: scrub(str(m.body)).slice(0, 700), repo: str(m.repo),
  }));
  const dayDocs = ((await (await store.table(TABLES.dailyMemory))
    .query()
    .where(`kind = 'day_doc' AND (${like(["body"])})`)
    .select(["date", "body"])
    .limit(limit)
    .toArray()) as Row[]).map((d) => {
    const body = str(d.body);
    const low = body.toLowerCase();
    const hits = needles.map((n) => low.indexOf(n.toLowerCase())).filter((i) => i >= 0);
    const at = hits.length ? Math.max(0, Math.min(...hits) - 200) : 0;
    return { date: str(d.date), excerpt: scrub(body.slice(at, at + 500)) };
  }).sort((x, y) => y.date.localeCompare(x.date));
  return {
    tickets: [...byTicket].map(([ticket, x]) => ({ ticket, sessions: x.sessions.size, lastSeen: x.lastSeen })).sort((x, y) => y.lastSeen - x.lastSeen),
    sessions: sessions.slice(0, limit),
    files: [...files].map(([p, n]) => ({ path: p, edits: n })).sort((x, y) => y.edits - x.edits).slice(0, limit * 2),
    decisions,
    memories,
    dayDocs,
  };
}

export interface DecisionQuery {
  ticket?: string;
  repo?: string;
  since?: string;
  until?: string;
  text?: string;
  limit?: number;
}

/** The decisions register: decisions drawn from sessions, newest first. */
export async function decisionsRegister(store: Store, f: DecisionQuery): Promise<RecallDecision[]> {
  const where: string[] = [];
  if (f.repo) where.push(`repo LIKE ${q(`%${f.repo}%`)}`);
  if (f.since) where.push(`date >= ${q(f.since)}`);
  if (f.until) where.push(`date <= ${q(f.until)}`);
  if (f.text) {
    where.push(["context", "choice", "rationale", "options"].map((c) => `lower(${c}) LIKE ${q(`%${f.text!.toLowerCase()}%`)}`).join(" OR ").replace(/^/, "(") + ")");
  }
  let query = (await store.table(TABLES.decisions)).query();
  if (where.length) query = query.where(where.join(" AND "));
  let rows = ((await query.toArray()) as Row[]).map(toDecision);
  if (f.ticket) {
    const t = ticketFromBranch(f.ticket) || f.ticket;
    const sessions = new Set(
      ((await (await store.table(TABLES.sessions))
        .query()
        .where(`ticket = ${q(t)} OR tickets LIKE ${q(`%${t}%`)}`)
        .select(["id", "ticket", "tickets"])
        .toArray()) as Row[])
        .filter((r) => hasTicket(r, t))
        .map((r) => str(r.id)),
    );
    rows = rows.filter((d) => d.tickets.includes(t) || d.sessions.some((s) => sessions.has(s)));
  }
  return rows.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)).slice(0, f.limit ?? 50);
}
