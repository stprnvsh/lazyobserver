/**
 * Handoff (`lzo daily`, `lzo handoff --ticket`): what the next agent or the
 * `handoff` skill needs to pick the work up, as `lzo.handoff.v1` JSON and
 * the same in markdown. Redacted.
 *
 *   { schema: "lzo.handoff.v1", generated_at, scope: {kind: "day", date}
 *     | {kind: "ticket", ticket}, window: {from, to},
 *     sessions: [{id, repo_id, branch, ticket, step, started, ended, minutes, summary}],
 *     tickets: [{ticket, sessions, commits, prs, steps, last_seen}],
 *     decisions: [{date, context, choice, rationale, tickets}],
 *     notes: [{title, body}], day_doc: {title, excerpt} | null,
 *     open_threads: [{session, ticket, at, last_prompt, last_answer}] }
 */
import { redactSecrets } from "./redact.js";
import { parseRefs } from "./refs.js";
import type { Store } from "./store/index.js";
import { TABLES } from "./store/schemas.js";
import { ticketFromBranch } from "./ticket.js";

type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const scrub = (s: string): string => redactSecrets(s).text;
const q = (s: string): string => `'${s.replace(/'/g, "''")}'`;
const iso = (ms: number): string => new Date(ms).toISOString();
const SLICE_MS = 5 * 60_000;

export interface HandoffV1 {
  schema: "lzo.handoff.v1";
  generated_at: string;
  scope: { kind: "day"; date: string } | { kind: "ticket"; ticket: string };
  window: { from: string; to: string };
  sessions: {
    id: string;
    repo_id: string;
    branch: string;
    ticket: string;
    step: string;
    started: string;
    ended: string;
    minutes: number;
    summary: string;
  }[];
  tickets: { ticket: string; sessions: number; commits: string[]; prs: string[]; steps: string[]; last_seen: string }[];
  decisions: { date: string; context: string; choice: string; rationale: string; tickets: string[] }[];
  notes: { title: string; body: string }[];
  day_doc: { title: string; excerpt: string } | null;
  open_threads: { session: string; ticket: string; at: string; last_prompt: string; last_answer: string }[];
}

