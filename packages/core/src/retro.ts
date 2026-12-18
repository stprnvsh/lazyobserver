/**
 * Retroactive redaction (`lzo redact --retro`): re-scrub what is already
 * stored with the current patterns, so no unredacted copy stays on disk.
 *
 *  1. duplicate ids are collapsed (a rewrite would multiply them);
 *  2. pass 1 runs the patterns over every text column (JSON documents field
 *     by field, so they stay valid) and collects the values they removed;
 *     with `valuesFrom` (the pre-cutover clone) the clone's values are
 *     collected too, so a run killed midway is completed by running again;
 *  3. pass 2 removes those values where they appear without their label,
 *     only in content columns, never in path fields, only token-shaped
 *     values with a digit, on word boundaries;
 *  4. changed rows are written back whole (vectors kept), the full-text
 *     indexes of changed tables rebuilt, and every older version pruned.
 *
 * Writes LanceDB directly: run it only while the daemon is stopped.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PATH_KEYS, redactSecrets, redactText } from "./redact.js";
import type { Store } from "./store/index.js";
import { FTS_COLUMNS, TABLES, type TableName } from "./store/schemas.js";

export interface RetroTableResult {
  scanned: number;
  changed: number;
  hits: number;
}

export interface RetroResult {
  tables: Record<string, RetroTableResult>;
  totalChanged: number;
  totalHits: number;
  /** duplicate rows removed per table before anything else */
  collapsed: Record<string, number>;
  /** distinct scrubbed values also removed where they appeared bare */
  knownValues: number;
  /** those values (memory only: for retroRedactFiles and verification, never written) */
  values: Set<string>;
}

export interface RetroOptions {
  dryRun?: boolean;
  log?: (line: string) => void;
  /** collect scrubbed values from this store too (the pre-cutover clone) */
  valuesFrom?: Store;
  /** rows per write (tests) */
  writeBatch?: number;
  /** called after each written batch (tests simulate a kill here) */
  onBatch?: (table: string, rows: number) => void;
}

type Row = Record<string, unknown>;

const PAGE = 5_000;
/** columns whose text is content (bare values are removed there only) */
const CONTENT_COLS = new Set(["content", "payload", "title", "body", "summary", "context", "choice", "rationale", "options", "description", "text"]);
const TOKEN = /[A-Za-z0-9._~+/-]{12,}/g; // "=" splits NAME=VALUE (base64 padding is dropped)

const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/** Plain JS values for a row read back from LanceDB (vectors as arrays). */
function plain(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] =
      v && typeof v === "object" && typeof (v as { length?: unknown }).length === "number" && !(typeof v === "string")
        ? Array.from(v as ArrayLike<number>)
        : v;
  }
  return out;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A value worth removing everywhere: token-shaped, 12+ chars, a digit and a
 * letter, and not an id: never a UUID or a hex string (session ids, hashes).
 */
function propagatable(t: string): boolean {
  return t.length >= 12 && /\d/.test(t) && /[A-Za-z]/.test(t) && !t.includes("REDACTED") && !UUID.test(t) && !/^[0-9a-f]+$/i.test(t);
}

/**
 * Strings that name something: ids, repos, branches, paths, JSON keys. A
 * value a pattern removed somewhere is not propagated when it occurs inside
 * one of these (a session UUID caught once by an assignment pattern was then
 * removed from 74k messages; path fragments such as "wt/lzo-1216-data" were
 * removed from commands that cd'ed there).
 */
function collectIdentifiers(col: string, v: string, acc: Set<string>): void {
  if (!CONTENT_COLS.has(col)) {
    acc.add(v);
    return;
  }
  const t0 = v.trimStart();
  if (!(t0.startsWith("{") || t0.startsWith("["))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return;
  }
  const walk = (x: unknown, k = ""): void => {
    if (typeof x === "string") {
      if (PATH_KEYS.has(k)) acc.add(x);
    } else if (Array.isArray(x)) x.forEach((y) => walk(y, k));
    else if (x && typeof x === "object") {
      for (const [kk, y] of Object.entries(x)) {
        acc.add(kk);
        walk(y, kk);
      }
    }
  };
  walk(parsed);
}

/** Drop the values that occur inside any identifier string. */
function withoutIdentifiers(values: Set<string>, identifiers: Set<string>): void {
  if (values.size === 0) return;
  const all = [...identifiers].join("\n");
  for (const v of [...values]) if (all.includes(v)) values.delete(v);
}

