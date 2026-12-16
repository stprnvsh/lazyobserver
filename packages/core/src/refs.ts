/**
 * Commit and pull-request references found in a Bash command and its
 * output, stored in the events `refs` column as `commit:<sha>,pr:<url>`.
 */
export interface Refs {
  commits: string[];
  prs: string[];
}

const COMMIT_LINE = /^\[[^\]\s]+ (?:\(root-commit\) )?([0-9a-f]{7,40})\] /gm;
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

export function extractRefs(command: string, output: string): Refs {
  const commits = /\bgit\b[^|;&]*\bcommit\b/.test(command)
    ? [...new Set([...output.matchAll(COMMIT_LINE)].map((m) => m[1]))]
    : [];
  const prs = [...new Set([...`${command}\n${output}`.matchAll(PR_URL)].map((m) => m[0]))];
  return { commits, prs };
}

export function formatRefs(r: Refs): string {
  return [...r.commits.map((c) => `commit:${c}`), ...r.prs.map((p) => `pr:${p}`)].join(",");
}

export function parseRefs(s: string | null | undefined): Refs {
  const out: Refs = { commits: [], prs: [] };
  for (const part of String(s ?? "").split(",")) {
    if (part.startsWith("commit:")) out.commits.push(part.slice(7));
    else if (part.startsWith("pr:")) out.prs.push(part.slice(3));
  }
  return out;
}
