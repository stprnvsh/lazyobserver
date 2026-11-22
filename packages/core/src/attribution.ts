/**
 * Repo attribution: which repo (and so which workspaces) a session's cwd
 * belongs to. Exact path matching missed worktrees (`~/wt/*`,
 * `<repo>/.claude/worktrees/*`) and subdirectories, so most sessions had no
 * workspace. Git calls are cached per path: the daemon sees few distinct cwds.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

import { normalizeRepoPath } from "./config.js";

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
