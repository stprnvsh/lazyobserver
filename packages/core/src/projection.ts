/**
 * MEMORY.md projection — keeps native Claude Code memory recall working
 * while LanceDB is the canonical memory store.
 *
 * We only ever touch OUR marked block inside a repo's MEMORY.md; everything
 * the user (or the existing auto-memory system) wrote stays byte-identical.
 */
const START = "<!-- lazyobserver:start -->";
const END = "<!-- lazyobserver:end -->";

export interface ProjectedMemory {
  kind: string;
  title: string;
  body: string;
  updated_at?: number;
}

/** Claude Code munges a cwd into a project-dir slug (verified on disk). */
export function repoToSlug(repoPath: string): string {
  return repoPath.replace(/[^a-zA-Z0-9-]/g, "-");
}

export function renderMemoryBlock(memories: ProjectedMemory[]): string {
  const lines: string[] = [
    START,
    "## lazyobserver memory (generated — do not edit)",
    "",
    "Canonical memory lives in lazyobserver. For deep recall use the MCP tools:",
    "`memory_search` (codebase knowledge), `work_recall` (past days/conversations),",
    "`journal_note` / `memory_save` (write).",
    "",
    // No per-memory digest: 30 inlined memories pushed MEMORY.md past the
    // harness's read limit (removed by hand on 2026-08-10).
    `${memories.length} active ${memories.length === 1 ? "memory" : "memories"} for this repo, searchable with \`memory_search\`.`,
  ];
  lines.push(END);
  return lines.join("\n");
}

/**
 * Replace our marked block in `existing` (or append it). Content outside the
 * markers is preserved byte-for-byte. Idempotent.
 */
export function upsertMemoryBlock(existing: string, block: string): string {
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);
  if (start >= 0 && end > start) {
    return (
      existing.slice(0, start) + block + existing.slice(end + END.length)
    );
  }
  const sep = existing.length === 0 || existing.endsWith("\n\n")
    ? ""
    : existing.endsWith("\n")
      ? "\n"
      : "\n\n";
  return existing + sep + block + "\n";
}
