/**
 * A real git repo with a linked worktree and a subdirectory, for the
 * attribution tests: core's resolveMainRepo asks git which repo a path
 * belongs to, so the fixture has to be a real repo.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

export interface GitFixture {
  /** the main checkout */
  main: string;
  /** a linked worktree of `main`, outside it (like ~/wt/<name>) */
  worktree: string;
  /** a subdirectory of `main` */
  subdir: string;
}

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    stdio: "ignore",
  });
};

/** Build the fixture under `dir`; pass a realpath, since git reports real paths. */
export function makeGitFixture(dir: string): GitFixture {
  const main = path.join(dir, "repo");
  const subdir = path.join(main, "src");
  mkdirSync(subdir, { recursive: true });
  git(dir, "init", "-q", main);
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = path.join(dir, "wt", "feature");
  git(main, "worktree", "add", "-q", worktree);
  return { main, worktree, subdir };
}
