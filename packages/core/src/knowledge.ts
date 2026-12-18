/**
 * Knowledge notes: what a ticket's sessions taught, distilled at the pull
 * request and proposed to the docs repo as files for a docs PR (never
 * written into the docs directly; transcripts never leave the laptop).
 *
 * Kinds (the curation design):
 *  - decision:     an ADR candidate
 *  - fact:         a runbook or concept change
 *  - gotcha:       a skill improvement
 *  - story_status: a status for stories.yaml and the PSD
 *
 * A note is markdown with YAML front matter: ticket, kind, title, status
 * (always "proposed"), targets (doc paths or ids), evidence (session ids
 * with times, commit SHAs, PR URLs). Evidence is checked against the store,
 * and every note is redacted.
 */
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { cleanNarrative, fitLines, MAX_PROMPT_CHARS, sampleNarrative, type NarrativeItem } from "./narrative.js";
import { ticketRecall, type TicketRecall } from "./recall.js";
import { redactSecrets } from "./redact.js";
import type { Store } from "./store/index.js";
import { TABLES } from "./store/schemas.js";
import { ticketFromBranch } from "./ticket.js";

export const NOTE_KINDS = ["decision", "fact", "gotcha", "story_status"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export interface KnowledgeNote {
  kind: NoteKind;
  title: string;
  body: string;
  targets: string[];
  evidence: {
    sessions: { id: string; started: string; ended: string }[];
    commits: string[];
    prs: string[];
  };
}

export interface CurateMaterial {
  ticket: string;
  recall: TicketRecall;
  /** the ticket's own conversation, cleaned, sampled and redacted */
  narrative: NarrativeItem[];
}

const scrub = (s: string): string => redactSecrets(s).text;
const local = (ms: number): string => new Date(ms).toLocaleString("sv-SE").replace(" ", "T").slice(0, 16);

/** A ticket's recall and conversation, ready for a distiller. */
export async function curateMaterial(
  store: Store,
  ticketIn: string,
  opts: { budget?: number; chunkCap?: number } = {},
): Promise<CurateMaterial> {
  const ticket = ticketFromBranch(ticketIn) || ticketIn;
  const recall = await ticketRecall(store, ticket);
  const rows = (await (await store.table(TABLES.messages))
    .query()
    .where(`ticket = '${ticket.replace(/'/g, "''")}' AND role != 'thinking'`)
    .select(["session_id", "ts", "role", "content"])
    .toArray()) as Record<string, unknown>[];
  const cap = opts.chunkCap ?? 700;
  const narrative = sampleNarrative(
    cleanNarrative(
      rows.map((m) => ({
        session_id: String(m.session_id ?? ""),
        ts: Number(m.ts),
        role: String(m.role),
        content: String(m.content ?? ""),
      })),
    ).map((n) => ({ ...n, content: scrub(n.content.slice(0, cap)) })),
    opts.budget ?? 60_000,
  );
  return { ticket, recall, narrative };
}

/** The distiller prompt for a ticket's notes (redacted). */
export function buildCuratePrompt(m: CurateMaterial): string {
  const r = m.recall;
  const sessions = r.sessions.map((s) => ({
    key: s.id.slice(0, 8),
    repo: s.repo_id || s.repo,
    branch: s.branch,
    started: local(s.started_at),
    step: s.step,
    summary: s.summary,
  }));
  const head = scrub(`You distil what one ticket's work taught into knowledge notes for a team's docs repository.
Return ONLY a JSON object (no fence, no prose): {"notes": [{"kind": "decision|fact|gotcha|story_status", "title": "...", "body": "markdown", "targets": ["doc path, skill name or story/PSD id"], "evidence": {"sessions": ["8-char session key"], "commits": ["sha"], "prs": ["url"]}}]}
Kinds: decision = a hard-to-reverse choice with its alternatives and why (an ADR candidate); fact = how something works or how to operate it (a runbook or concept change); gotcha = a trap someone will hit again (a skill improvement); story_status = which user story or PSD item this ticket moved, to what status.
Rules: only what the material shows; durable knowledge, not an activity log; cite the sessions and commits each note rests on; targets only when you can name them, else []; no secrets, tokens or personal data; empty "notes" is a valid answer.

TICKET ${m.ticket}
sessions: ${JSON.stringify(sessions.slice(0, 60))}
commits: ${JSON.stringify(r.commits.slice(0, 100))}
pull_requests: ${JSON.stringify(r.prs.slice(0, 50))}
files_touched: ${JSON.stringify(r.files.slice(0, 60))}
decisions_recorded: ${JSON.stringify(r.decisions.slice(0, 40).map((d) => ({ date: d.date, context: d.context.slice(0, 300), choice: d.choice.slice(0, 300), rationale: d.rationale.slice(0, 500) })))}
conversation ([time session role]):
`);
  const lines = m.narrative.map((n) => scrub(`[${local(n.ts)} ${n.session_id.slice(0, 8)} ${n.role}] ${n.content}`));
  return head + fitLines(lines, MAX_PROMPT_CHARS - head.length - 100).join("\n");
}

/** Notes from a distiller's JSON (tolerates prose or a fence around it). */
export function parseNotes(raw: string): unknown[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("distiller returned no JSON");
  const d = JSON.parse(raw.slice(start, end + 1)) as { notes?: unknown };
  return Array.isArray(d.notes) ? d.notes : [];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Keep the notes of a known kind with a title and body; keep only evidence
 * the material contains (sessions by full id or 8-char key, commits, PRs).
 */
export function validateNotes(raw: unknown[], m: CurateMaterial): KnowledgeNote[] {
  const out: KnowledgeNote[] = [];
  for (const n of raw) {
    if (!n || typeof n !== "object") continue;
    const x = n as Record<string, unknown>;
    if (!(NOTE_KINDS as readonly string[]).includes(String(x.kind))) continue;
    const title = scrub(String(x.title ?? "").trim());
    const body = scrub(String(x.body ?? "").trim());
    if (!title || !body) continue;
    const ev = (x.evidence ?? {}) as Record<string, unknown>;
    const sessions = strings(ev.sessions)
      .filter((k) => k.length >= 8)
      .map((k) => m.recall.sessions.find((s) => s.id === k || s.id.startsWith(k.slice(0, 8))))
      .filter((s): s is NonNullable<typeof s> => !!s);
    out.push({
      kind: x.kind as NoteKind,
      title,
      body,
      targets: strings(x.targets).map(scrub),
      evidence: {
        sessions: [...new Map(sessions.map((s) => [s.id, { id: s.id, started: local(s.started_at), ended: local(s.ended_at) }])).values()],
        commits: strings(ev.commits).filter(
          (c) => c.length >= 7 && /^[0-9a-f]+$/i.test(c) && m.recall.commits.some((k) => k.startsWith(c) || c.startsWith(k)),
        ),
        prs: strings(ev.prs).filter((p) => m.recall.prs.includes(p)),
      },
    });
  }
  return out;
}

const yamlStr = (s: string): string => JSON.stringify(s);
const yamlList = (items: string[], indent: string): string =>
  items.length ? items.map((i) => `\n${indent}- ${/^[\w./:@#-]+$/.test(i) ? i : yamlStr(i)}`).join("") : " []";

/** One note as markdown with YAML front matter. */
export function renderNote(n: KnowledgeNote, ticket: string, generatedAt: string = new Date().toISOString()): string {
  const sessions = n.evidence.sessions.length
    ? n.evidence.sessions.map((s) => `\n    - id: ${s.id}\n      started: ${s.started}\n      ended: ${s.ended}`).join("")
    : " []";
  const front = [
    "---",
    `ticket: ${ticket}`,
    `kind: ${n.kind}`,
    `title: ${yamlStr(n.title)}`,
    "status: proposed",
    `targets:${yamlList(n.targets, "  ")}`,
    "evidence:",
    `  sessions:${sessions}`,
    `  commits:${yamlList(n.evidence.commits, "    ")}`,
    `  prs:${yamlList(n.evidence.prs, "    ")}`,
    "generated_by: lazyobserver curate",
    `generated_at: ${generatedAt}`,
    "---",
  ].join("\n");
  return scrub(`${front}\n\n# ${n.title}\n\n${n.body}\n`);
}

const slug = (s: string): string =>
  s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "note";

/** Write notes into `outDir` (atomic per file); same ticket+kind+title replaces. */
export function writeNotes(notes: KnowledgeNote[], ticket: string, outDir: string): string[] {
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  for (const n of notes) {
    const file = path.join(outDir, `${ticket}-${n.kind.replace("_", "-")}-${slug(n.title)}.md`);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, renderNote(n, ticket), "utf8");
    renameSync(tmp, file);
    written.push(file);
  }
  return written;
}

/** Notes without an LLM: one decision note per recorded decision. */
export function offlineNotes(m: CurateMaterial): KnowledgeNote[] {
  return validateNotes(
    m.recall.decisions.map((d) => ({
      kind: "decision",
      title: d.context,
      body: `**Decision:** ${d.choice}\n\n**Why:** ${d.rationale}${d.options.length ? `\n\n**Options considered:** ${d.options.join(", ")}` : ""}`,
      targets: [],
      evidence: { sessions: d.sessions, commits: d.commits, prs: d.prs },
    })),
    m,
  );
}

/** Resolve through symlinks for the deepest existing ancestor of `p`. */
function realAncestor(p: string): string {
  const parts: string[] = [];
  let cur = path.resolve(p);
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const real = existsSync(cur) ? realpathSync(cur) : cur;
  return path.join(real, ...parts);
}

/**
 * Where an agent (the MCP tool) may write notes: `out` relative to the root
 * (default `inbox`), never with "..", never outside the root (symlinks included).
 * Returns the folder, or null when `out` is refused.
 */
export function notesFolder(root: string, out?: string): string | null {
  const want = out ?? "inbox";
  if (want.split(/[\\/]+/).includes("..")) return null;
  const base = path.resolve(root);
  const target = path.isAbsolute(want) ? path.resolve(want) : path.resolve(base, want);
  const rel = path.relative(base, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  // also verify after resolving symlinks so a link inside root cannot escape
  const realBase = realAncestor(base);
  const realTarget = realAncestor(target);
  const realRel = path.relative(realBase, realTarget);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) return null;
  return target;
}
