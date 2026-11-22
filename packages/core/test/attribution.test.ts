/**
 * Requirements encoded here (repo attribution for sessions and events):
 *  - A path inside a git worktree (`~/wt/*`, `<repo>/.claude/worktrees/*`)
 *    resolves to the main repo it was cut from; a subdirectory resolves to
 *    its repo root; a submodule to its own root. Outside git: null.
 *  - A `.claude/worktrees/<name>` path that no longer exists still resolves
 *    to its repo (the path says which one).
 *  - Results are cached per path (one git call per distinct cwd).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveMainRepo } from "../src/attribution.js";

let tmp: string;
let main: string;

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    stdio: "ignore",
  });
};

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-attr-")));
  main = path.join(tmp, "django_base_login");
  mkdirSync(path.join(main, "transcality"), { recursive: true });
  git(tmp, "init", "-q", main);
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", path.join(tmp, "wt", "be-feature"));
  git(main, "worktree", "add", "-q", path.join(main, ".claude", "worktrees", "agent-1"));
  mkdirSync(path.join(tmp, "not-a-repo"));
  const lib = path.join(tmp, "od-lib");
  git(tmp, "init", "-q", lib);
  git(lib, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "od-modifications");
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("resolveMainRepo", () => {
  it("maps the repo, its subdirs and its worktrees to the main repo", () => {
    expect(resolveMainRepo(main)).toBe(main);
    expect(resolveMainRepo(path.join(main, "transcality"))).toBe(main);
    expect(resolveMainRepo(path.join(tmp, "wt", "be-feature"))).toBe(main);
    expect(resolveMainRepo(path.join(main, ".claude", "worktrees", "agent-1"))).toBe(main);
  });

  it("maps a submodule to its own root, not the parent's .git/modules", () => {
    const sub = path.join(main, "od-modifications");
    expect(resolveMainRepo(sub)).toBe(sub);
  });

  it("falls back to the path for a vanished .claude worktree", () => {
    expect(resolveMainRepo(path.join(main, ".claude", "worktrees", "gone", "src"))).toBe(main);
  });

  it("returns null outside git, and caches per path", () => {
    expect(resolveMainRepo(path.join(tmp, "not-a-repo"))).toBeNull();
    const wt = path.join(tmp, "wt", "be-feature");
    expect(resolveMainRepo(wt)).toBe(main);
    rmSync(path.join(tmp, "wt"), { recursive: true, force: true });
    expect(resolveMainRepo(wt)).toBe(main); // cached, no second git call
  });
});
