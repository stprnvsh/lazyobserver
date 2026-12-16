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
  ticket?: string;
  step?: string;
  repo_id?: string;
  refs?: string;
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
  branch?: string;
  ticket?: string;
}

/** One assistant message's usage, reported on every line of the message. */
export interface UsageReport {
  /** the API message id (falls back to the line uuid) */
  id: string;
  ts: number;
  in: number;
  out: number;
  cacheRead?: number;
  cacheCreation?: number;
  model?: string;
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
  ticket: string;
  step: string;
  repo_id: string;
  ticket_source: string;
}

/** What a caller reports about a session; totals come from the ledger. */
export type SessionPatch = Partial<
  Omit<SessionAggregate, "id" | "tokens_in" | "tokens_out" | "cost_usd">
> & {
  id: string;
  /** an assistant message's usage (counted once per id) */
  usage?: UsageReport;
  /** an api_request's cost (counted once per id; the OTLP event is the ledger row) */
  cost?: { id: string; usd: number };
  /** loose additions (tests and callers without ids) */
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
};

/** In-memory state of one session; totals are sums over its ledger. */
interface SessionState {
  agg: Omit<SessionAggregate, "tokens_in" | "tokens_out" | "cost_usd">;
  tickets: string[];
  usage: Map<string, { in: number; out: number; usd: number }>;
  costs: Map<string, number>;
  loose: { in: number; out: number; usd: number };
  /** merged with the stored row and ledger (after a restart) */
  seeded: boolean;
  lastTouch: number;
  /** the eod's summary of the session, and its embedding */
  summary: string;
  summaryVector: number[] | null;
}

