/**
 * Ticket attribution: which ClickUp ticket (CU id) a piece of work belongs
 * to, which repo it is in (by its git remote, portable across laptops) and
 * which workflow step it is at.
 *
 * The Code Development Workflow names branches `<type>/CU-<id>-<slug>`
 * (§4 step 6); ClickUp's GitHub integration names them `CU-<id>_<Name>`.
 * A worktree folder or a prompt can carry the id too. Ids are normalised
 * to `CU-<lowercase id>`. An id must contain a digit, so `CU-review` in a
 * slug is not one.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

const CU = /(?<![0-9a-z])cu-((?=[0-9a-z]*\d)[0-9a-z]{5,})(?![0-9a-z])/gi;
const CLICKUP_URL = /app\.clickup\.com\/t\/((?=[0-9a-z]*\d)[0-9a-z]{6,})(?![0-9a-z/-])/gi;

/** The ten steps of the workflow (§4), in order. */
export const WORKFLOW_STEPS = [
  "file",
  "triage",
  "plan",
  "approve",
  "schedule",
  "build",
  "review",
  "merge",
  "docs",
  "complete",
] as const;
export type WorkflowStep = (typeof WORKFLOW_STEPS)[number];

const STEP_ALIASES: Record<string, WorkflowStep> = {
  intake: "file",
  planning: "plan",
  "plan-review": "approve",
  ready: "schedule",
  "in-development": "build",
  development: "build",
  "in-review": "review",
  "docs-update": "docs",
  "update-docs": "docs",
  done: "complete",
};

/** A step name, alias or 1-based number; null when it is none of them. */
export function normalizeStep(s: string): WorkflowStep | null {
  const v = s.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if ((WORKFLOW_STEPS as readonly string[]).includes(v)) return v as WorkflowStep;
  if (STEP_ALIASES[v]) return STEP_ALIASES[v];
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? WORKFLOW_STEPS[n - 1] : null;
}

const norm = (id: string): string => `CU-${id.toLowerCase()}`;

/** The CU id in a branch name, or "". */
export function ticketFromBranch(branch: string | undefined | null): string {
  if (!branch) return "";
  const m = new RegExp(CU.source, "i").exec(branch);
  return m ? norm(m[1]) : "";
}

/** The CU id in a path (a worktree folder named after the ticket), or "". */
export function ticketFromPath(p: string | undefined | null): string {
  if (!p) return "";
  for (const part of p.split(path.sep).reverse()) {
    const t = ticketFromBranch(part);
    if (t) return t;
  }
  return "";
}

/** Every CU id and ClickUp task link in a text, deduplicated, in order. */
export function ticketsInText(text: string | undefined | null): string[] {
  if (!text) return [];
  const found: { at: number; id: string }[] = [];
  for (const m of text.matchAll(CU)) found.push({ at: m.index ?? 0, id: norm(m[1]) });
  for (const m of text.matchAll(CLICKUP_URL)) found.push({ at: m.index ?? 0, id: norm(m[1]) });
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.id))];
}

/** `owner/name` for GitHub remotes (any ssh host alias), `host/path` otherwise. */
export function parseRepoId(url: string): string | null {
  const u = url.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = /^(?:ssh:\/\/)?[\w.-]+@([\w.-]+)[:/](.+)$/.exec(u) ?? /^https?:\/\/(?:[^@/]+@)?([\w.-]+)\/(.+)$/.exec(u);
  if (!m) return null;
  const [, host, rest] = m;
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  if (/^github/i.test(host)) return parts.slice(-2).join("/");

  return `${host}/${parts.join("/")}`;
}

const repoIdCache = new Map<string, string>();

/** Repo id of a main repo root: from its origin remote, else the folder name. */
export function repoIdOf(repoRoot: string): string {
  if (!repoRoot) return "";
  const cached = repoIdCache.get(repoRoot);
  if (cached !== undefined) return cached;
  let id = "";
  try {
    id =
      parseRepoId(
        execFileSync("git", ["-C", repoRoot, "config", "--get", "remote.origin.url"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
        }),
      ) ?? "";
  } catch {
    /* no git, or no origin */
  }
  if (!id) id = path.basename(repoRoot);
  repoIdCache.set(repoRoot, id);
  return id;
}

const branchCache = new Map<string, { branch: string; at: number }>();

/**
 * The branch checked out at `cwd` ("" outside git or detached), cached for
 * `ttlMs` so a burst of hook events costs one git call.
 */
export function currentBranch(cwd: string, ttlMs = 5_000, now: number = Date.now()): string {
  const hit = branchCache.get(cwd);
  if (hit && now - hit.at < ttlMs) return hit.branch;
  let branch = "";
  try {
    // symbolic-ref also works on a branch with no commits yet; detached HEAD fails
    branch = execFileSync("git", ["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    /* not a repo */
  }
  branchCache.set(cwd, { branch, at: now });
  if (branchCache.size > 500) branchCache.delete(branchCache.keys().next().value!);
  return branch;
}
