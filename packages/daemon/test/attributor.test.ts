/**
 * Requirements encoded here (ticket attribution at capture):
 *  - every event and session gets repo (main repo path), repo_id (from the
 *    origin remote, not a configured list), branch, ticket and step;
 *  - the ticket comes from, in order: a `lzo tag` override for the session,
 *    the branch, the worktree path, the one ticket a prompt of the session
 *    named; each with its source;
 *  - hook events carry no branch, so it is read from git at the cwd;
 *  - tags persist across a daemon restart (session-tags.json).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfigSchema } from "@lazyobserver/core";

import { Attributor } from "../src/attribution.js";

let dir: string;
let main: string;
let wt: string;
let plain: string;
const cfg = ConfigSchema.parse({ workspaces: [{ name: "transcality" }] });

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-attr-")));
  main = path.join(dir, "django_base_login");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "dev");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "remote", "add", "origin", "git@github.com:Transcality/django_base_login.git");
  wt = path.join(dir, "wt", "be-CU-86c1abc2d-export");
  git(main, "worktree", "add", "-q", "-b", "feat/CU-86c1abc2d-export", wt);
  plain = path.join(dir, "notes");
  mkdirSync(plain);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Attributor.resolve", () => {
  it("names the repo by its remote and the ticket by the worktree's branch", async () => {
    const a = new Attributor(path.join(dir, "tags-1.json"));
    expect(a.resolve(cfg, { sessionId: "s1", cwd: path.join(wt) })).toEqual({
      repo: main,
      repo_id: "Transcality/django_base_login",
      workspace: "transcality",
      branch: "feat/CU-86c1abc2d-export",
      ticket: "CU-86c1abc2d",
      ticket_source: "branch",
      step: "",
    });
  });

  it("uses the branch a transcript line reports over the checked-out one", () => {
    const a = new Attributor(path.join(dir, "tags-2.json"));
    const r = a.resolve(cfg, { sessionId: "s2", cwd: main, branch: "fix/CU-86c9zzz11-y" });
    expect(r).toMatchObject({ branch: "fix/CU-86c9zzz11-y", ticket: "CU-86c9zzz11", ticket_source: "branch" });
  });

  it("falls back to the one ticket a prompt named, for that turn only", () => {
    // a prompt-named ticket stuck to the rest of a session: on the copy a
    // long coordinator session put 82 % of all events on one ticket
    const a = new Attributor(path.join(dir, "tags-3.json"));
    expect(a.resolve(cfg, { sessionId: "s3", cwd: main }).ticket).toBe("");
    a.notePrompt("s3", "please plan CU-86c5plan1 before we build");
    expect(a.resolve(cfg, { sessionId: "s3", cwd: main })).toMatchObject({ ticket: "CU-86c5plan1", ticket_source: "prompt", branch: "dev" });
    a.notePrompt("s3", "<system-reminder>injected</system-reminder>"); // not a typed prompt: no change
    expect(a.resolve(cfg, { sessionId: "s3", cwd: main }).ticket).toBe("CU-86c5plan1");
    // a branch ticket wins over the prompt
    expect(a.resolve(cfg, { sessionId: "s3", cwd: wt }).ticket).toBe("CU-86c1abc2d");
    a.notePrompt("s3", "compare CU-86c1abc2d with CU-86c9zzz11"); // two tickets: none for this turn
    expect(a.resolve(cfg, { sessionId: "s3", cwd: main }).ticket).toBe("");
    a.notePrompt("s3", "back to CU-86c5plan1");
    a.notePrompt("s3", "now something unrelated"); // the next turn names none
    expect(a.resolve(cfg, { sessionId: "s3", cwd: main }).ticket).toBe("");
  });

  it("lets a tag override the ticket and set the step, and keeps it across a restart", async () => {
    const file = path.join(dir, "tags-4.json");
    const a = new Attributor(file);
    await a.applyTag("s4", { ticket: "CU-86c7over1", step: "review" });
    expect(a.resolve(cfg, { sessionId: "s4", cwd: wt })).toMatchObject({ ticket: "CU-86c7over1", ticket_source: "tag", step: "review" });
    const b = new Attributor(file);
    await b.load();
    expect(b.resolve(cfg, { sessionId: "s4", cwd: wt })).toMatchObject({ ticket: "CU-86c7over1", step: "review" });
    // a step-only tag keeps the branch ticket
    await b.applyTag("s5", { step: "build" });
    expect(b.resolve(cfg, { sessionId: "s5", cwd: wt })).toMatchObject({ ticket: "CU-86c1abc2d", ticket_source: "branch", step: "build" });
  });

  it("outside git: no repo id, no branch, ticket from the folder name if any", () => {
    const a = new Attributor(path.join(dir, "tags-5.json"));
    expect(a.resolve(cfg, { sessionId: "s6", cwd: plain })).toMatchObject({ repo_id: "", branch: "", ticket: "" });
    const cuDir = path.join(dir, "CU-86c3notes9");
    mkdirSync(cuDir);
    expect(a.resolve(cfg, { sessionId: "s6", cwd: cuDir })).toMatchObject({ ticket: "CU-86c3notes9", ticket_source: "path" });
  });
});
