/**
 * Requirements encoded here:
 *  - A hook event from a worktree or a subdirectory of a repo is stored
 *    under the main repo and the main repo's workspaces, and so is the
 *    session it touches. The cwd used to be stored as it came, and only an
 *    exact match against a workspace's repos gave a workspace, so worktree
 *    and subdirectory sessions had none.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addWorkspace, TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";
import { makeGitFixture, type GitFixture } from "./helpers/git-repo.js";

let tmp: string;
let repo: GitFixture;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

async function hookEvent(name: string, payload: Record<string, unknown>): Promise<void> {
  await writeFile(
    path.join(tmp, "home", "spool", name),
    `${JSON.stringify(payload)}\n${JSON.stringify({ _lzo: { ts: 1000 } })}\n`,
  );
}

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-spool-attr-")));
  // the repo lives outside the lazyobserver home: cwds inside it are lazyobserver's own runs
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  mkdirSync(path.join(tmp, "home", "spool"), { recursive: true });
  mkdirSync(path.join(tmp, "git"));
  repo = makeGitFixture(path.join(tmp, "git"));
  await addWorkspace("transcality", { repos: [repo.main] });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("spool attribution", () => {
  it("stores worktree and subdirectory events and sessions under the main repo", async () => {
    await hookEvent("evt-wt.json", {
      hook_event_name: "UserPromptSubmit",
      session_id: "s-wt",
      cwd: repo.worktree,
      prompt: "fix the webhook",
    });
    await hookEvent("evt-sub.json", { hook_event_name: "Stop", session_id: "s-sub", cwd: repo.subdir });
    const store = new FakeStore();
    const writer = new Writer(store.asStore(), fakeEmbed);

    expect(await processSpoolOnce(writer)).toBe(2);

    const main = { repo: repo.main, workspace: "transcality" };
    expect(store.rows(TABLES.events).map((r) => [r.id, r.repo, r.workspace]).sort()).toEqual([
      ["sub", main.repo, main.workspace],
      ["wt", main.repo, main.workspace],
    ]);
    expect(store.rows(TABLES.sessions).map((r) => [r.id, r.repo, r.workspace]).sort()).toEqual([
      ["s-sub", main.repo, main.workspace],
      ["s-wt", main.repo, main.workspace],
    ]);
  });
});
