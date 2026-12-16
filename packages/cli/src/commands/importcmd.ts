/**
 * `lzo import claude-memory` — one-time migration of the existing Claude
 * auto-memory markdown files into lazyobserver's codebase memory.
 *
 * Scans every profile's `<configDir>/projects/<slug>/memory/*.md`, maps the
 * frontmatter (type -> kind), resolves the repo by matching the project slug
 * against registered workspace repos and repos discovered under
 * settings.repoRoots, and queues spool writes (idempotent —
 * ids derive from file paths, so re-imports update rather than duplicate).
 * Imported memories whose source file is gone are marked superseded, so
 * re-running keeps the store in step with the memory dirs.
 */
import { createHash } from "node:crypto";
import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import {
  discoverRepos,
  loadConfig,
  repoToSlug,
  Store,
  TABLES,
} from "@lazyobserver/core";
import { queueMemWrite } from "@lazyobserver/daemon/memwrite";

import { mapKind, parseMemoryFile } from "../lib/frontmatter.js";
import { info, ok, warn } from "../ui.js";

export async function importClaudeMemory(store?: Store): Promise<void> {
  const cfg = await loadConfig();
  // slug -> repo path, for every registered repo across workspaces
  const slugToRepo = new Map<string, string>();
  for (const repo of discoverRepos(cfg.settings.repoRoots)) {
    slugToRepo.set(repoToSlug(repo), repo);
  }
  for (const ws of cfg.workspaces) {
    for (const repo of ws.repos) slugToRepo.set(repoToSlug(repo), repo);
  }

  // imported rows by id: an unchanged file is not queued again (the daily
  // job re-runs the import; re-queuing every file re-embedded all of them)
  const st = store ?? (await Store.open());
  const known = new Map<string, number>();
  try {
    for (const r of (await (await st.table(TABLES.codebaseMemory))
      .query()
      .where("source_session LIKE 'import:%' AND status = 'active'")
      .select(["id", "updated_at"])
      .toArray()) as { id: string; updated_at: number }[]) {
      known.set(String(r.id), Number(r.updated_at));
    }
  } catch {
    /* no store yet */
  }

  let queued = 0;
  let skipped = 0;
  let unchanged = 0;
  for (const profile of cfg.profiles) {
    const projectsDir = path.join(profile.claudeConfigDir, "projects");
    let projectSlugs: string[];
    try {
      projectSlugs = await readdir(projectsDir);
    } catch {
      continue;
    }
    for (const slug of projectSlugs) {
      const memDir = path.join(projectsDir, slug, "memory");
      try {
        if (!(await stat(memDir)).isDirectory()) continue;
      } catch {
        continue;
      }
      const repo = slugToRepo.get(slug) ?? "";
      for (const file of await readdir(memDir)) {
        if (!file.endsWith(".md") || file === "MEMORY.md") continue;
        const full = path.join(memDir, file);
        try {
          const parsed = parseMemoryFile(await readFile(full, "utf8"));
          if (!parsed.body) {
            skipped++;
            continue;
          }
          const mtime = (await stat(full)).mtimeMs;
          const id = `import-${createHash("sha1").update(full).digest("hex").slice(0, 16)}`;
          if ((known.get(id) ?? -1) >= mtime) {
            unchanged++;
            continue;
          }
          await queueMemWrite({
            table: "codebase_memory",
            row: {
              id,
              repo,
              scope: repo ? "repo" : "global",
              kind: mapKind(parsed.type),
              title: parsed.description || parsed.name || file.replace(/\.md$/, ""),
              body: parsed.body,
              status: "active",
              supersedes: "",
              created_at: mtime,
              updated_at: mtime,
              source_session: `import:${full}`,
            },
          });
          queued++;
        } catch (err) {
          warn(`skipping ${full}: ${(err as Error).message}`);
          skipped++;
        }
      }
    }
  }

  const superseded = await supersedeVanished(st);

  ok(`queued ${queued} memories for import${skipped ? ` (${skipped} skipped)` : ""}${unchanged ? `, ${unchanged} unchanged` : ""}`);
  if (superseded) ok(`${superseded} imported memories superseded (source file gone)`);
  info("the daemon embeds and commits them within a couple of seconds");
  info("re-running is safe — ids derive from file paths (update, not duplicate)");
}

/** Queue status=superseded for active imported rows whose file is gone. */
async function supersedeVanished(store: Store): Promise<number> {
  let rows: Record<string, unknown>[];
  try {
    rows = (await (await store.table(TABLES.codebaseMemory))
      .query()
      .where("status = 'active' AND source_session LIKE 'import:%'")
      .toArray()) as Record<string, unknown>[];
  } catch {
    return 0; // no store yet: nothing was imported before
  }
  let n = 0;
  for (const row of rows) {
    const file = String(row.source_session).slice("import:".length);
    if (await access(file).then(() => true, () => false)) continue;
    const { vector: _vector, ...rest } = row;
    await queueMemWrite({
      table: "codebase_memory",
      row: { ...rest, status: "superseded", updated_at: Date.now() },
    });
    n++;
  }
  return n;
}
