/**
 * SessionStart brief — the compact context block injected into every new
 * Claude Code session (via a SessionStart hook that prints to stdout).
 *
 * Fast by construction: filter-only queries (no embedding, no LLM), small
 * result sets, hard character cap. Content: the latest day-doc summary (only
 * if at most DAY_DOC_MAX_AGE_DAYS old), recent journal notes, and this repo's
 * top active memories, plus a pointer to the MCP tools for deeper recall.
 */
import { resolveMainRepo } from "./attribution.js";
import { ticketRecall } from "./recall.js";
import { currentBranch, ticketFromBranch, ticketFromPath } from "./ticket.js";
import { normalizeRepoPath } from "./config.js";
import { DAY_DOC_MAX_AGE_DAYS, isRecentDayDoc } from "./freshness.js";
import { redactSecrets } from "./redact.js";
import { localDate } from "./store/search.js";
import { Store, TABLES } from "./store/index.js";

const MAX_CHARS = 1800;

export async function buildSessionStartBrief(
  store: Store,
  repoPath: string | undefined,
  now: Date = new Date(),
): Promise<string> {
  const parts: string[] = [];
  const today = localDate(now);

  // on a ticket branch: what earlier sessions of that ticket did
  if (repoPath) {
    const ticket = ticketFromBranch(currentBranch(repoPath, 0)) || ticketFromPath(repoPath);
    if (ticket) {
      const r = await ticketRecall(store, ticket, { maxPrompts: 0 });
      const last = r.sessions[r.sessions.length - 1];
      if (last) {
        parts.push(
          `Ticket ${ticket}: ${r.sessions.length} earlier session(s), last ${localDate(new Date(last.ended_at))}` +
            (last.summary ? `: ${last.summary.replace(/\s+/g, " ").slice(0, 300)}` : "") +
            (r.commits.length ? `; commits ${r.commits.slice(-5).join(" ")}` : "") +
            (r.prs.length ? `; PRs ${r.prs.slice(-3).join(" ")}` : "") +
            ". More: MCP ticket_recall.",
        );
      }
    }
  }

  // latest day document (yesterday's compiled journal, or today's if present)
  const daily = await store.table(TABLES.dailyMemory);
  const dayDocs = (
    (await daily
      .query()
      .where("kind = 'day_doc'")
      .select(["date", "body"])
      .toArray()) as {
      date: string;
      body: string;
    }[]
  ).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const latest = dayDocs[0];
  if (latest && isRecentDayDoc(String(latest.date), today)) {
    parts.push(
      `Last day doc (${latest.date}): ${String(latest.body).replace(/\s+/g, " ").slice(0, 450)}`,
    );
  } else {
    parts.push(
      `No recent journal (none in the last ${DAY_DOC_MAX_AGE_DAYS} days${latest ? `; newest is ${latest.date}` : ""}). Run \`lzo eod\` to distill the day.`,
    );
  }

  // today's journal notes so far
  const todayEntries = (await daily
    .query()
    .where(`date = '${today}' AND kind = 'entry'`)
    .limit(50)
    .toArray()) as { title: string; body: string }[];
  if (todayEntries.length > 0) {
    parts.push(
      `Today so far (${todayEntries.length} notes): ` +
        todayEntries
          .slice(-3)
          .map((e) => (e.title ? e.title : String(e.body).slice(0, 80)))
          .join(" · "),
    );
  }

  // this repo's top active memories (a worktree's are its main repo's)
  if (repoPath) {
    const repo = resolveMainRepo(repoPath) ?? normalizeRepoPath(repoPath);
    const mem = await store.table(TABLES.codebaseMemory);
    const rows = (
      (await mem
        .query()
        .where(`repo = '${repo.replace(/'/g, "")}' AND status = 'active'`)
        .limit(200)
        .toArray()) as { kind: string; title: string; updated_at: number }[]
    ).sort((a, b) => Number(b.updated_at) - Number(a.updated_at));
    if (rows.length > 0) {
      parts.push(
        `Repo memory (${rows.length} active): ` +
          rows
            .slice(0, 6)
            .map((r) => `[${r.kind}] ${r.title}`)
            .join(" · "),
      );
    }
  }

  if (parts.length === 0) return "";

  // a handoff into a session: always scrubbed (rows may predate redaction)
  const brief = redactSecrets(
    "lazyobserver context:\n" +
      parts.map((p) => `- ${p}`).join("\n") +
      "\n- Deeper recall: MCP tools memory_search / work_recall / daily_brief. Save insights with memory_save, thought process with journal_note.",
  ).text;
  return brief.length > MAX_CHARS ? brief.slice(0, MAX_CHARS) + "…" : brief;
}
