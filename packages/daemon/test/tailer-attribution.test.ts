/**
 * Requirements encoded here:
 *  - A transcript from a worktree or a subdirectory of a repo is stored
 *    under the main repo: its session row (with the main repo's
 *    workspaces), the prompt events synthesized for queued prompts, and its
 *    messages. The line's cwd used to be stored as it came, so these rows
 *    carried the worktree path and no workspace.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addWorkspace, loadConfig, TABLES, type Config } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";
import { makeGitFixture, type GitFixture } from "./helpers/git-repo.js";

let tmp: string;
let projects: string;
let repo: GitFixture;
let cfg: Config;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.2));

const at = { timestamp: "2026-07-10T10:00:00.000Z" };

function userLine(uuid: string, sessionId: string, cwd: string, text: string): string {
  const message = { role: "user", content: [{ type: "text", text }] };
  return JSON.stringify({ type: "user", uuid, sessionId, cwd, ...at, message }) + "\n";
}

function queuedPromptLine(uuid: string, sessionId: string, cwd: string, text: string): string {
  const attachment = { type: "queued_command", prompt: [{ type: "text", text }] };
  return JSON.stringify({ type: "attachment", uuid, sessionId, cwd, ...at, attachment }) + "\n";
}

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-tail-attr-")));
  // the repo lives outside the lazyobserver home: cwds inside it are lazyobserver's own runs
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  mkdirSync(path.join(tmp, "home"));
  mkdirSync(path.join(tmp, "git"));
  projects = path.join(tmp, "projects");
  repo = makeGitFixture(path.join(tmp, "git"));
  await addWorkspace("transcality", { repos: [repo.main] });
  cfg = await loadConfig();
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailer attribution", () => {
  it("stores worktree and subdirectory sessions, prompts and messages under the main repo", async () => {
    const store = new FakeStore();
    const writer = new Writer(store.asStore(), fakeEmbed);
    const tailer = new TranscriptTailer([{ profile: "work", dir: projects }], writer, () => cfg);
    await tailer.loadState();
    await tailer.sweep(); // first scan: files created from now on are read from byte 0

    await mkdir(path.join(projects, "-wt-feature"), { recursive: true });
    await writeFile(
      path.join(projects, "-wt-feature", "s-wt.jsonl"),
      userLine("u-wt", "s-wt", repo.worktree, "fix the webhook") +
        queuedPromptLine("q-wt", "s-wt", repo.worktree, "and the tests"),
    );
    await mkdir(path.join(projects, "-repo-src"), { recursive: true });
    await writeFile(
      path.join(projects, "-repo-src", "s-sub.jsonl"),
      userLine("u-sub", "s-sub", repo.subdir, "rename the module"),
    );
    expect(await tailer.sweep()).toBe(3);
    await writer.flush();

    const main = { repo: repo.main, workspace: "transcality" };
    expect(store.rows(TABLES.sessions).map((r) => [r.id, r.repo, r.workspace]).sort()).toEqual([
      ["s-sub", main.repo, main.workspace],
      ["s-wt", main.repo, main.workspace],
    ]);
    expect(store.rows(TABLES.events).map((r) => [r.id, r.repo, r.workspace])).toEqual([
      ["att-q-wt", main.repo, main.workspace],
    ]);
    expect(store.rows(TABLES.messages).map((r) => [r.id, r.repo]).sort()).toEqual([
      ["q-wt#0#0", main.repo],
      ["u-sub#0#0", main.repo],
      ["u-wt#0#0", main.repo],
    ]);
  });
});