/** Tokens of `before` that redaction removed (fewer of them in `after`; a path may keep one). */
function removedValues(before: string, after: string): string[] {
  const count = (s: string, t: string): number => s.split(t).length - 1;
  return [...new Set(before.match(TOKEN) ?? [])].filter((t) => propagatable(t) && count(after, t) < count(before, t));
}

const matchers = new WeakMap<Set<string>, { size: number; re: RegExp }>();
function matcher(values: Set<string>): RegExp {
  const cached = matchers.get(values);
  if (cached && cached.size === values.size) return cached.re;
  const alts = [...values].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(?<![A-Za-z0-9_])(?:${alts.join("|")})(?![A-Za-z0-9_])`, "g");
  matchers.set(values, { size: values.size, re });
  return re;
}

/** Remove known values from plain text, on word boundaries; re-apply the patterns if changed. */
function scrubKnownText(text: string, values: Set<string>): string {
  if (values.size === 0) return text;
  const out = text.replace(matcher(values), "[REDACTED]");
  return out === text ? text : redactSecrets(out).text;
}

function scrubKnownJson(v: unknown, values: Set<string>, key = ""): unknown {
  if (typeof v === "string") return PATH_KEYS.has(key) ? v : scrubKnownText(v, values);
  if (Array.isArray(v)) return v.map((x) => scrubKnownJson(x, values, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubKnownJson(x, values, k)]));
  return v;
}

/** Known values out of a stored text: a JSON document field by field (paths kept). */
function scrubKnown(text: string, values: Set<string>): string {
  if (values.size === 0) return text;
  const t = text.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const out = JSON.stringify(scrubKnownJson(parsed, values));
      return out === JSON.stringify(parsed) ? text : out;
    } catch {
      /* not JSON: plain text */
    }
  }
  return scrubKnownText(text, values);
}

async function textColumns(store: Store, name: string): Promise<string[]> {
  return (await (await store.table(name as TableName)).schema()).fields
    .filter((f) => String(f.type) === "Utf8" && f.name !== "id")
    .map((f) => f.name);
}

async function scanTable(store: Store, name: string, cols: string[], visit: (row: Row) => void): Promise<void> {
  if (cols.length === 0) return;
  const tbl = await store.table(name as TableName);
  for (let offset = 0; ; offset += PAGE) {
    const rows = (await tbl.query().select([...new Set(["id", ...cols])]).limit(PAGE).offset(offset).toArray()) as Row[];
    for (const row of rows) visit(row);
    if (rows.length < PAGE) break;
  }
}

/**
 * Collapse rows sharing an id to one (a session keeps its newest row).
 * Rewrites by mergeInsert multiplied such duplicates. Returns rows removed.
 */
export async function collapseDuplicates(store: Store, opts: { dryRun?: boolean } = {}): Promise<Record<string, number>> {
  const removed: Record<string, number> = {};
  for (const name of await store.tableNames()) {
    const tbl = await store.table(name as TableName);
    const seen = new Map<string, number>();
    for (let offset = 0; ; offset += PAGE) {
      const rows = (await tbl.query().select(["id"]).limit(PAGE).offset(offset).toArray()) as Row[];
      for (const r of rows) seen.set(String(r.id), (seen.get(String(r.id)) ?? 0) + 1);
      if (rows.length < PAGE) break;
    }
    const dup = [...seen].filter(([, n]) => n > 1);
    if (dup.length === 0) continue;
    removed[name] = dup.reduce((a, [, n]) => a + n - 1, 0);
    if (opts.dryRun) continue;
    for (let i = 0; i < dup.length; i += 500) {
      const ids = dup.slice(i, i + 500).map(([id]) => id);
      const full = (await tbl.query().where(`id IN (${ids.map(quote).join(",")})`).toArray()) as Row[];
      const keep = new Map<string, Row>();
      for (const r of full) {
        const id = String(r.id);
        const prev = keep.get(id);
        const newer = (x: Row): number => Number(x.ended_at ?? x.updated_at ?? x.ts ?? 0);
        if (!prev || newer(r) > newer(prev)) keep.set(id, r);
      }
      await tbl.delete(`id IN (${ids.map(quote).join(",")})`);
      await tbl.add([...keep.values()].map(plain));
    }
  }
  return removed;
}

export async function retroRedact(store: Store, opts: RetroOptions = {}): Promise<RetroResult> {
  const result: RetroResult = {
    tables: {}, totalChanged: 0, totalHits: 0, collapsed: {}, knownValues: 0, values: new Set(),
  };
  result.collapsed = await collapseDuplicates(store, { dryRun: opts.dryRun });
  for (const [t, n] of Object.entries(result.collapsed)) opts.log?.(`${t}: ${n} duplicate row(s) collapsed`);

  // values the clone holds (a resumed run) and pass 1 on this store
  const identifiers = new Set<string>();
  if (opts.valuesFrom) {
    for (const name of await opts.valuesFrom.tableNames()) {
      const cols = await textColumns(opts.valuesFrom, name);
      await scanTable(opts.valuesFrom, name, cols, (row) => {
        for (const col of cols) {
          const v = row[col];
          if (typeof v !== "string" || !v) continue;
          collectIdentifiers(col, v, identifiers);
          const r = redactText(v);
          if (r.hits > 0) for (const t of removedValues(v, r.text)) result.values.add(t);
        }
      });
    }
  }
  const textCols = new Map<string, string[]>();
  const changes = new Map<string, Map<string, Record<string, string>>>();
  for (const name of await store.tableNames()) {
    const cols = await textColumns(store, name);
    textCols.set(name, cols);
    const res: RetroTableResult = { scanned: 0, changed: 0, hits: 0 };
    result.tables[name] = res;
    const tableChanges = new Map<string, Record<string, string>>();
    changes.set(name, tableChanges);
    await scanTable(store, name, cols, (row) => {
      res.scanned++;
      const patch: Record<string, string> = {};
      collectIdentifiers("session_id", String(row.id), identifiers);
      for (const col of cols) {
        const v = row[col];
        if (typeof v !== "string" || v === "") continue;
        collectIdentifiers(col, v, identifiers);
        if (name === TABLES.events && col === "payload" && !parses(v)) {
          // stored broken (the old capture-time redaction): keep its text,
          // redacted, as one field of a valid document
          const r = redactSecrets(v);
          patch[col] = JSON.stringify({ _invalid_json: r.text });
          res.hits += r.hits;
          for (const t of removedValues(v, r.text)) result.values.add(t);
          continue;
        }
        const r = redactText(v);
        if (r.hits > 0 && r.text !== v) {
          patch[col] = r.text;
          res.hits += r.hits;
          for (const t of removedValues(v, r.text)) result.values.add(t);
        }
      }
      if (Object.keys(patch).length > 0) tableChanges.set(String(row.id), patch);
    });
  }
  withoutIdentifiers(result.values, identifiers);
  result.knownValues = result.values.size;

  // pass 2: the values where they appear bare (content columns only)
  if (result.values.size > 0) {
    for (const [name, cols] of textCols) {
      const content = cols.filter((c) => CONTENT_COLS.has(c));
      const tableChanges = changes.get(name)!;
      await scanTable(store, name, content, (row) => {
        const id = String(row.id);
        const patch = tableChanges.get(id) ?? {};
        let touched = false;
        for (const col of content) {
          const v = patch[col] ?? row[col];
          if (typeof v !== "string" || v === "") continue;
          const out = scrubKnown(v, result.values);
          if (out !== v) {
            patch[col] = out;
            touched = true;
          }
        }
        if (touched) {
          if (!tableChanges.has(id)) result.tables[name].hits++;
          tableChanges.set(id, patch);
        }
      });
    }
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

  const batch = opts.writeBatch ?? 500;
  for (const [name, tableChanges] of changes) {
    const hadCollapsed = (result.collapsed[name] ?? 0) > 0;
    if (tableChanges.size === 0 && !hadCollapsed) continue;
    const tbl = await store.table(name as TableName);
    const ids = [...tableChanges.keys()];
    for (let i = 0; i < ids.length; i += batch) {
      const chunk = ids.slice(i, i + batch);
      const full = (await tbl.query().where(`id IN (${chunk.map(quote).join(",")})`).toArray()) as Row[];
      // one row per id: a duplicate in the source multiplies the target
      const byId = new Map<string, Row>();
      for (const r of full) byId.set(String(r.id), { ...plain(r), ...tableChanges.get(String(r.id)) });
      await tbl.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([...byId.values()]);
      opts.onBatch?.(name, byId.size);
    }
    // an inverted index still holds the terms of the replaced/collapsed rows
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

export interface RetroSnapshot {
  counts: Record<string, number>;
  /** event payloads that are not valid JSON */
  invalidJson: number;
  /** the paths named in event payloads: how many and a digest of the sorted set */
  paths: { count: number; digest: string };
}

function collectPaths(v: unknown, out: Set<string>, key = ""): void {
  if (typeof v === "string") {
    if (PATH_KEYS.has(key)) out.add(v);
  } else if (Array.isArray(v)) v.forEach((x) => collectPaths(x, out, key));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) collectPaths(x, out, k);
}

/** Counts, JSON validity and paths: what a redaction must not change. No content. */
export async function retroSnapshot(store: Store): Promise<RetroSnapshot> {
  const counts: Record<string, number> = {};
  for (const name of await store.tableNames()) counts[name] = await (await store.table(name as TableName)).countRows();
  let invalidJson = 0;
  const paths = new Set<string>();
  if ((await store.tableNames()).includes(TABLES.events)) {
    await scanTable(store, TABLES.events, ["payload"], (row) => {
      try {
        collectPaths(JSON.parse(String(row.payload ?? "")), paths);
      } catch {
        invalidJson++;
      }
    });
  }
  const digest = createHash("sha256").update([...paths].sort().join("\n")).digest("hex");
  return { counts, invalidJson, paths: { count: paths.size, digest } };
}

export interface RedactionCheck {
  countsEqual: boolean;
  counts: Record<string, { before: number; after: number }>;
  invalidJsonBefore: number;
  invalidJsonAfter: number;
  pathsUnchanged: boolean;
  valuesChecked: number;
  valuesLeft: number;
  ok: boolean;
}

/**
 * Compare with the snapshot taken before the redaction: row counts (less
 * the collapsed duplicates), no payload newly invalid, paths unchanged,
 * and none of the scrubbed values left in any text column.
 */
export async function verifyRedaction(
  store: Store,
  o: { before: RetroSnapshot; values: Set<string>; collapsed?: Record<string, number> },
): Promise<RedactionCheck> {
  const after = await retroSnapshot(store);
  const counts: RedactionCheck["counts"] = {};
  let countsEqual = true;
  for (const t of new Set([...Object.keys(o.before.counts), ...Object.keys(after.counts)])) {
    const want = (o.before.counts[t] ?? 0) - (o.collapsed?.[t] ?? 0);
    counts[t] = { before: o.before.counts[t] ?? 0, after: after.counts[t] ?? 0 };
    if (after.counts[t] !== want) countsEqual = false;
  }
  const left = new Set<string>();
  if (o.values.size) {
    const re = matcher(o.values);
    for (const name of await store.tableNames()) {
      const cols = await textColumns(store, name);
      await scanTable(store, name, cols, (row) => {
        for (const col of cols) {
          const v = row[col];
          if (typeof v !== "string") continue;
          for (const m of v.matchAll(re)) {
            // a path may hold a value (paths are never rewritten): not a leftover
            if (col === "payload" && isInPath(v, m[0])) continue;
            left.add(m[0]);
          }
        }
      });
    }
  }
  const pathsUnchanged = after.paths.digest === o.before.paths.digest;
  const r: RedactionCheck = {
    countsEqual,
    counts,
    invalidJsonBefore: o.before.invalidJson,
    invalidJsonAfter: after.invalidJson,
    pathsUnchanged,
    valuesChecked: o.values.size,
    valuesLeft: left.size,
    ok: false,
  };
  r.ok = countsEqual && after.invalidJson <= o.before.invalidJson && pathsUnchanged && left.size === 0;
  return r;
}

/** Does `value` occur only inside path fields of the JSON document `text`? */
function isInPath(text: string, value: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    const others: string[] = [];
    const walk = (v: unknown, key = ""): void => {
      if (typeof v === "string") {
        if (!PATH_KEYS.has(key)) others.push(v);
      } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
    };
    walk(parsed);
    return !others.some((s) => s.includes(value));
  } catch {
    return false;
  }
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
      let out: string;
      if (/\.json(\.\d+)?$/.test(e.name)) {
        out = scrubKnown(redactText(text).text, values);
      } else if (/\.jsonl(\.\d+)?$/.test(e.name)) {
        out = text
          .split("\n")
          .map((line) => (line ? scrubKnown(redactText(line).text, values) : line))
          .join("\n");
      } else {
        out = scrubKnownText(redactSecrets(text).text, values);
      }
      if (out === text) continue;
      const tmp = `${file}.redact-tmp`;
      writeFileSync(tmp, out, "utf8");
      renameSync(tmp, file);
      changed++;
    }
  }
  return { scanned, changed };
}

export interface CloneCheck {
  /** ids the clone has and the live store lost, per table */
  rowsLost: Record<string, number>;
  invalidJsonClone: number;
  invalidJsonLive: number;
  /** every path the clone's events name is still named */
  pathsKept: boolean;
  valuesChecked: number;
  valuesLeft: number;
  ok: boolean;
}

/**
 * The gate before the pre-cutover clone is deleted: compared with the clone,
 * no row was lost (by id), no event payload became invalid JSON, no path
 * changed, and none of the values the patterns remove from the clone is
 * left in the live store.
 */
export async function verifyAgainstClone(live: Store, clone: Store): Promise<CloneCheck> {
  const ids = async (s: Store, name: string): Promise<Set<string>> => {
    const out = new Set<string>();
    if (!(await s.tableNames()).includes(name)) return out;
    await scanTable(s, name, ["id"], (r) => out.add(String(r.id)));
    return out;
  };
  const rowsLost: Record<string, number> = {};
  for (const name of await clone.tableNames()) {
    const have = await ids(live, name);
    let lost = 0;
    for (const id of await ids(clone, name)) if (!have.has(id)) lost++;
    if (lost) rowsLost[name] = lost;
  }
  const paths = async (s: Store): Promise<{ set: Set<string>; invalid: number }> => {
    const set = new Set<string>();
    let invalid = 0;
    if ((await s.tableNames()).includes(TABLES.events)) {
      await scanTable(s, TABLES.events, ["payload"], (row) => {
        try {
          collectPaths(JSON.parse(String(row.payload ?? "")), set);
        } catch {
          invalid++;
        }
      });
    }
    return { set, invalid };
  };
  const pc = await paths(clone);
  const pl = await paths(live);
  const pathsKept = [...pc.set].every((p) => pl.set.has(p));
  // the values the patterns remove from the clone (identifiers excluded, as in retroRedact)
  const values = new Set<string>();
  const identifiers = new Set<string>();
  for (const name of await clone.tableNames()) {
    const cols = await textColumns(clone, name);
    await scanTable(clone, name, cols, (row) => {
      collectIdentifiers("session_id", String(row.id), identifiers);
      for (const col of cols) {
        const v = row[col];
        if (typeof v !== "string" || !v) continue;
        collectIdentifiers(col, v, identifiers);
        const r = redactText(v);
        if (r.hits > 0) for (const t of removedValues(v, r.text)) values.add(t);
      }
    });
  }
  // the live store's identifiers too (rows added since the clone)
  for (const name of await live.tableNames()) {
    const cols = await textColumns(live, name);
    await scanTable(live, name, cols, (row) => {
      collectIdentifiers("session_id", String(row.id), identifiers);
      for (const col of cols) if (typeof row[col] === "string" && row[col]) collectIdentifiers(col, row[col] as string, identifiers);
    });
  }
  withoutIdentifiers(values, identifiers);
  const left = new Set<string>();
  if (values.size) {
    const re = matcher(values);
    for (const name of await live.tableNames()) {
      const cols = await textColumns(live, name);
      await scanTable(live, name, cols, (row) => {
        for (const col of cols) {
          const v = row[col];
          if (typeof v !== "string") continue;
          for (const m of v.matchAll(re)) if (!(col === "payload" && isInPath(v, m[0]))) left.add(m[0]);
        }
      });
    }
  }
  const r: CloneCheck = {
    rowsLost,
    invalidJsonClone: pc.invalid,
    invalidJsonLive: pl.invalid,
    pathsKept,
    valuesChecked: values.size,
    valuesLeft: left.size,
    ok: false,
  };
  r.ok = Object.keys(rowsLost).length === 0 && pl.invalid <= pc.invalid && pathsKept && left.size === 0;
  return r;
}
