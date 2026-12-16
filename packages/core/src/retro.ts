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
  /** distinct scrubbed values also removed where they appeared bare */
  knownValues: number;
  /** those values (memory only: for retroRedactFiles, never written) */
  values: Set<string>;
}

/** what splits text into tokens: a scrubbed value is one token of its text */
const SPLIT = /[\s"'=:,;&<>(){}[\]\\|`]+/;

/**
 * Tokens of `before` that redaction removed and that look like secrets
 * (12+ chars with a digit and a letter, or mixed case), not names such as
 * prod/plan-files that a broad pattern caught.
 */
function removedValues(before: string, after: string): string[] {
  return before
    .split(SPLIT)
    .filter(
      (t) =>
        t.length >= 12 &&
        ((/\d/.test(t) && /[A-Za-z]/.test(t)) || (/[a-z]/.test(t) && /[A-Z]/.test(t))) &&
        !t.includes("REDACTED") &&
        !after.includes(t),
    );
}

const matchers = new WeakMap<Set<string>, RegExp>();

/**
 * Replace every occurrence of a known value, also inside a longer token (a
 * URL path, a trailing period), then re-apply the patterns to what is left.
 * One alternation regex, longest value first, per value set.
 */
function scrubKnown(text: string, values: Set<string>): string {
  if (values.size === 0) return text;
  let re = matchers.get(values);
  if (!re) {
    const alts = [...values].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    re = new RegExp(alts.join("|"), "g");
    matchers.set(values, re);
  }
  const out = text.replace(re, "[REDACTED]");
  return out === text ? text : redactSecrets(out).text;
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
  const result: RetroResult = { tables: {}, totalChanged: 0, totalHits: 0, knownValues: 0, values: new Set() };
  const textCols = new Map<string, string[]>();
  const changes = new Map<string, Map<string, Record<string, string>>>();

  // read every row first (writing while paging would shift the offsets):
  // pass 1 applies the patterns and collects the values they removed,
  // pass 2 removes those values where they appear without their label
  const scan = async (name: string, visit: (row: Record<string, unknown>, cols: string[]) => void): Promise<void> => {
    const tbl = await store.table(name as TableName);
    const cols = textCols.get(name)!;
    for (let offset = 0; ; offset += PAGE) {
      const rows = (await tbl.query().select(["id", ...cols]).limit(PAGE).offset(offset).toArray()) as Record<string, unknown>[];
      for (const row of rows) visit(row, cols);
      if (rows.length < PAGE) break;
    }
  };
  for (const name of await store.tableNames()) {
    const tbl = await store.table(name as TableName);
    const cols = (await tbl.schema()).fields
      .filter((f) => String(f.type) === "Utf8" && f.name !== "id")
      .map((f) => f.name);
    textCols.set(name, cols);
    const res: RetroTableResult = { scanned: 0, changed: 0, hits: 0 };
    result.tables[name] = res;
    changes.set(name, new Map());
    if (cols.length === 0) continue;
    await scan(name, (row, cs) => {
      res.scanned++;
      const patch: Record<string, string> = {};
      for (const col of cs) {
        const v = row[col];
        if (typeof v !== "string" || v === "") continue;
        const r = redactSecrets(v);
        if (r.hits > 0 && r.text !== v) {
          patch[col] = r.text;
          res.hits += r.hits;
          for (const t of removedValues(v, r.text)) result.values.add(t);
        }
      }
      if (Object.keys(patch).length > 0) changes.get(name)!.set(String(row.id), patch);
    });
  }
  result.knownValues = result.values.size;
  for (const [name, cols] of textCols) {
    if (cols.length === 0 || result.values.size === 0) continue;
    const tableChanges = changes.get(name)!;
    await scan(name, (row) => {
      const id = String(row.id);
      const patch = tableChanges.get(id) ?? {};
      let touched = false;
      for (const col of cols) {
        const v = patch[col] ?? row[col];
        if (typeof v !== "string" || v === "") continue;
        const scrubbed = scrubKnown(v, result.values);
        if (scrubbed !== v) {
          patch[col] = scrubbed;
          touched = true;
        }
      }
      if (touched) {
        if (!tableChanges.has(id)) result.tables[name].hits++;
        tableChanges.set(id, patch);
      }
    });
  }
  for (const [name, tableChanges] of changes) {
    const res = result.tables[name];
    res.changed = tableChanges.size;
    result.totalChanged += res.changed;
    result.totalHits += res.hits;
    opts.log?.(`${name}: ${res.scanned} rows scanned, ${res.changed} to scrub (${res.hits} secrets)`);
  }
  opts.log?.(`${result.knownValues} distinct scrubbed values also removed where they appear without a label`);
  if (opts.dryRun) return result;

  for (const [name, tableChanges] of changes) {
    if (tableChanges.size === 0) continue;
    const tbl = await store.table(name as TableName);
    const ids = [...tableChanges.keys()];
    for (let i = 0; i < ids.length; i += WRITE_BATCH) {
      const chunk = ids.slice(i, i + WRITE_BATCH);
      const full = (await tbl
        .query()
        .where(`id IN (${chunk.map(quote).join(",")})`)
        .toArray()) as Record<string, unknown>[];
      const rows = full.map((r) => ({ ...plain(r), ...tableChanges.get(String(r.id)) }));
      await tbl.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(rows);
    }
    // an inverted index still holds the terms of the replaced rows
    for (const col of FTS_COLUMNS[name as TableName] ?? []) {
      await tbl.createIndex(col, { config: (await import("@lancedb/lancedb")).Index.fts(), replace: true });
    }
  }
  // drop every older version: they reference the unredacted fragments
  for (const name of await store.tableNames()) {
    await (await store.table(name as TableName)).optimize({ cleanupOlderThan: new Date(Date.now() + 60_000) }); // only the current version stays
  }
  return result;
}

const TEXT_FILE = /\.(md|html|json|jsonl|txt|log)(\.\d+)?$/;

/**
 * Re-scrub the text files under `dirs` in place (atomically), also removing
 * `values` (from retroRedact) where they appear bare; returns counts.
 */
export function retroRedactFiles(dirs: string[], values: Set<string> = new Set()): { scanned: number; changed: number } {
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
      const out = scrubKnown(redactSecrets(text).text, values);
      if (out === text) continue;
      const tmp = `${file}.redact-tmp`;
      writeFileSync(tmp, out, "utf8");
      renameSync(tmp, file);
      changed++;
    }
  }
  return { scanned, changed };
}
