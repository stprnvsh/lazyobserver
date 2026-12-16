/**
 * `lzo tag` — set or override a session's ticket and workflow step. The
 * workflow plugin's SessionStart hook calls it; a person can too.
 *
 *   lzo tag --session <id> [--ticket CU-<id>] [--step build]
 *   lzo tag --hook [--ticket ...] [--step ...]   (hook JSON on stdin)
 *
 * It writes a tag-*.json request into the spool; the daemon (the single
 * writer) applies it to the session and its later events. In --hook mode
 * the session and cwd come from stdin, the ticket defaults to the one in
 * the branch at that cwd, and it never fails a session start.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  currentBranch,
  normalizeStep,
  paths,
  resolveMainRepo,
  Store,
  TABLES,
  ticketFromBranch,
  ticketFromPath,
} from "@lazyobserver/core";
import { Command } from "commander";

import { fail, info, ok } from "../ui.js";

export interface TagRequest {
  session_id: string;
  ticket?: string;
  step?: string;
  ts: number;
}

/** Queue a tag request for the daemon (atomic: temp file, then rename). */
export async function queueTag(req: TagRequest): Promise<string> {
  const dir = paths.spool();
  await mkdir(dir, { recursive: true });
  const name = `tag-${req.ts}-${randomBytes(4).toString("hex")}.json`;
  const tmp = path.join(dir, `.${name}.tmp`);
  await writeFile(tmp, JSON.stringify(req), "utf8");
  await rename(tmp, path.join(dir, name));
  return name;
}

async function readStdin(ms = 1_500): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    const timer = setTimeout(() => resolve(data), ms);
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on("error", () => resolve(data));
  });
}

/** The newest session in this repo touched within 10 min (manual use inside a session). */
async function latestSessionHere(cwd: string): Promise<string | null> {
  const repo = resolveMainRepo(cwd);
  if (!repo) return null;
  const since = Date.now() - 10 * 60_000;
  const rows = (await (await (await Store.open()).table(TABLES.sessions))
    .query()
    .where(`repo = '${repo.replace(/'/g, "''")}' AND ended_at >= ${since}`)
    .select(["id", "ended_at"])
    .toArray()) as { id: string; ended_at: number }[];
  rows.sort((a, b) => b.ended_at - a.ended_at);
  return rows[0]?.id ?? null;
}

export function tagCommand(): Command {
  return new Command("tag")
    .description("set or override a session's ticket (CU-<id>) and workflow step")
    .option("--session <id>", "session id (default: from --hook stdin, else the newest session in this repo)")
    .option("--ticket <CU-id>", "ticket, e.g. CU-86c1abc2d (default with --hook: from the branch)")
    .option("--step <step>", "workflow step: file, triage, plan, approve, schedule, build, review, merge, docs, complete")
    .option("--hook", "hook mode: session and cwd from the hook JSON on stdin; never fails")
    .action(async (opts: { session?: string; ticket?: string; step?: string; hook?: boolean }) => {
      const refuse = (msg: string): void => {
        if (opts.hook) process.exit(0);
        fail(msg);
        process.exitCode = 1;
      };
      try {
        let session = opts.session ?? "";
        let cwd = process.cwd();
        if (opts.hook) {
          const hook = JSON.parse(await readStdin()) as { session_id?: string; cwd?: string };
          session ||= hook.session_id ?? "";
          if (hook.cwd) cwd = hook.cwd;
        }
        if (!session) session = (await latestSessionHere(cwd)) ?? "";
        if (!session) return refuse("no session: pass --session <id> (or --hook with the hook JSON on stdin)");

        let ticket = "";
        if (opts.ticket) {
          ticket = ticketFromBranch(opts.ticket);
          if (!ticket) return refuse(`not a ticket id: "${opts.ticket}" (expected CU-<id>)`);
        } else if (opts.hook) {
          ticket = ticketFromBranch(currentBranch(cwd, 0)) || ticketFromPath(cwd);
        }
        let step = "";
        if (opts.step) {
          step = normalizeStep(opts.step) ?? "";
          if (!step) return refuse(`not a workflow step: "${opts.step}"`);
        }
        if (!ticket && !step) return refuse("nothing to tag: give --ticket and/or --step");

        await queueTag({ session_id: session, ...(ticket ? { ticket } : {}), ...(step ? { step } : {}), ts: Date.now() });
        if (!opts.hook) {
          ok(`tagged session ${session}: ${ticket || "(ticket unchanged)"} ${step || "(step unchanged)"}`);
          info("the daemon applies it within ~2 s");
        }
      } catch (err) {
        return refuse((err as Error).message);
      }
      if (opts.hook) process.exit(0);
    });
}
