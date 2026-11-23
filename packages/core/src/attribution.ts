/**
 * Repo attribution: which repo (and so which workspaces) a session's cwd
 * belongs to. Exact path matching missed worktrees (`~/wt/*`,
 * `<repo>/.claude/worktrees/*`) and subdirectories, so most sessions had no
 * workspace. Git calls are cached per path: the daemon sees few distinct cwds.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import path from "node:path";

import { normalizeRepoPath, type Config, type Workspace } from "./config.js";

const CLAUDE_WORKTREES = `${path.sep}.claude${path.sep}worktrees${path.sep}`;

const mainRepoCache = new Map<string, string | null>();

/**
 * The main repo root for a path: a worktree resolves to the repo it was cut
 * from (`git rev-parse --git-common-dir`), a subdirectory to its root, a
 * submodule (common dir under `.git/modules`) to its own root. Null outside
 * git. A vanished `<repo>/.claude/worktrees/<name>` resolves to `<repo>`.
 */
export function resolveMainRepo(p: string): string | null {
  const key = normalizeRepoPath(p);
  const cached = mainRepoCache.get(key);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  try {
    const [common, top] = execFileSync(
      "git",
      ["-C", key, "rev-parse", "--git-common-dir", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim().split("\n");
    const dir = path.resolve(key, common);
    root = path.basename(dir) === ".git" ? path.dirname(dir) : top;
  } catch {
    const ix = key.indexOf(CLAUDE_WORKTREES);
    if (ix > 0) root = resolveMainRepo(key.slice(0, ix));
  }
  mainRepoCache.set(key, root);
  return root;
}

/** GitHub org (or user) from a remote URL: ssh, https, ssh://, host alias. */
export function parseGitHubOrg(url: string): string | null {
  const m = url.trim().match(/github\.com[\w.-]*[:/]+([^/\s:]+)\/[^/\s]+$/i);
  return m ? m[1] : null;
}

const orgCache = new Map<string, string | null>();

/** GitHub org of a repo's `origin` remote; cached per repo. */
export function githubOrgOf(repoRoot: string): string | null {
  const cached = orgCache.get(repoRoot);
  if (cached !== undefined) return cached;
  let org: string | null = null;
  try {
    org = parseGitHubOrg(
      execFileSync("git", ["-C", repoRoot, "config", "--get", "remote.origin.url"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }),
    );
  } catch {
    /* no origin */
  }
  orgCache.set(repoRoot, org);
  return org;
}

const within = (p: string, repo: string): boolean =>
  p === repo || p.startsWith(repo + "/");

/**
 * Workspaces a path belongs to: a listed repo contains the path or its main
 * repo, or the main repo's origin is on a GitHub org that equals the
 * workspace name or one of its githubOrgs (case-insensitive).
 */
export function workspacesForPath(cfg: Config, p: string): Workspace[] {
  const target = normalizeRepoPath(p);
  const main = resolveMainRepo(target);
  const org = main ? githubOrgOf(main)?.toLowerCase() : undefined;
  return cfg.workspaces.filter(
    (w) =>
      w.repos.some((r) => within(target, r) || (main !== null && within(main, r))) ||
      (!!org && [w.name, ...w.githubOrgs].some((n) => n.toLowerCase() === org)),
  );
}

/** What ingest stores for a cwd: the main repo and comma-joined workspaces. */
export function attributePath(
  cfg: Config,
  cwd: string,
): { repo: string; workspace: string } {
  return {
    repo: resolveMainRepo(cwd) ?? normalizeRepoPath(cwd),
    workspace: workspacesForPath(cfg, cwd)
      .map((w) => w.name)
      .join(","),
  };
}


/**
 * Git repos under `roots`, down to `maxDepth` levels: directories holding a
 * `.git` directory. Worktrees and submodules (a `.git` file) are skipped,
 * since they resolve to their main repo; hidden dirs and node_modules are
 * not entered.
 */
export function discoverRepos(roots: string[], maxDepth = 2): string[] {
  const found = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git" && e.isDirectory())) {
      found.add(dir);
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
        walk(path.join(dir, e.name), depth + 1);
      }
    }
  };
  for (const root of roots) walk(normalizeRepoPath(root), 0);
  return [...found].sort();
}