export async function buildHandoff(
  store: Store,
  scope: { date: string } | { ticket: string },
  now: Date = new Date(),
): Promise<HandoffV1> {
  let from: number;
  let to: number;
  let sessionRows: Row[];
  let eventWhere: string;
  let messageWhere: string;
  if ("date" in scope) {
    from = Date.parse(`${scope.date}T00:00:00`);
    to = Date.parse(`${scope.date}T23:59:59.999`);
    if (!Number.isFinite(from)) throw new Error(`not a date: ${scope.date}`);
    sessionRows = (await (await store.table(TABLES.sessions))
      .query()
      .where(`ended_at >= ${from} AND started_at <= ${to}`)
      .toArray()) as Row[];
    eventWhere = `ts >= ${from} AND ts <= ${to}`;
    messageWhere = `ts >= ${from} AND ts <= ${to} AND role != 'thinking'`;
  } else {
    const t = ticketFromBranch(scope.ticket) || scope.ticket;
    sessionRows = ((await (await store.table(TABLES.sessions))
      .query()
      .where(`ticket = ${q(t)} OR tickets LIKE ${q(`%${t}%`)}`)
      .toArray()) as Row[]).filter(
      (r) =>
        str(r.ticket) === t ||
        str(r.tickets)
          .split(",")
          .map((x) => x.trim())
          .includes(t),
    );
    const starts = sessionRows.map((s) => Number(s.started_at)).filter((n) => Number.isFinite(n) && n > 0);
    const ends = sessionRows.map((s) => Number(s.ended_at)).filter((n) => Number.isFinite(n) && n > 0);
    from = starts.length ? Math.min(...starts) : now.getTime();
    to = ends.length ? Math.max(...ends) : now.getTime();
    eventWhere = `ticket = ${q(t)}`;
    messageWhere = `ticket = ${q(t)} AND role != 'thinking'`;
  }
  const sessionIds = new Set(sessionRows.map((s) => str(s.id)));
  const events = ((await (await store.table(TABLES.events))
    .query()
    .where(eventWhere)
    .select(["ts", "session_id", "ticket", "step", "refs"])
    .toArray()) as Row[]).filter((e) => sessionIds.has(str(e.session_id)));
  const messages = ((await (await store.table(TABLES.messages))
    .query()
    .where(messageWhere)
    .select(["ts", "session_id", "role", "content"])
    .toArray()) as Row[]).filter((m) => sessionIds.has(str(m.session_id))).sort((a, b) => Number(a.ts) - Number(b.ts));

  const slices = new Map<string, Set<number>>();
  for (const x of [...events, ...messages]) {
    const set = slices.get(str(x.session_id)) ?? new Set<number>();
    set.add(Math.floor(Number(x.ts) / SLICE_MS));
    slices.set(str(x.session_id), set);
  }
  const sessions = sessionRows
    .map((s) => ({
      id: str(s.id),
      repo_id: str(s.repo_id) || str(s.repo),
      branch: str(s.branch),
      ticket: str(s.ticket),
      step: str(s.step),
      started: iso(Number(s.started_at)),
      ended: iso(Number(s.ended_at)),
      minutes: (slices.get(str(s.id))?.size ?? 0) * 5,
      summary: scrub(str(s.summary)),
    }))
    .sort((a, b) => a.started.localeCompare(b.started));

  const byTicket = new Map<string, { sessions: Set<string>; commits: Set<string>; prs: Set<string>; steps: string[]; last: number }>();
  for (const e of events) {
    const t = str(e.ticket);
    if (!t) continue;
    const x = byTicket.get(t) ?? { sessions: new Set(), commits: new Set(), prs: new Set(), steps: [], last: 0 };
    x.sessions.add(str(e.session_id));
    const r = parseRefs(str(e.refs));
    r.commits.forEach((c) => x.commits.add(c));
    r.prs.forEach((p) => x.prs.add(p));
    const step = str(e.step);
    if (step && x.steps[x.steps.length - 1] !== step) x.steps.push(step);
    x.last = Math.max(x.last, Number(e.ts));
    byTicket.set(t, x);
  }
  const tickets = [...byTicket]
    .map(([ticket, x]) => ({ ticket, sessions: x.sessions.size, commits: [...x.commits], prs: [...x.prs], steps: x.steps, last_seen: iso(x.last) }))
    .sort((a, b) => b.last_seen.localeCompare(a.last_seen));

  const decisionsAll = (await (await store.table(TABLES.decisions)).query().toArray()) as Row[];
  const ticketSet = new Set(tickets.map((t) => t.ticket));
  if ("ticket" in scope) ticketSet.add(ticketFromBranch(scope.ticket) || scope.ticket);
  const decisions = decisionsAll
    .map((d) => {
      let links: { tickets?: string[]; sessions?: string[] } = {};
      try {
        links = JSON.parse(str(d.links)) as typeof links;
      } catch {
        /* none */
      }
      return { d, tickets: links.tickets ?? [], sessions: [str(d.session_id), ...(links.sessions ?? [])] };
    })
    .filter(({ d, tickets: ts, sessions: ss }) =>
      "date" in scope
        ? str(d.date) === scope.date
        : ts.some((t) => ticketSet.has(t)) || ss.some((s) => sessionIds.has(s)),
    )
    .map(({ d, tickets: ts }) => ({
      date: str(d.date),
      context: scrub(str(d.context)),
      choice: scrub(str(d.choice)),
      rationale: scrub(str(d.rationale)),
      tickets: ts,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  let notes: HandoffV1["notes"] = [];
  let dayDoc: HandoffV1["day_doc"] = null;
  if ("date" in scope) {
    const rows = (await (await store.table(TABLES.dailyMemory))
      .query()
      .where(`date = ${q(scope.date)}`)
      .select(["kind", "title", "body", "created_at"])
      .toArray()) as Row[];
    notes = rows
      .filter((r) => r.kind === "entry")
      .sort((a, b) => Number(a.created_at) - Number(b.created_at))
      .map((r) => ({ title: scrub(str(r.title)), body: scrub(str(r.body)).slice(0, 600) }));
    const doc = rows.find((r) => r.kind === "day_doc");
    if (doc) dayDoc = { title: scrub(str(doc.title)), excerpt: scrub(str(doc.body)).slice(0, 1_500) };
  }

  const open_threads = sessions.map((s) => {
    const own = messages.filter((m) => str(m.session_id) === s.id);
    const lastPrompt = [...own].reverse().find((m) => m.role === "user");
    const lastAnswer = [...own].reverse().find((m) => m.role === "assistant");
    return {
      session: s.id,
      ticket: s.ticket,
      at: own.length ? iso(Number(own[own.length - 1].ts)) : s.ended,
      last_prompt: scrub(str(lastPrompt?.content)).slice(0, 500),
      last_answer: scrub(str(lastAnswer?.content)).slice(0, 500),
    };
  }).filter((t) => t.last_prompt || t.last_answer);

  return {
    schema: "lzo.handoff.v1",
    generated_at: now.toISOString(),
    scope: "date" in scope ? { kind: "day", date: scope.date } : { kind: "ticket", ticket: ticketFromBranch(scope.ticket) || scope.ticket },
    window: { from: iso(from), to: iso(to) },
    sessions,
    tickets,
    decisions,
    notes,
    day_doc: dayDoc,
    open_threads,
  };
}

export function renderHandoff(h: HandoffV1): string {
  const title = h.scope.kind === "day" ? h.scope.date : h.scope.ticket;
  const clip = (s: string, n = 220): string => s.replace(/\s+/g, " ").slice(0, n);
  const lines = [
    `# Handoff — ${title}`,
    "",
    `Window ${h.window.from.slice(0, 16)} to ${h.window.to.slice(0, 16)} (UTC). ${h.sessions.length} session(s), ${h.tickets.length} ticket(s).`,
    "",
    "## Tickets",
    ...(h.tickets.length
      ? h.tickets.map((t) => `- ${t.ticket}: ${t.sessions} session(s)${t.steps.length ? `, steps ${t.steps.join(" → ")}` : ""}${t.commits.length ? `, commits ${t.commits.join(" ")}` : ""}${t.prs.length ? `, PRs ${t.prs.join(" ")}` : ""}`)
      : ["- none"]),
    "",
    "## Sessions",
    ...(h.sessions.length
      ? h.sessions.map((s) => `- ${s.id.slice(0, 8)} ${s.repo_id} @ ${s.branch || "—"}${s.ticket ? ` (${s.ticket}${s.step ? `, ${s.step}` : ""})` : ""}, ${s.minutes} min${s.summary ? `: ${clip(s.summary)}` : ""}`)
      : ["- none"]),
    "",
    "## Open threads",
    ...(h.open_threads.length
      ? h.open_threads.map((t) => `- ${t.session.slice(0, 8)}${t.ticket ? ` ${t.ticket}` : ""}: last asked "${clip(t.last_prompt, 160)}"; last answer "${clip(t.last_answer, 160)}"`)
      : ["- none"]),
    "",
    "## Decisions",
    ...(h.decisions.length ? h.decisions.map((d) => `- ${d.date} ${d.context}: **${d.choice}**. ${d.rationale}`) : ["- none"]),
  ];
  if (h.notes.length) lines.push("", "## Notes", ...h.notes.map((n) => `- ${n.title ? `**${n.title}**: ` : ""}${clip(n.body)}`));
  if (h.day_doc) lines.push("", `## Day doc: ${h.day_doc.title}`, "", h.day_doc.excerpt);
  return scrub(lines.join("\n"));
}
