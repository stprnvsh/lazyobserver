/**
 * Retroactive redaction (`lzo redact --retro`): re-scrub what is already
 * stored with the current patterns.
 *
 * Rows: every text column of every table except `id` is passed through
 * redactSecrets; changed rows are written back whole (vectors kept), the
 * full-text indexes of changed tables are rebuilt (an inverted index keeps
 * the terms of rows that were replaced), and every older table version is
 * pruned, so no unredacted copy stays on disk.
 *
 * Writes LanceDB directly: run it only while the daemon is stopped.
 */
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { redactSecrets } from "./redact.js";
import type { Store } from "./store/index.js";
import { FTS_COLUMNS, type TableName } from "./store/schemas.js";

export interface RetroTableResult {
  scanned: number;
  changed: number;
  hits: number;
}

export interface RetroResult {
  tables: Record<string, RetroTableResult>;
  totalChanged: number;
  totalHits: number;
}

const PAGE = 5_000;
const WRITE_BATCH = 500;

const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** Plain JS values for a row read back from LanceDB (vectors as arrays). */
function plain(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] =
      v && typeof v === "object" && typeof (v as { length?: unknown }).length === "number" && !(typeof v === "string")
        ? Array.from(v as ArrayLike<number>)
        : v;
  }
  return out;
}

export async function retroRedact(
  store: Store,
  opts: { dryRun?: boolean; log?: (line: string) => void } = {},
): Promise<RetroResult> {
  const result: RetroResult = { tables: {}, totalChanged: 0, totalHits: 0 };
  for (const name of await store.tableNames()) {
    const tbl = await store.table(name as TableName);
    const schema = await tbl.schema();
    const textCols = schema.fields
      .filter((f) => String(f.type) === "Utf8" && f.name !== "id")
      .map((f) => f.name);
    const res: RetroTableResult = { scanned: 0, changed: 0, hits: 0 };
    result.tables[name] = res;
    if (textCols.length === 0) continue;

    // read everything first: writing while paging would shift the offsets
    const changes = new Map<string, Record<string, string>>();
    for (let offset = 0; ; offset += PAGE) {
      const rows = (await tbl
        .query()
        .select(["id", ...textCols])
        .limit(PAGE)
        .offset(offset)
        .toArray()) as Record<string, unknown>[];
      for (const row of rows) {
        res.scanned++;
        const patch: Record<string, string> = {};
        for (const col of textCols) {
          const v = row[col];
          if (typeof v !== "string" || v === "") continue;
          const r = redactSecrets(v);
          if (r.hits > 0 && r.text !== v) {
            patch[col] = r.text;
            res.hits += r.hits;
          }
        }
        if (Object.keys(patch).length > 0) changes.set(String(row.id), patch);
      }
      if (rows.length < PAGE) break;
    }
    res.changed = changes.size;
    result.totalChanged += res.changed;
    result.totalHits += res.hits;
    opts.log?.(`${name}: ${res.scanned} rows scanned, ${res.changed} to scrub (${res.hits} secrets)`);
    if (opts.dryRun || changes.size === 0) continue;

    const ids = [...changes.keys()];
    for (let i = 0; i < ids.length; i += WRITE_BATCH) {
      const chunk = ids.slice(i, i + WRITE_BATCH);
      const full = (await tbl
        .query()
        .where(`id IN (${chunk.map(quote).join(",")})`)
        .toArray()) as Record<string, unknown>[];
      const rows = full.map((r) => ({ ...plain(r), ...changes.get(String(r.id)) }));
      await tbl.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
    }
    // an inverted index still holds the terms of the replaced rows
    for (const col of FTS_COLUMNS[name as TableName] ?? []) {
      await tbl.createIndex(col, { config: (await import("@lancedb/lancedb")).Index.fts(), replace: true });
    }
  }
  if (!opts.dryRun) {
    // drop every older version: they reference the unredacted fragments
    for (const name of await store.tableNames()) {
      await (await store.table(name as TableName)).optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) }) // only the current version stays;
    }
  }
  return result;
}

const TEXT_FILE = /\.(md|html|json|jsonl|txt|log)(\.\d+)?$/;

/** Re-scrub the text files under `dirs` in place (atomically); returns counts. */
export function retroRedactFiles(dirs: string[]): { scanned: number; changed: number } {
  let scanned = 0;
  let changed = 0;
  for (const dir of dirs) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true, recursive: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || !TEXT_FILE.test(e.name)) continue;
      const file = path.join(e.parentPath, e.name);
      scanned++;
      const text = readFileSync(file, "utf8");
      const r = redactSecrets(text);
      if (r.hits === 0 || r.text === text) continue;
      const tmp = `${file}.redact-tmp`;
      writeFileSync(tmp, r.text, "utf8");
      renameSync(tmp, file);
      changed++;
    }
  }
  return { scanned, changed };
}
