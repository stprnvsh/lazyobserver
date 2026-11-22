/**
 * The single writer. Everything that lands in LanceDB goes through here —
 * batched, idempotent (mergeInsert on `id`), with in-memory session
 * aggregates rolled up into the `sessions` table. Every write runs on one
 * WriteLane, so flushes, memory upserts and maintenance never overlap.
 *
 * Commit-then-dequeue: rows leave the queue only once their commit succeeds.
 * A failed commit is retried with doubling backoff; after `maxAttempts` the
 * rows are parked to `$LAZYOBSERVER_HOME/parked/*.jsonl` and logged, never
 * dropped. `mark()` + `isDurable()` let the spool and the tailer release
 * their sources only after the rows they queued are safe.
 *
 * Idempotency matters because capture is at-least-once by design: a spool
 * file is only deleted after a successful commit, and hook + transcript
 * overlap for prompts. Deterministic ids make replays harmless.
 */
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { paths, Store, TABLES, type TableName } from "@lazyobserver/core";

import { WriteLane } from "./lane.js";

export type EmbedFn = (texts: string[]) => Promise<number[][]>;

export interface EventRow {
  id: string;
  ts: number;
  session_id: string;
  surface: string;
  actor: string;
  kind: string;
  repo: string;
  workspace: string;
  branch: string;
  task_id: string;
  payload: string;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
}

export interface MessageRow {
  id: string;
  session_id: string;
  ts: number;
  role: string;
  seq: number;
  content: string;
  repo: string;
  profile: string;
  vector: number[];
}

export interface SessionAggregate {
  id: string;
  started_at: number;
  ended_at: number;
  repo: string;
  workspace: string;
  branch: string;
  profile: string;
  surface: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
}

export interface WriterOptions {
  lane?: WriteLane;
  now?: () => number;
  /** first retry delay; doubles per failed attempt up to 5 min */
  backoffMs?: number;
  /** failed commits before the rows are parked to disk */
  maxAttempts?: number;
  /** rows committed per table per flush; the rest wait for the next one */
  maxRowsPerFlush?: number;
  /** texts per embed call (tokenizer tensors grow with the batch) */
  embedBatch?: number;
  /** flushIfDue() commits once the oldest queued row is this old */
  commitIntervalMs?: number;
}

type Row = Record<string, unknown>;

/** a queued row and the sequence number it was queued under */
interface Pending<T> {
  seq: number;
  row: T;
}

const MAX_BACKOFF_MS = 5 * 60_000;

export class Writer {
  private eventQueue: Pending<EventRow>[] = [];
  private messageQueue: Pending<MessageRow>[] = [];
  private sessions = new Map<string, SessionAggregate>();
  /** session id -> first and last touch seq not yet committed */
  private dirtySessions = new Map<string, { first: number; last: number }>();
  private retries = new Map<TableName, { attempts: number; notBefore: number }>();
  private rowsSinceOptimize = 0;
  private ftsCreated = false;
  readonly counters = {
    events: 0,
    messages: 0,
    sessions: 0,
    flushes: 0,
    memoryWrites: 0,
  };

  readonly lane: WriteLane;
  private seq = 0;
  private readonly now: () => number;
  private readonly backoffMs: number;
  private readonly maxAttempts: number;
  private readonly maxRows: number;
  private readonly embedBatch: number;
  private readonly commitIntervalMs: number;
  /** when the oldest uncommitted row was queued (reset after each flush) */
  private waitingSince: number | null = null;

  constructor(
    private readonly store: Store,
    private readonly embed: EmbedFn,
    opts: WriterOptions = {},
  ) {
    this.lane = opts.lane ?? new WriteLane();
    this.now = opts.now ?? Date.now;
    this.backoffMs = opts.backoffMs ?? 2_000;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.maxRows = opts.maxRowsPerFlush ?? 2_000;
    this.embedBatch = opts.embedBatch ?? 32;
    this.commitIntervalMs = opts.commitIntervalMs ?? 30_000;
  }

  /** sequence number of the last row queued so far */
  mark(): number {
    return this.seq;
  }

  /** true once every row queued up to `mark` is committed (or parked) */
  isDurable(mark: number): boolean {
    let oldest = Math.min(
      this.eventQueue[0]?.seq ?? Infinity,
      this.messageQueue[0]?.seq ?? Infinity,
    );
    for (const d of this.dirtySessions.values()) oldest = Math.min(oldest, d.first);
    return oldest > mark;
  }