const SESSION_IDLE_MS = 6 * 3_600_000;
const STRING_FIELDS = [
  "repo",
  "workspace",
  "branch",
  "profile",
  "surface",
  "model",
  "ticket",
  "step",
  "repo_id",
  "ticket_source",
] as const;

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
  private sessions = new Map<string, SessionState>();
  /** session id -> first and last touch seq not yet committed */
  private dirtySessions = new Map<string, { first: number; last: number }>();
  private retries = new Map<TableName, { attempts: number; notBefore: number }>();
  /** table -> epoch ms of its last successful commit */
  readonly lastCommit: Partial<Record<TableName, number>> = {};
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

  private isPaused = false;

  /** true while writes are paused (low disk): queued rows wait */
  get paused(): boolean {
    return this.isPaused;
  }

  pause(): void {
    this.isPaused = true;
  }

  resume(): void {
    this.isPaused = false;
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

  /** sessions held in memory (idle ones leave after their commit) */
  get sessionsInMemory(): number {
    return this.sessions.size;
  }

  /** Repo, branch and ticket last seen for a session (for OTLP rows). */
  sessionInfo(id: string): Pick<SessionAggregate, "repo" | "workspace" | "branch" | "ticket" | "step" | "repo_id"> | null {
    const s = this.sessions.get(id);
    return s ? { repo: s.agg.repo, workspace: s.agg.workspace, branch: s.agg.branch, ticket: s.agg.ticket, step: s.agg.step, repo_id: s.agg.repo_id } : null;
  }

  touchSession(patch: SessionPatch): void {
    let st = this.sessions.get(patch.id);
    if (!st) {
      const t = patch.started_at ?? patch.ended_at ?? patch.usage?.ts ?? this.now();
      st = {
        agg: {
          id: patch.id, started_at: t, ended_at: patch.ended_at ?? t,
          repo: "", workspace: "", branch: "", profile: "", surface: "", model: "",
          ticket: "", step: "", repo_id: "", ticket_source: "",
        },
        tickets: [],
        usage: new Map(),
        costs: new Map(),
        loose: { in: 0, out: 0, usd: 0 },
        seeded: false,
        lastTouch: this.now(),
        summary: "",
        summaryVector: null,
      };
      this.sessions.set(patch.id, st);
    }
    const a = st.agg;
    if (patch.started_at) a.started_at = Math.min(a.started_at, patch.started_at);
    if (patch.ended_at) a.ended_at = Math.max(a.ended_at, patch.ended_at);
    for (const key of STRING_FIELDS) {
      const v = patch[key];
      if (v) a[key] = v;
    }
    if (patch.ticket && !st.tickets.includes(patch.ticket)) st.tickets.push(patch.ticket);
    if (patch.usage) this.recordUsage(st, patch.usage);
    if (patch.cost) st.costs.set(patch.cost.id, patch.cost.usd);
    st.loose.in += patch.tokens_in ?? 0;
    st.loose.out += patch.tokens_out ?? 0;
    st.loose.usd += patch.cost_usd ?? 0;
    st.lastTouch = this.now();
    const seq = ++this.seq;
    this.waitingSince ??= this.now();
    const dirty = this.dirtySessions.get(patch.id);
    if (dirty) dirty.last = seq;
    else this.dirtySessions.set(patch.id, { first: seq, last: seq });
  }

  /** Set a session's summary (from eod); embedded now, committed with the session. */
  async setSessionSummary(id: string, summary: string): Promise<void> {
    if (this.isPaused) throw new Error("writes paused (low disk)");
    const [vector] = await this.embed([summary || id]);
    this.touchSession({ id });
    const st = this.sessions.get(id)!;
    st.summary = summary;
    st.summaryVector = vector;
  }

  /** Count a message's usage once (largest report wins) and queue its ledger row. */
  private recordUsage(st: SessionState, u: UsageReport): void {
    const prev = st.usage.get(u.id);
    const next = { in: Math.max(prev?.in ?? 0, u.in), out: Math.max(prev?.out ?? 0, u.out), usd: 0 };
    if (prev && prev.in === next.in && prev.out === next.out) return;
    st.usage.set(u.id, next);
    this.queueEvent({
      id: `use-${u.id}`, ts: u.ts, session_id: st.agg.id, surface: st.agg.surface, actor: "agent",
      kind: "usage", repo: st.agg.repo, workspace: st.agg.workspace, branch: st.agg.branch, task_id: "",
      payload: JSON.stringify({ model: u.model ?? st.agg.model, cache_read: u.cacheRead ?? 0, cache_creation: u.cacheCreation ?? 0 }),
      tokens_in: next.in, tokens_out: next.out, cost_usd: 0,
      ticket: st.agg.ticket, step: st.agg.step, repo_id: st.agg.repo_id, refs: "",
    });
  }

  /**
   * After a restart a session's first commit would overwrite its stored row
   * with what this process saw. Merge the stored row and rebuild the totals
   * from the ledger (usage and api_request events) first. A row stored
   * before the ledger existed becomes a use-base-<session> ledger row.
   */
  private async seed(st: SessionState): Promise<void> {
    st.seeded = true;
    let stored: Record<string, unknown> | undefined;
    let ledger: Record<string, unknown>[] = [];
    try {
      const sid = st.agg.id.replace(/'/g, "''");
      stored = ((await (await this.store.table(TABLES.sessions)).query().where(`id = '${sid}'`).limit(1).toArray()) as Record<string, unknown>[])[0];
      if (!stored) return;
      ledger = (await (await this.store.table(TABLES.events))
        .query()
        .where(`session_id = '${sid}' AND (kind = 'usage' OR kind = 'api_request')`)
        .select(["id", "kind", "tokens_in", "tokens_out", "cost_usd"])
        .toArray()) as Record<string, unknown>[];
    } catch {
      return; // a store without queries (test doubles) or a transient read error
    }
    const a = st.agg;
    a.started_at = Math.min(a.started_at, Number(stored.started_at) || a.started_at);
    a.ended_at = Math.max(a.ended_at, Number(stored.ended_at) || 0);
    for (const key of STRING_FIELDS) {
      if (!a[key] && typeof stored[key] === "string") a[key] = stored[key] as string;
    }
    for (const t of String(stored.tickets ?? "").split(",").filter(Boolean)) {
      if (!st.tickets.includes(t)) st.tickets.unshift(t);
    }
    if (!st.summary && typeof stored.summary === "string" && stored.summary) {
      st.summary = stored.summary;
      const v = stored.vector as ArrayLike<number> | undefined;
      st.summaryVector = v ? Array.from(v) : null;
    }
    for (const e of ledger) {
      const id = String(e.id);
      if (e.kind === "usage" && id.startsWith("use-")) {
        const key = id.slice(4);
        if (!st.usage.has(key)) {
          st.usage.set(key, { in: Number(e.tokens_in) || 0, out: Number(e.tokens_out) || 0, usd: Number(e.cost_usd) || 0 });
        }
      } else if (e.kind === "api_request" && !st.costs.has(id)) {
        st.costs.set(id, Number(e.cost_usd) || 0);
      }
    }
    if (ledger.length === 0) {
      // pre-ledger row: keep its totals as a base row of the ledger
      const base = { in: Number(stored.tokens_in) || 0, out: Number(stored.tokens_out) || 0, usd: Number(stored.cost_usd) || 0 };
      st.usage.set(`base-${a.id}`, base);
      this.queueEvent({
        id: `use-base-${a.id}`, ts: a.started_at, session_id: a.id, surface: a.surface, actor: "system",
        kind: "usage", repo: a.repo, workspace: a.workspace, branch: a.branch, task_id: "",
        payload: JSON.stringify({ base: true }), tokens_in: base.in, tokens_out: base.out, cost_usd: base.usd,
        ticket: a.ticket, step: a.step, repo_id: a.repo_id, refs: "",
      });
    }
  }

  private totals(st: SessionState): { tokens_in: number; tokens_out: number; cost_usd: number } {
    let tin = st.loose.in;
    let tout = st.loose.out;
    let usd = st.loose.usd;
    for (const u of st.usage.values()) {
      tin += u.in;
      tout += u.out;
      usd += u.usd;
    }
    for (const c of st.costs.values()) usd += c;
    return { tokens_in: tin, tokens_out: tout, cost_usd: usd };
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
    if (this.pending === 0 || this.isPaused) return;
    // merge restarted sessions with their stored rows before anything commits
    // (seeding may queue a ledger base row, which must go out in this flush)
    for (const id of this.dirtySessions.keys()) {
      const st = this.sessions.get(id);
      if (st && !st.seeded) await this.seed(st);
    }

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
    const sessions = [...this.dirtySessions.keys()].map((id) => {
      const st = this.sessions.get(id)!;
      return {
        ...st.agg,
        ...this.totals(st),
        tickets: st.tickets.join(","),
        summary: st.summary,
        vector: st.summaryVector ?? new Array(384).fill(0),
      };
    });
    if (await this.commit(TABLES.sessions, sessions)) {
      for (const { id } of sessions) {
        const dirty = this.dirtySessions.get(id)!;
        if (dirty.last <= upTo) this.dirtySessions.delete(id);
        else dirty.first = upTo + 1; // touched again while committing
      }
      this.counters.sessions += sessions.length;
      this.evictIdle();
    }

    this.counters.flushes++;
  }

  /** Forget committed sessions nobody touched for 6 h (they re-seed if touched). */
  private evictIdle(): void {
    const cutoff = this.now() - SESSION_IDLE_MS;
    for (const [id, st] of this.sessions) {
      if (st.lastTouch < cutoff && !this.dirtySessions.has(id)) this.sessions.delete(id);
    }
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
      this.lastCommit[table] = this.now();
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
   * Upsert one memory-plane row (codebase_memory / daily_memory / decisions):
   * embeds the text, mergeInserts by id, and — when the row supersedes an
   * older record — flips that record's status. Low-volume, so not batched.
   */
  async upsertMemoryRow(
    table: TableName,
    row: Record<string, unknown>,
    embedText: string,
  ): Promise<void> {
    if (this.isPaused) throw new Error("writes paused (low disk)");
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

    const supersedes = String(row.supersedes ?? "");
    if (supersedes && table === TABLES.codebaseMemory) {
      // update() avoids round-tripping the stored vector (Arrow proxies
      // don't survive a read->mergeInsert cycle)
      await tbl.update({
        where: `id = '${supersedes.replace(/'/g, "")}'`,
        values: { status: "superseded", updated_at: Date.now() },
      });
    }
    this.lastCommit[table] = this.now();
    this.counters.memoryWrites++;
  }
}
