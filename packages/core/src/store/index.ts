/**
 * The lazyobserver store — one embedded LanceDB at $LAZYOBSERVER_HOME/db.
 *
 * WRITE DISCIPLINE: LanceDB on a local filesystem is NOT safe for concurrent
 * writers (verified upstream). Reads are MVCC-safe at any time. In M1 the CLI
 * writes directly (single process); from M2 on, the daemon is the ONLY
 * writer and everything else reads or goes through its socket.
 *
 * FTS NOTE: rows added after index creation only join the BM25 index when
 * `optimize()` runs — `optimizeAll()` is the daemon's maintenance hook.
 */
import * as lancedb from "@lancedb/lancedb";

import { paths } from "../paths.js";
import {
  FTS_COLUMNS,
  TABLE_SCHEMAS,
  TABLES,
  type TableName,
} from "./schemas.js";

export { TABLES, type TableName } from "./schemas.js";

export interface HybridSearchOptions {
  /** keyword query (BM25) */
  query: string;
  /** semantic query vector (from Embedder) */
  vector: number[];
  k?: number;
  /** optional SQL filter, e.g. "repo = '/x' AND status = 'active'" */
  where?: string;
}

export class Store {
  private constructor(
    readonly db: lancedb.Connection,
    readonly dir: string,
  ) {}

  static async open(dir: string = paths.db()): Promise<Store> {
    const db = await lancedb.connect(dir);
    return new Store(db, dir);
  }

  /** Release the connection; the daemon calls this after draining its writes. */
  close(): void {
    this.db.close();
  }

  async tableNames(): Promise<string[]> {
    return this.db.tableNames();
  }

  /** Create every table that doesn't exist yet. Idempotent. */
  async ensureTables(): Promise<void> {
    const existing = new Set(await this.db.tableNames());
    for (const name of Object.values(TABLES)) {
      if (!existing.has(name)) {
        await this.db.createEmptyTable(name, TABLE_SCHEMAS[name]);
      }
    }
  }

  /**
   * Add the columns a table created by an older schema lacks (nullable, so
   * existing rows read null and old-shape writes keep working). Idempotent;
   * returns the columns added per table.
   */
  async migrate(): Promise<Record<string, string[]>> {
    const added: Record<string, string[]> = {};
    const existing = new Set(await this.db.tableNames());
    for (const name of Object.values(TABLES)) {
      if (!existing.has(name)) continue;
      const tbl = await this.db.openTable(name);
      const have = new Set((await tbl.schema()).fields.map((f) => f.name));
      const missing = TABLE_SCHEMAS[name].fields.filter((f) => !have.has(f.name));
      if (missing.length === 0) continue;
      await tbl.addColumns(
        missing.map((f) => ({
          name: f.name,
          valueSql: String(f.type) === "Float64" ? "CAST(NULL AS DOUBLE)" : "CAST(NULL AS STRING)",
        })),
      );
      added[name] = missing.map((f) => f.name);
    }
    return added;
  }

  async table(name: TableName): Promise<lancedb.Table> {
    return this.db.openTable(name);
  }

  /**
   * Create BM25 indexes on all configured text columns. Safe to re-run
   * (`replace: true`); call after first data lands and from `init`.
   */
  async createFtsIndexes(): Promise<void> {
    for (const [tableName, columns] of Object.entries(FTS_COLUMNS)) {
      const tbl = await this.db.openTable(tableName);
      for (const col of columns ?? []) {
        await tbl.createIndex(col, {
          config: lancedb.Index.fts(),
          replace: true,
        });
      }
    }
  }

  /**
   * Fold newly-added rows into indexes, compact, and prune versions older than
   * `keepVersionsMs`. Daemon hook. LanceDB's default keeps 7 days of versions,
   * and compaction rewrites a table this far below the target fragment size
   * whole, so every pass left a full copy behind: 211 GB for 0.5 GB of rows.
   */
  async optimizeAll(keepVersionsMs: number = 60 * 60 * 1000): Promise<void> {
    const cleanupOlderThan = new Date(Date.now() - keepVersionsMs);
    for (const name of await this.db.tableNames()) {
      const tbl = await this.db.openTable(name);
      await tbl.optimize({ cleanupOlderThan });
    }
  }

  /**
   * Create the FTS indexes `listIndices()` lacks; never rebuild a working one
   * (createFtsIndexes' replace: true re-indexed whole tables on every daemon
   * restart). Empty tables are skipped: LanceDB 0.21 hides rows added after
   * an index built on an empty table from full-text search until the next
   * optimize, so such an index is rebuilt once rows arrive. Returns the
   * "table.column" indexes created.
   */
  async ensureFtsIndexes(): Promise<string[]> {
    const created: string[] = [];
    for (const [tableName, columns] of Object.entries(FTS_COLUMNS)) {
      const tbl = await this.db.openTable(tableName);
      if ((await tbl.countRows()) === 0) continue;
      const indices = await tbl.listIndices();
      for (const col of columns ?? []) {
        const idx = indices.find((i) => i.indexType === "FTS" && i.columns.includes(col));
        if (idx && ((await tbl.indexStats(idx.name))?.numIndexedRows ?? 0) > 0) continue;
        await tbl.createIndex(col, { config: lancedb.Index.fts(), replace: true });
        created.push(`${tableName}.${col}`);
      }
    }
    return created;
  }

  /**
   * Optimize (compact, fold new rows into indexes, prune versions older than
   * `keepVersionsMs`) only the tables whose version moved since `seen` — the
   * versions this returned last time. optimize() on an indexed table writes a
   * new version and index dir even with no writes, so untouched tables are
   * left alone. A table missing from `seen` is recorded, not optimized.
   */
  async optimizeChanged(
    seen: Record<string, number>,
    keepVersionsMs: number = 60 * 60 * 1000,
  ): Promise<{ versions: Record<string, number>; optimized: string[] }> {
    // keepVersionsMs 0 means "only the compacted version": a cutoff of now
    // kept a version stamped in the same instant now and then
    const cleanupOlderThan = new Date(Date.now() - keepVersionsMs + (keepVersionsMs === 0 ? 60_000 : 0));
    const versions: Record<string, number> = {};
    const optimized: string[] = [];
    for (const name of await this.db.tableNames()) {
      const tbl = await this.db.openTable(name);
      versions[name] = await tbl.version();
      if (seen[name] === undefined || seen[name] === versions[name]) continue;
      await tbl.optimize({ cleanupOlderThan });
      versions[name] = await tbl.version();
      optimized.push(name);
    }
    return { versions, optimized };
  }

  /**
   * Hybrid retrieval: BM25 + vector, fused with reciprocal-rank fusion.
   * This is the recall primitive both memory planes use — semantic phrasing
   * AND exact identifiers (error codes, tls ids, function names) both hit.
   */
  async hybridSearch(
    tableName: TableName,
    opts: HybridSearchOptions,
  ): Promise<Record<string, unknown>[]> {
    const tbl = await this.db.openTable(tableName);
    const reranker = await lancedb.rerankers.RRFReranker.create();
    let q = tbl
      .query()
      .fullTextSearch(opts.query)
      .nearestTo(opts.vector)
      .rerank(reranker)
      .limit(opts.k ?? 10);
    if (opts.where) q = q.where(opts.where);
    return (await q.toArray()) as Record<string, unknown>[];
  }
}