  queueEvent(row: EventRow): void {
    this.eventQueue.push({ seq: ++this.seq, row });
    this.waitingSince ??= this.now();
  }

  /** vector computed at flush (batch-embedded) */
  queueMessage(row: Omit<MessageRow, "vector">): void {
    this.messageQueue.push({ seq: ++this.seq, row: { ...row, vector: [] } });
    this.waitingSince ??= this.now();
  }

  touchSession(patch: Partial<SessionAggregate> & { id: string }): void {
    const existing: SessionAggregate = this.sessions.get(patch.id) ?? {
      id: patch.id,
      started_at: patch.started_at ?? Date.now(),
      ended_at: patch.ended_at ?? Date.now(),
      repo: "",
      workspace: "",
      branch: "",
      profile: "",
      surface: "",
      model: "",
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
    };
    if (patch.started_at)
      existing.started_at = Math.min(existing.started_at, patch.started_at);
    if (patch.ended_at)
      existing.ended_at = Math.max(existing.ended_at, patch.ended_at);
    for (const key of [
      "repo",
      "workspace",
      "branch",
      "profile",
      "surface",
      "model",
    ] as const) {
      const v = patch[key];
      if (v) existing[key] = v;
    }
    existing.tokens_in += patch.tokens_in ?? 0;
    existing.tokens_out += patch.tokens_out ?? 0;
    existing.cost_usd += patch.cost_usd ?? 0;
    this.sessions.set(patch.id, existing);
    const seq = ++this.seq;
    this.waitingSince ??= this.now();
    const dirty = this.dirtySessions.get(patch.id);
    if (dirty) dirty.last = seq;
    else this.dirtySessions.set(patch.id, { first: seq, last: seq });
  }

  get pending(): number {
    return (
      this.eventQueue.length + this.messageQueue.length + this.dirtySessions.size
    );
  }

  /**
   * Timer entry point: commit once the oldest queued row has waited
   * `commitIntervalMs`, or at once when a full batch is queued. Each commit
   * is a new table version, and versions pile up until the nightly
   * compaction (2,000 small commits measured 137 MB of manifests).
   */
  flushIfDue(): Promise<void> {
    if (this.waitingSince === null) return Promise.resolve();
    const full =
      this.eventQueue.length >= this.maxRows || this.messageQueue.length >= this.maxRows;
    if (!full && this.now() - this.waitingSince < this.commitIntervalMs) {
      return Promise.resolve();
    }
    return this.flush();
  }

  /** Commit queued rows now (up to maxRowsPerFlush per table). */
  flush(): Promise<void> {
    return this.lane.run(async () => {
      await this.commitPending();
      this.waitingSince = this.pending > 0 ? this.now() : null;
    });
  }

  private async commitPending(): Promise<void> {
    if (this.pending === 0) return;

    const events = this.eventQueue.slice(0, this.maxRows).map((p) => p.row);
    if (await this.commit(TABLES.events, events)) {
      this.eventQueue.splice(0, events.length);
      this.counters.events += events.length;
    }

    const messages = this.messageQueue.slice(0, this.maxRows).map((p) => p.row);
    const withVectors = async (rows: MessageRow[]): Promise<MessageRow[]> => {
      const missing = rows.filter((r) => r.vector.length === 0); // kept across retries
      for (let i = 0; i < missing.length; i += this.embedBatch) {
        const batch = missing.slice(i, i + this.embedBatch);
        const vectors = await this.embed(batch.map((r) => r.content));
        batch.forEach((r, j) => (r.vector = vectors[j]));
      }
      return rows;
    };
    if (await this.commit(TABLES.messages, messages, withVectors)) {
      this.messageQueue.splice(0, messages.length);
      this.counters.messages += messages.length;
    }

    const upTo = this.seq;
    const sessions = [...this.dirtySessions.keys()].map((id) => ({
      ...this.sessions.get(id)!,
      summary: "",
      vector: new Array(384).fill(0),
    }));
    if (await this.commit(TABLES.sessions, sessions)) {
      for (const { id } of sessions) {
        const dirty = this.dirtySessions.get(id)!;
        if (dirty.last <= upTo) this.dirtySessions.delete(id);
        else dirty.first = upTo + 1; // touched again while committing
      }
      this.counters.sessions += sessions.length;
    }

    this.counters.flushes++;
  }

