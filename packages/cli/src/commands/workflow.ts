/**
 * The Code Development Workflow commands:
 *
 *   lzo ticket <CU-id>                  ticket recall (sessions, prompts, files, commits, PRs, decisions)
 *   lzo curate --ticket <CU-id>         knowledge notes for a docs PR (claude -p, or --offline)
 *   lzo handoff --ticket <CU-id>        lzo.handoff.v1 JSON + markdown for a ticket
 *   lzo daily [--date] [--catch-up]     the day's handoff; --catch-up first imports memory
 *                                       and syncs tasks; --distill also runs eod (sends to Claude)
 *   lzo decisions [filters]             the decisions register
 *   lzo area --paths/--stories/--keywords   planning recall for an area
 *   lzo health [--json]                 capture completeness and freshness (exit 1 on fail)
 *
 * All output is redacted; notes and handoffs are local files. Only eod and
 * curate without --offline send anything off the machine: a redacted,
 * sampled excerpt (at most 100,000 chars) to Claude through claude -p.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  areaRecall,
  buildCuratePrompt,
  buildHandoff,
  curateMaterial,
  decisionsRegister,
  localDate,
  offlineNotes,
  parseNotes,
  paths,
  renderHandoff,
  renderTicketRecall,
  Store,
  TABLES,
  ticketFromBranch,
  ticketRecall,
  validateNotes,
  writeNotes,
  type HandoffV1,
} from "@lazyobserver/core";
import { healthReport, renderHealth } from "@lazyobserver/daemon/healthreport";
import { Command } from "commander";

import { claudeRunner, type DistillRunner } from "../lib/eod.js";
import { eodCommand } from "./eod.js";
import { importClaudeMemory } from "./importcmd.js";
import { info, ok, warn } from "../ui.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function ticketArg(raw: string): string {
  const t = ticketFromBranch(raw);
  if (!t) throw new Error(`not a ticket id: "${raw}" (expected CU-<id>)`);
  return t;
}

/** Write a handoff as <dir>/<name>.json and .md; returns both paths. */
export async function writeHandoff(h: HandoffV1, dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const name = h.scope.kind === "day" ? `handoff-${h.scope.date}` : `handoff-${h.scope.ticket}`;
  const json = path.join(dir, `${name}.json`);
  const md = path.join(dir, `${name}.md`);
  await writeFile(json, JSON.stringify(h, null, 2) + "\n", "utf8");
  await writeFile(md, renderHandoff(h) + "\n", "utf8");
  return [json, md];
}

export interface CurateOptions {
  ticket: string;
  out?: string;
  offline?: boolean;
  dryRun?: boolean;
  runner?: DistillRunner;
}

/** `lzo curate`: distil a ticket's sessions into knowledge notes. */
export async function curateCommand(opts: CurateOptions): Promise<string[]> {
  const ticket = ticketArg(opts.ticket);
  const store = await Store.open();
  const material = await curateMaterial(store, ticket);
  store.close();
  if (material.recall.sessions.length === 0 && material.narrative.length === 0) {
    warn(`nothing captured for ${ticket} — no notes`);
    return [];
  }
  info(`${ticket}: ${material.recall.sessions.length} session(s), ${material.narrative.length} conversation chunks, ${material.recall.commits.length} commit(s)`);
  let notes;
  if (opts.offline) {
    notes = offlineNotes(material);
  } else {
    try {
      notes = validateNotes(parseNotes(await (opts.runner ?? claudeRunner)(buildCuratePrompt(material))), material);
    } catch (err) {
      warn(`distiller failed (${(err as Error).message}) — falling back to offline notes`);
      notes = offlineNotes(material);
    }
  }
  if (opts.dryRun) {
    for (const n of notes) info(`[${n.kind}] ${n.title}`);
    ok(`dry run: ${notes.length} note(s), nothing written`);
    return [];
  }
  const out = opts.out ?? path.join(paths.exports(), "knowledge", "inbox");
  const files = writeNotes(notes, ticket, out);
  ok(`${files.length} note(s) for ${ticket} in ${out}`);
  info(
    opts.offline
      ? "review them and open a docs PR; nothing was sent anywhere"
      : "review them and open a docs PR; the ticket's redacted material went to Claude through claude -p (no tools, no MCP)",
  );
  return files;
}

/** Days in the last `days` (before today) without a day doc. */
async function daysWithoutDayDoc(store: Store, today: string, days: number): Promise<string[]> {
  const have = new Set(
    ((await (await store.table(TABLES.dailyMemory)).query().where("kind = 'day_doc'").select(["date"]).toArray()) as { date: string }[]).map((r) => r.date),
  );
  const out: string[] = [];
  const t = new Date(`${today}T12:00:00`);
  for (let i = days; i >= 1; i--) {
    const d = new Date(t);
    d.setDate(d.getDate() - i);
    const s = localDate(d);
    if (!have.has(s)) out.push(s);
  }
  return out;
}

