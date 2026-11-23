/**
 * Requirements encoded here:
 *  - `lzo capture backfill` queues recovered mid-turn prompts with the same
 *    ids AND the same attribution as the live tailer: a prompt from a
 *    worktree or a subdirectory gets the main repo and its workspaces, so a
 *    backfill never overwrites the tailer's rows with the worktree path.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { addProfile, addWorkspace } from "@lazyobserver/core";

import { makeGitFixture, type GitFixture } from "../../daemon/test/helpers/git-repo.js";
import { backfillPrompts } from "../src/lib/backfill.js";

// backfill needs only the parser; the daemon's index would start a daemon on argv "run"
vi.mock("@lazyobserver/daemon", () => import("../../daemon/src/transcript/parser.js"));

let tmp: string;
let repo: GitFixture;

function queuedPromptLine(uuid: string, sessionId: string, cwd: string, text: string): string {
  const attachment = { type: "queued_command", prompt: [{ type: "text", text }] };
  const timestamp = new Date().toISOString();
  return JSON.stringify({ type: "attachment", uuid, sessionId, cwd, timestamp, attachment }) + "\n";
}

const queued = (): { table: string; row: Record<string, unknown> }[] => {
  const spool = path.join(tmp, "home", "spool");
  return readdirSync(spool)
    .filter((f) => f.startsWith("mem-"))
    .map((f) => JSON.parse(readFileSync(path.join(spool, f), "utf8")));
};

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-backfill-")));
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  mkdirSync(path.join(tmp, "git"));
  repo = makeGitFixture(path.join(tmp, "git"));
  await addWorkspace("transcality", { repos: [repo.main] });
  await addProfile("work", path.join(tmp, "claude"));
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("backfillPrompts", () => {
  it("attributes worktree and subdirectory prompts to the main repo", async () => {
    const projects = path.join(tmp, "claude", "projects");
    await mkdir(path.join(projects, "-wt-feature"), { recursive: true });
    await writeFile(
      path.join(projects, "-wt-feature", "s-wt.jsonl"),
      queuedPromptLine("q-wt", "s-wt", repo.worktree, "and the tests"),
    );
    await mkdir(path.join(projects, "-repo-src"), { recursive: true });
    await writeFile(
      path.join(projects, "-repo-src", "s-sub.jsonl"),
      queuedPromptLine("q-sub", "s-sub", repo.subdir, "and the docs"),
    );

    expect(await backfillPrompts(1)).toMatchObject({ promptsRecovered: 2, eventsQueued: 2, messagesQueued: 2 });

    const rows = queued().map(({ table, row }) => [table, row.id, row.repo, row.workspace ?? null]);
    expect(rows.sort()).toEqual([
      ["events", "att-q-sub", repo.main, "transcality"],
      ["events", "att-q-wt", repo.main, "transcality"],
      ["messages", "q-sub#0#0", repo.main, null],
      ["messages", "q-wt#0#0", repo.main, null],
    ]);
  });
});