  /**
   * Write one batch; true when it is durable (committed, or parked after
   * `maxAttempts` failures) and may leave the queue. Skips while backing off.
   */
  private async commit<T extends object>(
    table: TableName,
    rows: T[],
    prepare: (rows: T[]) => Promise<T[]> = async (r) => r,
  ): Promise<boolean> {
    if (rows.length === 0) return false;
    const retry = this.retries.get(table);
    if (retry && this.now() < retry.notBefore) return false;
    try {
      await this.mergeInsert(table, (await prepare(rows)) as Row[]);
      this.retries.delete(table);
      if (table !== TABLES.sessions) this.rowsSinceOptimize += rows.length;
      return true;
    } catch (err) {
      const attempts = (retry?.attempts ?? 0) + 1;
      if (attempts >= this.maxAttempts) {
        try {
          const file = await this.park(table, rows as Row[]);
          console.error(`[writer] ${table}: parked ${rows.length} rows after ${attempts} failed commits -> ${file}:`, err);
          this.retries.delete(table);
          return true;
        } catch (parkErr) {
          console.error(`[writer] ${table}: parking failed, rows stay queued:`, parkErr);
        }
      }
      const wait = Math.min(this.backoffMs * 2 ** (attempts - 1), MAX_BACKOFF_MS);
      this.retries.set(table, { attempts, notBefore: this.now() + wait });
      console.error(`[writer] ${table}: commit failed (attempt ${attempts}/${this.maxAttempts}), retry in ${wait} ms:`, err);
      return false;
    }
  }

  /** mergeInsert on id; duplicate ids in one batch collapse to the last row */
  private async mergeInsert(table: TableName, rows: Row[]): Promise<void> {
    const byId = new Map<unknown, Row>();
    for (const r of rows) byId.set(r.id, r);
    const tbl = await this.store.table(table);
    await tbl
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([...byId.values()]);
  }

  /** Persist rows that keep failing to commit; vectors are re-embeddable. */
  private async park(table: TableName, rows: Row[]): Promise<string> {
    const dir = path.join(paths.home(), "parked");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${table}-${this.now()}-${randomBytes(3).toString("hex")}.jsonl`);
    const lines = rows.map(({ vector: _vector, ...rest }) => JSON.stringify(rest));
    await writeFile(file, lines.join("\n") + "\n", "utf8");
    return file;
  }

  /**
   * Fold fresh rows into FTS/vector indexes; cheap when nothing changed.
   * Creates the FTS indexes after the first optimize that had data.
   */
  maintain(): Promise<{ optimized: boolean }> {
    return this.lane.run(async () => {
      if (this.rowsSinceOptimize === 0) return { optimized: false };
      this.rowsSinceOptimize = 0;
      await this.store.optimizeAll();
      if (!this.ftsCreated) {
        try {
          await this.store.createFtsIndexes();
          this.ftsCreated = true;
          console.log("[daemon] FTS indexes created");
        } catch (err) {
          console.error("[daemon] FTS index creation deferred:", err);
        }
      }
      return { optimized: true };
    });
  }

  /**
   * Upsert one memory-plane row (codebase_memory / daily_memory / decisions):
   * embeds the text, mergeInserts by id, and — when the row supersedes an
   * older record — flips that record's status. Low-volume, so not batched.
   */
  async upsertMemoryRow(
    table: TableName,
    row: Record<string, unknown>,
    embedText: string,
  ): Promise<void> {
    const [vector] = await this.embed([embedText || String(row.id)]);
    await this.lane.run(() => this.writeMemoryRow(table, row, vector));
  }

  private async writeMemoryRow(
    table: TableName,
    row: Record<string, unknown>,
    vector: number[],
  ): Promise<void> {
    const tbl = await this.store.table(table);
    await tbl
      .mergeInsert("id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([{ ...row, vector }] as unknown as Record<string, unknown>[]);
    this.rowsSinceOptimize++;

    const supersedes = String(row.supersedes ?? "");
    if (supersedes && table === TABLES.codebaseMemory) {
      // update() avoids round-tripping the stored vector (Arrow proxies
      // don't survive a read->mergeInsert cycle)
      await tbl.update({
        where: `id = '${supersedes.replace(/'/g, "")}'`,
        values: { status: "superseded", updated_at: Date.now() },
      });
    }
    this.counters.memoryWrites++;
  }
}