export function workflowCommands(): Command[] {
  const ticket = new Command("ticket")
    .argument("<ticket>", "CU-<id>")
    .description("what was captured for a ticket: sessions, prompts, files, commits, PRs, decisions")
    .option("--json", "machine-readable output")
    .action(async (raw: string, opts: { json?: boolean }) => {
      const store = await Store.open();
      const r = await ticketRecall(store, ticketArg(raw));
      store.close();
      console.log(opts.json ? JSON.stringify(r, null, 2) : renderTicketRecall(r));
    });

  const curate = new Command("curate")
    .description("distil a ticket's sessions into knowledge notes (decision, fact, gotcha, story_status) for a docs PR")
    .requiredOption("--ticket <ticket>", "CU-<id>")
    .option("--out <dir>", "folder for the notes, e.g. docs-agents-skills/engineering/knowledge/inbox")
    .option("--offline", "no LLM: one note per recorded decision")
    .option("--dry-run", "list the notes, write nothing")
    .action(async (opts: CurateOptions) => {
      await curateCommand(opts);
    });

  const handoff = new Command("handoff")
    .description("write lzo.handoff.v1 JSON + markdown for a ticket")
    .requiredOption("--ticket <ticket>", "CU-<id>")
    .option("--out <dir>", "folder (default ~/.lazyobserver/exports/handoff)")
    .action(async (opts: { ticket: string; out?: string }) => {
      const store = await Store.open();
      const h = await buildHandoff(store, { ticket: ticketArg(opts.ticket) });
      store.close();
      for (const f of await writeHandoff(h, opts.out ?? path.join(paths.exports(), "handoff"))) ok(f);
    });

  const daily = new Command("daily")
    .description("write the day's lzo.handoff.v1; --catch-up first imports memory and syncs tasks (and with --distill distils missing days)")
    .option("--date <date>", "YYYY-MM-DD (default today)")
    .option("--catch-up", "import memory files, pull tasks from connected sources")
    .option(
      "--distill",
      "with --catch-up: run lzo eod for the last 7 days without a day doc; this sends each day's redacted, sampled conversation (at most 100,000 chars) to Claude through claude -p on your account",
    )
    .option("--offline", "with --distill: mechanical day docs, nothing sent")
    .option("--out <dir>", "folder (default ~/.lazyobserver/exports/handoff)")
    .action(async (opts: { date?: string; catchUp?: boolean; distill?: boolean; offline?: boolean; out?: string }) => {
      const date = opts.date ?? localDate();
      if (!DATE.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00`))) throw new Error(`--date must be YYYY-MM-DD, got "${date}"`);
      if (opts.catchUp) {
        await importClaudeMemory();
        try {
          const { buildAdapters, syncTasks } = await import("../lib/tasks/sync.js");
          const adapters = await buildAdapters();
          if (adapters.clickup || adapters.github) {
            const store = await Store.open();
            const res = await syncTasks(store, adapters);
            store.close();
            ok(`tasks: ${res.pulled} pulled${res.errors.length ? `, ${res.errors.length} error(s)` : ""}`);
          } else info("tasks: no source connected");
        } catch (err) {
          warn(`tasks sync failed: ${(err as Error).message}`);
        }
        if (opts.distill) {
          const store = await Store.open();
          const missing = await daysWithoutDayDoc(store, date, 7);
          store.close();
          for (const d of missing) await eodCommand({ date: d, offline: opts.offline });
        } else {
          info("distillation off: no eod runs and nothing is sent to Claude (add --distill to opt in)");
        }
      }
      const store = await Store.open();
      const h = await buildHandoff(store, { date });
      store.close();
      for (const f of await writeHandoff(h, opts.out ?? path.join(paths.exports(), "handoff"))) ok(f);
    });

  const decisions = new Command("decisions")
    .description("the decisions register (from sessions), newest first")
    .option("--ticket <ticket>")
    .option("--repo <repo>")
    .option("--since <date>")
    .option("--text <text>")
    .option("--json")
    .action(async (opts: { ticket?: string; repo?: string; since?: string; text?: string; json?: boolean }) => {
      if (opts.since && !DATE.test(opts.since)) throw new Error("--since must be YYYY-MM-DD");
      const store = await Store.open();
      const rows = await decisionsRegister(store, { ...opts, ticket: opts.ticket ? ticketArg(opts.ticket) : undefined });
      store.close();
      if (opts.json) return console.log(JSON.stringify(rows, null, 2));
      if (!rows.length) return info("no decisions match");
      for (const d of rows) console.log(`- ${d.date} ${d.context}: ${d.choice}. ${d.rationale}${d.tickets.length ? ` [${d.tickets.join(", ")}]` : ""}`);
    });

  const area = new Command("area")
    .description("planning recall: what was learned before about paths, story/PSD ids or keywords")
    .option("--paths <list>", "comma-separated path fragments", "")
    .option("--stories <list>", "comma-separated story or PSD ids", "")
    .option("--keywords <list>", "comma-separated keywords", "")
    .option("--json")
    .action(async (opts: { paths: string; stories: string; keywords: string; json?: boolean }) => {
      const split = (s: string): string[] => s.split(",").map((x) => x.trim()).filter(Boolean);
      const store = await Store.open();
      const r = await areaRecall(store, { paths: split(opts.paths), storyIds: split(opts.stories), keywords: split(opts.keywords) });
      store.close();
      if (opts.json) return console.log(JSON.stringify(r, null, 2));
      console.log(`tickets: ${r.tickets.map((t) => t.ticket).join(", ") || "—"}`);
      for (const f of r.files.slice(0, 20)) console.log(`file ${f.path} (${f.edits})`);
      for (const d of r.decisions) console.log(`decision ${d.date} ${d.context}: ${d.choice}`);
      for (const m of r.memories) console.log(`memory [${m.kind}] ${m.title}`);
      for (const d of r.dayDocs) console.log(`day ${d.date}: ${d.excerpt.replace(/\s+/g, " ").slice(0, 160)}`);
    });

  const health = new Command("health")
    .description("capture completeness today, backlog, errors, disk, last compaction and eod, freshness")
    .option("--json")
    .action(async (opts: { json?: boolean }) => {
      const r = await healthReport();
      console.log(opts.json ? JSON.stringify(r, null, 2) : renderHealth(r));
      if (r.verdict === "fail") process.exitCode = 1;
    });

  return [ticket, curate, handoff, daily, decisions, area, health];
}
