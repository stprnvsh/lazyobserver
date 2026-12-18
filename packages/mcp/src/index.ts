#!/usr/bin/env node
/**
 * lazyobserver MCP server (stdio) — registered user-scope so EVERY Claude
 * Code session (CLI + VS Code) gets these tools:
 *
 *   memory_search  — durable codebase knowledge (hybrid BM25+vector)
 *   work_recall    — past days: journal + real conversation history
 *   memory_save    — persist an insight mid-session
 *   journal_note   — thought-process breadcrumb into today's journal
 *   daily_brief    — read a day's journal
 *
 * Reads hit LanceDB directly (MVCC-safe); writes go through the spool —
 * the daemon stays the single writer.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  areaRecall,
  buildCuratePrompt,
  buildHandoff,
  curateMaterial,
  decisionsRegister,
  Embedder,
  loadConfig,
  NOTE_KINDS,
  notesFolder,
  paths,
  redactText,
  renderTicketRecall,
  Store,
  ticketFromBranch,
  ticketRecall,
  validateNotes,
  writeNotes,
} from "@lazyobserver/core";
import { healthReport, renderHealth } from "@lazyobserver/daemon/healthreport";
import path from "node:path";

import {
  dailyBrief,
  journalNote,
  memorySave,
  memorySearch,
  tasksToday,
  taskUpdate,
  workRecall,
  type Ctx,
} from "./handlers.js";

export * from "./handlers.js";

/** The server with every tool registered (transport-agnostic, testable). */
export function createServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "lazyobserver", version: "0.1.0" });
  // tool output is a handoff into a session: always scrubbed, since rows
  // captured with redaction off still hold raw secrets; JSON answers are
  // redacted field by field so paths stay intact and JSON stays valid.
  const text = (t: string): { content: { type: "text"; text: string }[] } => ({
    content: [{ type: "text", text: redactText(t).text }],
  });

  server.tool(
    "memory_search",
    "Search lazyobserver's durable codebase memory (decisions, gotchas, runbooks, features) with hybrid keyword+semantic retrieval. Use for 'how does X work', 'why was Y chosen', exact identifiers/error strings.",
    {
      query: z.string().describe("what to look for — phrasing or exact identifiers"),
      repo: z.string().optional().describe("filter to one repo path"),
      kind: z
        .enum(["decision", "feature", "gotcha", "runbook", "reference", "preference"])
        .optional(),
      k: z.number().int().min(1).max(25).optional(),
      include_superseded: z.boolean().optional(),
    },
    async (args) => text(await memorySearch(ctx, args)),
  );

  server.tool(
    "work_recall",
    "Search past work: daily journals AND actual conversation history. Use for 'what did we do on Tuesday', 'how did we fix X last week', 'what was discussed about Y'.",
    {
      query: z.string(),
      date_from: z.string().optional().describe("YYYY-MM-DD"),
      date_to: z.string().optional().describe("YYYY-MM-DD"),
      k: z.number().int().min(1).max(25).optional(),
    },
    async (args) => text(await workRecall(ctx, args)),
  );

  server.tool(
    "memory_save",
    "Persist a durable insight about the codebase (a gotcha found, a decision made, how something works). Saved immediately — don't wait for end of day.",
    {
      kind: z.enum(["decision", "feature", "gotcha", "runbook", "reference", "preference"]),
      title: z.string(),
      body: z.string().describe("the full insight; markdown ok"),
      repo: z.string().optional().describe("repo path this belongs to"),
      scope: z.enum(["repo", "workspace", "global"]).optional(),
      supersedes: z.string().optional().describe("id of a memory this replaces"),
    },
    async (args) => text(await memorySave(ctx, args)),
  );

  server.tool(
    "journal_note",
    "Drop a thought-process breadcrumb into today's work journal (reasoning, trade-offs weighed, why an approach was picked/rejected). Feeds the daily report.",
    {
      text: z.string(),
      title: z.string().optional(),
    },
    async (args) => text(await journalNote(ctx, args)),
  );

  server.tool(
    "daily_brief",
    "Read a day's journal: the composed day document plus all notes.",
    { date: z.string().optional().describe("YYYY-MM-DD, default today") },
    async (args) => text(await dailyBrief(ctx, args)),
  );

  server.tool(
    "tasks_today",
    "List open tasks (unified ClickUp + GitHub list). Use when asked what's on the plate / in the sprint. Filter by assignee name to see one person's tasks.",
    { assignee: z.string().optional().describe("only tasks assigned to this name") },
    async (args) => text(await tasksToday(ctx, args)),
  );

  server.tool(
    "task_update",
    "Record a task status transition locally (todo/in_progress/review/done/blocked) with an optional journal comment. The authoritative two-way push happens via `lzo tasks done <id>`.",
    {
      ref: z.string().describe("task id or source id (e.g. github:owner/repo#12)"),
      status: z.enum(["todo", "in_progress", "review", "done", "blocked"]),
      comment: z.string().optional(),
    },
    async (args) => text(await taskUpdate(ctx, args)),
  );

  // ------------------------------------------------------------------------
  // the Code Development Workflow (docs/WORKFLOW.md is the contract)
  // ------------------------------------------------------------------------
  const error = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });
  const ticketOf = (raw: string): string | null => ticketFromBranch(raw) || null;
  const validDate = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(`${d}T00:00:00`));

  server.tool(
    "ticket_recall",
    "Everything captured for a ClickUp ticket across repos and days: sessions (with summaries and workflow steps), the user's prompts, files touched, commits, pull requests and decisions. Use at the start of work on a ticket or when reviewing one.",
    {
      ticket: z.string().describe("CU-<id>, e.g. CU-86c1abc2d"),
      format: z.enum(["markdown", "json"]).optional(),
    },
    async (args) => {
      const t = ticketOf(args.ticket);
      if (!t) return error(`not a ticket id: "${args.ticket}" (expected CU-<id>)`);
      const r = await ticketRecall(ctx.store, t);
      return text(args.format === "json" ? JSON.stringify(r, null, 2) : renderTicketRecall(r));
    },
  );

  server.tool(
    "curate_ticket",
    "Distil a ticket's sessions into knowledge notes for a docs pull request (kinds: decision = ADR candidate, fact = runbook/concept change, gotcha = skill improvement, story_status = stories.yaml/PSD status). Call without `notes` to get the material and the note schema; distil it yourself; call again with `notes` (and `out`, e.g. docs-agents-skills/engineering/knowledge/inbox) to write them. Evidence is checked against the store; notes are redacted and written as files only.",
    {
      ticket: z.string().describe("CU-<id>"),
      notes: z
        .array(
          z.object({
            kind: z.enum(NOTE_KINDS),
            title: z.string(),
            body: z.string().describe("markdown"),
            targets: z.array(z.string()).optional().describe("doc paths, skill names or story/PSD ids"),
            evidence: z
              .object({ sessions: z.array(z.string()).optional(), commits: z.array(z.string()).optional(), prs: z.array(z.string()).optional() })
              .optional(),
          }),
        )
        .optional(),
      out: z
        .string()
        .optional()
        .describe("folder under the notes root (default inbox); the root is ~/.lazyobserver/exports/knowledge or settings.knowledgeRoot; other paths are refused"),
    },
    async (args) => {
      const t = ticketOf(args.ticket);
      if (!t) return error(`not a ticket id: "${args.ticket}" (expected CU-<id>)`);
      const material = await curateMaterial(ctx.store, t, { budget: 30_000 });
      if (!args.notes) return text(buildCuratePrompt(material));
      const cfg = await loadConfig();
      const root = cfg.settings.knowledgeRoot ?? path.join(paths.exports(), "knowledge");
      const out = notesFolder(root, args.out);
      if (!out) return error(`refused: notes are written only under ${root} (no "..", no other path)`);
      const notes = validateNotes(args.notes, material);
      const files = writeNotes(notes, t, out);
      return text(`${files.length} note(s) written (${args.notes.length - notes.length} rejected):\n${files.join("\n")}`);
    },
  );

  server.tool(
    "area_recall",
    "Planning recall (workflow step 3): what was learned before about an area — the tickets and sessions that edited given paths, and the decisions, memories and day docs that mention the paths, user-story/PSD ids or keywords.",
    {
      paths: z.array(z.string()).optional().describe("path fragments, e.g. apisim/views"),
      story_ids: z.array(z.string()).optional().describe("user-story or PSD ids, e.g. US-12, PSD-3"),
      keywords: z.array(z.string()).optional(),
    },
    async (args) => {
      const r = await areaRecall(ctx.store, { paths: args.paths ?? [], storyIds: args.story_ids ?? [], keywords: args.keywords ?? [] });
      return text(JSON.stringify(r, null, 2));
    },
  );

  server.tool(
    "decisions",
    "The decisions register drawn from sessions: decisions with their options, choice, rationale and links (tickets, sessions, commits, PRs), newest first. Filter by ticket, repo, dates or text.",
    {
      ticket: z.string().optional(),
      repo: z.string().optional(),
      since: z.string().optional().describe("YYYY-MM-DD"),
      until: z.string().optional().describe("YYYY-MM-DD"),
      text: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async (args) => {
      const ticket = args.ticket ? ticketOf(args.ticket) : undefined;
      if (args.ticket && !ticket) return error(`not a ticket id: "${args.ticket}"`);
      if (args.since && !validDate(args.since)) return error("since must be YYYY-MM-DD");
      if (args.until && !validDate(args.until)) return error("until must be YYYY-MM-DD");
      const rows = await decisionsRegister(ctx.store, { ...args, ticket: ticket ?? undefined });
      return text(rows.length ? JSON.stringify(rows, null, 2) : "No decisions match.");
    },
  );

  server.tool(
    "handoff",
    "A lzo.handoff.v1 handoff for a ticket or a day: sessions with summaries, tickets with commits and PRs, decisions, notes and each session's open thread. For the handoff skill and the next agent.",
    {
      ticket: z.string().optional().describe("CU-<id>"),
      date: z.string().optional().describe("YYYY-MM-DD (default today)"),
    },
    async (args) => {
      if (args.ticket) {
        const t = ticketOf(args.ticket);
        if (!t) return error(`not a ticket id: "${args.ticket}"`);
        return text(JSON.stringify(await buildHandoff(ctx.store, { ticket: t }), null, 2));
      }
      const date = args.date ?? new Date().toLocaleDateString("en-CA");
      if (!validDate(date)) return error("date must be YYYY-MM-DD");
      return text(JSON.stringify(await buildHandoff(ctx.store, { date }), null, 2));
    },
  );

  server.tool(
    "health",
    "lazyobserver's own health: capture completeness today, backlog, write errors, disk, last compaction, last day doc, task and memory-import freshness.",
    {},
    async () => {
      const r = await healthReport();
      return text(`${renderHealth(r)}\n\n${JSON.stringify(r, null, 2)}`);
    },
  );

  return server;
}

async function main(): Promise<void> {
  const store = await Store.open();
  const embedder = new Embedder(); // lazy-loads the local model on first use
  await createServer({ store, embedder }).connect(new StdioServerTransport());
}

// only run as a server when executed directly (bin), not when imported
if (
  process.argv[1] &&
  (process.argv[1].endsWith("mcp/dist/index.js") ||
    process.argv[1].endsWith("lazyobserver-mcp"))
) {
  main().catch((err) => {
    console.error("[mcp] fatal:", err);
    process.exit(1);
  });
}
