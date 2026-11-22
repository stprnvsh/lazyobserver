/**
 * Requirements encoded here (repo attribution for sessions and events):
 *  - A path inside a git worktree (`~/wt/*`, `<repo>/.claude/worktrees/*`)
 *    resolves to the main repo it was cut from; a subdirectory resolves to
 *    its repo root; a submodule to its own root. Outside git: null.
 *  - A `.claude/worktrees/<name>` path that no longer exists still resolves
 *    to its repo (the path says which one).
 *  - Results are cached per path (one git call per distinct cwd).
 *  - Workspaces come from explicit config (path or main repo inside a listed
 *    repo) plus the GitHub org of the repo's origin remote (matching the
 *    workspace name or its githubOrgs), so unlisted repos still attribute.
 *  - discoverRepos finds repos under configured roots to a depth limit,
 *    skipping worktrees/submodules (`.git` file), hidden dirs, node_modules.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  attributePath,
  discoverRepos,
  parseGitHubOrg,
  resolveMainRepo,
  workspacesForPath,
} from "../src/attribution.js";
import { ConfigSchema } from "../src/config.js";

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
  git(main, "worktree", "add", "-q", path.join(tmp, "wt2", "be-other"));
  mkdirSync(path.join(tmp, "not-a-repo"));
  const lib = path.join(tmp, "od-lib");
  git(tmp, "init", "-q", lib);
  git(lib, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "od-modifications");
  git(main, "remote", "add", "origin", "git@github.com:Transcality/django_base_login.git");
  git(lib, "remote", "add", "origin", "https://github.com/stprnvsh/od-lib.git");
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

describe("parseGitHubOrg", () => {
  it("reads the org from ssh, https and ssh:// remotes", () => {
    expect(parseGitHubOrg("git@github.com:Transcality/infra_module.git")).toBe("Transcality");
    expect(parseGitHubOrg("https://github.com/Transcality/odme")).toBe("Transcality");
    expect(parseGitHubOrg("ssh://git@github.com/Transcality/sumo-transcality.git")).toBe("Transcality");
    expect(parseGitHubOrg("git@github.com-work:Transcality/x.git")).toBe("Transcality");
    expect(parseGitHubOrg("https://gitlab.com/Transcality/x.git")).toBeNull();
    expect(parseGitHubOrg("")).toBeNull();
  });
});

describe("workspacesForPath", () => {
  const cfg = ConfigSchema.parse({
    workspaces: [
      { name: "transcality" }, // matched by origin org name
      { name: "personal", githubOrgs: ["stprnvsh"] },
      { name: "explicit", repos: [] as string[] },
    ],
  });
  const names = (p: string): string[] => workspacesForPath(cfg, p).map((w) => w.name);

  it("matches by GitHub org for subdirs and worktrees of unlisted repos", () => {
    expect(names(path.join(main, "transcality"))).toEqual(["transcality"]);
    expect(names(path.join(main, ".claude", "worktrees", "agent-1"))).toEqual(["transcality"]);
    expect(names(path.join(tmp, "od-lib"))).toEqual(["personal"]);
    expect(names(path.join(tmp, "not-a-repo"))).toEqual([]);
  });

  it("matches explicit repos by prefix, also via the main repo", () => {
    cfg.workspaces[2].repos = [main];
    expect(names(path.join(tmp, "wt2", "be-other"))).toEqual(["transcality", "explicit"]);
    cfg.workspaces[2].repos = [path.join(tmp, "not-a-repo")];
    expect(names(path.join(tmp, "not-a-repo", "sub"))).toEqual(["explicit"]);
    expect(names(path.join(tmp, "not-a-repo-2"))).toEqual([]);
  });

  it("attributePath gives the main repo and the workspace names", () => {
    expect(attributePath(cfg, path.join(main, ".claude", "worktrees", "agent-1"))).toEqual({
      repo: main,
      workspace: "transcality",
    });
    expect(attributePath(cfg, path.join(tmp, "not-a-repo", "sub"))).toEqual({
      repo: path.join(tmp, "not-a-repo", "sub"),
      workspace: "explicit",
    });
  });
});

describe("discoverRepos", () => {
  it("finds repos under the roots, to the depth limit", () => {
    const root = path.join(tmp, "code");
    for (const d of ["a", "b/c", "b/d/e", ".hidden/x", "node_modules/y"]) {
      mkdirSync(path.join(root, d, ".git"), { recursive: true });
    }
    mkdirSync(path.join(root, "wt-1"), { recursive: true });
    writeFileSync(path.join(root, "wt-1", ".git"), "gitdir: /elsewhere\n");
    expect(discoverRepos([root])).toEqual([path.join(root, "a"), path.join(root, "b", "c")]);
    expect(discoverRepos([root], 3)).toContain(path.join(root, "b", "d", "e"));
    expect(discoverRepos([path.join(tmp, "missing")])).toEqual([]);
  });
});
