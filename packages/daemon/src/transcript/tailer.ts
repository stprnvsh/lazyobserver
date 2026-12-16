/**
 * Transcript tailer — watches every profile's `<configDir>/projects` tree
 * and incrementally ingests appended JSONL lines into `messages` +
 * session rollups.
 *
 * Efficiency contract (real transcripts reach 163+ MB):
 *  - per-file byte offsets, persisted across restarts — at-least-once: a
 *    window's end offset is persisted only once the writer reports its rows
 *    durable, so a failed flush or a crash re-reads the lines (deterministic
 *    row ids make that harmless)
 *  - only the appended slice is ever read, in bounded windows split on
 *    newlines (one huge slice once threw ERR_STRING_TOO_LONG every sweep);
 *    partial trailing lines wait for the next sweep
 *  - one failing file never blocks the others; reading pauses while the
 *    writer holds `highWater` unflushed rows
 *  - the state file is written only when it changed, at most every 2 min
 *    from a sweep (296 KB rewritten every ~30 s was ~35 MB an hour), and
 *    entries for deleted transcripts are pruned
 *  - on the VERY FIRST scan, pre-existing files start at EOF (no historic
 *    backfill — that's an explicit M3 import, not a surprise CPU burn)
 *  - transcripts of lazyobserver's own runs (the eod distiller) are never
 *    read; lines whose cwd is inside the lazyobserver home are dropped
 */
import {
  open,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

import {
  chunkText,
  isSelfCaptureSession,
  paths,
  redactSecrets,
  type Config,
} from "@lazyobserver/core";

import { Attributor } from "../attribution.js";
import type { Writer } from "../ingest/writer.js";
import { parseTranscriptLine } from "./parser.js";

interface TailState {
  initializedAt: number | null;
  offsets: Record<string, number>;
}

export interface TailerOptions {
  /** bytes read per window (lines never straddle a window) */
  windowBytes?: number;
  /** longer lines are skipped and counted instead of decoded */
  maxLineBytes?: number;
  /** stop reading while the writer holds this many unflushed rows */
  highWater?: number;
  /** repo, branch and ticket attribution (shared with the spool) */
  attributor?: Attributor;
  /** a sweep writes the state file at most this often (checkpoint() always does) */
  minSaveIntervalMs?: number;
  now?: () => number;
}

export class TranscriptTailer {
  /** persisted: offsets whose rows are durable */
  private state: TailState = { initializedAt: null, offsets: {} };
  /** in memory: how far each file has been read (>= its durable offset) */
  private readAt: Record<string, number> = {};
  /** window end offsets waiting for their rows to be durable */
  private unconfirmed = new Map<string, { offset: number; mark: number }[]>();
  /** state changed since the last save */
  private dirty = false;
  private stateFile = path.join(paths.home(), "transcript-state.json");
  private readonly windowBytes: number;
  private readonly maxLineBytes: number;
  private readonly highWater: number;
  private readonly attributor: Attributor;
  private readonly minSaveIntervalMs: number;
  private readonly now: () => number;
  private lastSave = 0;
  readonly counters = {
    linesParsed: 0,
    messagesQueued: 0,
    filesTracked: 0,
    linesSkipped: 0,
    fileErrors: 0,
    /** transcript bytes not read yet (as of the last sweep) */
    lagBytes: 0,
  };
  /** per file: bytes not read yet */
  private lag = new Map<string, number>();

  constructor(
    /** watch roots: absolute `<configDir>/projects` per profile */
    private readonly roots: { profile: string; dir: string }[],
    private readonly writer: Writer,
    private readonly getConfig: () => Config,
    opts: TailerOptions = {},
  ) {
    this.windowBytes = opts.windowBytes ?? 16 * 1024 * 1024;
    this.maxLineBytes = opts.maxLineBytes ?? 64 * 1024 * 1024;
    this.highWater = opts.highWater ?? 5_000;
    this.attributor = opts.attributor ?? new Attributor();
    this.minSaveIntervalMs = opts.minSaveIntervalMs ?? 120_000;
    this.now = opts.now ?? Date.now;
  }

  async loadState(): Promise<void> {
    try {
      this.state = JSON.parse(await readFile(this.stateFile, "utf8"));
    } catch {
      this.state = { initializedAt: null, offsets: {} };
    }
    this.readAt = { ...this.state.offsets };
    this.unconfirmed.clear();
  }

  /**
   * Persist offsets whose rows are now durable (also called at shutdown).
   * With `due`, the file is written only if minSaveIntervalMs has passed
   * since the last write: a crash then re-reads at most that much, which
   * deterministic ids make harmless.
   */
  async checkpoint(opts: { due?: boolean } = {}): Promise<void> {
    for (const [file, windows] of this.unconfirmed) {
      while (windows.length > 0 && this.writer.isDurable(windows[0].mark)) {
        this.state.offsets[file] = windows.shift()!.offset;
        this.dirty = true;
      }
      if (windows.length === 0) this.unconfirmed.delete(file);
    }
    if (!this.dirty) return;
    if (opts.due && this.now() - this.lastSave < this.minSaveIntervalMs) return;
    await this.saveState();
    this.lastSave = this.now();
    this.dirty = false;
  }

  /** Drop entries for transcripts that no longer exist (stat, not the listing). */
  private async prune(listed: Set<string>): Promise<void> {
    for (const file of Object.keys(this.state.offsets)) {
      if (listed.has(file)) continue;
      try {
        await stat(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") continue;
        delete this.state.offsets[file];
        delete this.readAt[file];
        this.unconfirmed.delete(file);
        this.dirty = true;
      }
    }
  }

  async saveState(): Promise<void> {
    const tmp = `${this.stateFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), "utf8");
    await rename(tmp, this.stateFile);
  }

  private async listTranscripts(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(dir, {
        recursive: true,
        withFileTypes: true,
      });
      return entries
        .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
        .map((e) => path.join(e.parentPath ?? dir, e.name));
    } catch {
      return [];
    }
  }

  /** One sweep across all roots. Returns number of new lines processed. */
  async sweep(): Promise<number> {
    const firstScan = this.state.initializedAt === null;
    let processed = 0;
    const listed = new Set<string>();

    for (const root of this.roots) {
      const files = await this.listTranscripts(root.dir);
      for (const f of files) listed.add(f);
      for (const file of files) {
        try {
          processed += await this.sweepFile(file, root.profile, firstScan);
        } catch (err) {
          this.counters.fileErrors++;
          console.error(`[tailer] ${file}:`, err);
        }
      }
    }

    this.counters.filesTracked = listed.size;
    if (firstScan) {
      this.state.initializedAt = Date.now();
      this.dirty = true;
    }
    await this.prune(listed);
    let lag = 0;
    for (const [file, bytes] of this.lag) {
      if (listed.has(file)) lag += bytes;
      else this.lag.delete(file);
    }
    this.counters.lagBytes = lag;
    await this.checkpoint({ due: true });
    return processed;
  }

  private async sweepFile(
    file: string,
    profile: string,
    firstScan: boolean,
  ): Promise<number> {
    // the eod distiller's transcripts (subagents included): no offset, no read
    if (isSelfCaptureSession({ transcriptPath: file })) return 0;
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      return 0; // deleted between listing and stat
    }
    if (this.state.offsets[file] === undefined) {
      // Pre-existing files (first scan ever) start at EOF: no backfill.
      this.state.offsets[file] = this.readAt[file] = firstScan ? size : 0;
      this.dirty = true;
      if (firstScan) return 0;
    }
    let offset = this.readAt[file] ?? this.state.offsets[file];
    this.lag.set(file, Math.max(0, size - offset));
    // nothing new, or the writer is full or paused (read on a later sweep)
    if (size <= offset || this.writer.pending >= this.highWater || this.writer.paused) {
      return 0;
    }
    let count = 0;
    const fh = await open(file, "r");
    try {
      while (offset < size && this.writer.pending < this.highWater) {
        const { text, next } = await this.readLines(fh, offset, size);
        if (next === offset) break; // partial trailing line: next sweep
        if (text) count += this.ingestLines(text, profile);
        offset = this.readAt[file] = next;
        this.lag.set(file, size - offset);
        const windows = this.unconfirmed.get(file) ?? [];
        windows.push({ offset, mark: this.writer.mark() });
        this.unconfirmed.set(file, windows);
      }
    } finally {
      await fh.close();
    }
    return count;
  }

  /**
   * Complete lines from `offset`: one window cut at its last newline, or a
   * single line longer than the window. `next === offset` means only a
   * partial line is available yet.
   */
  private async readLines(
    fh: FileHandle,
    offset: number,
    size: number,
  ): Promise<{ text: string; next: number }> {
    const len = Math.min(this.windowBytes, size - offset);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, offset);
    const nl = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (nl >= 0) return { text: buf.toString("utf8", 0, nl), next: offset + nl + 1 };
    if (offset + bytesRead >= size) return { text: "", next: offset };

    const end = await this.findNewline(fh, offset + bytesRead, size);
    if (end < 0) return { text: "", next: offset };
    if (end - offset > this.maxLineBytes) {
      this.counters.linesSkipped++;
      console.error(`[tailer] skipped a ${end - offset}-byte line (over ${this.maxLineBytes})`);
      return { text: "", next: end + 1 };
    }
    const line = Buffer.allocUnsafe(end - offset);
    await fh.read(line, 0, line.length, offset);
    return { text: line.toString("utf8"), next: end + 1 };
  }

  /** byte position of the next newline at or after `from`, or -1 */
  private async findNewline(fh: FileHandle, from: number, size: number): Promise<number> {
    const buf = Buffer.allocUnsafe(Math.min(this.windowBytes, 1024 * 1024));
    for (let pos = from; pos < size; ) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (bytesRead === 0) break;
      const i = buf.subarray(0, bytesRead).indexOf(0x0a);
      if (i >= 0) return pos + i;
      pos += bytesRead;
    }
    return -1;
  }

  /** Parse complete lines and queue their rows; returns lines processed. */
  private ingestLines(complete: string, profile: string): number {
    const cfg = this.getConfig();
    let count = 0;
    for (const line of complete.split("\n")) {
      if (!line.trim()) continue;
      this.counters.linesParsed++;
      const { messages, meta } = parseTranscriptLine(line);
      count++;
      // a lazyobserver run filed under another project slug
      if (isSelfCaptureSession({ cwd: meta?.cwd })) continue;
      // a typed prompt naming one ticket attributes a session whose branch has none
      for (const m of messages) {
        if (m.role === "user" && meta) this.attributor.notePrompt(meta.sessionId, m.text);
      }
      // worktrees and subdirectories count as their main repo
      const at = meta
        ? this.attributor.resolve(cfg, { sessionId: meta.sessionId, cwd: meta.cwd, branch: meta.gitBranch })
        : null;
      const repo = at?.repo ?? "";
      const workspace = at?.workspace ?? "";

      if (meta && at) {
        this.writer.touchSession({
          id: meta.sessionId,
          started_at: meta.ts,
          ended_at: meta.ts,
          repo,
          workspace,
          branch: at.branch,
          profile,
          surface: meta.surface ?? "",
          model: meta.model ?? "",
          ticket: at.ticket,
          ticket_source: at.ticket_source,
          step: at.step,
          repo_id: at.repo_id,
          usage: meta.usage
            ? {
                id: meta.usage.id,
                ts: meta.ts ?? Date.now(),
                in: meta.usage.input,
                out: meta.usage.output,
                cacheRead: meta.usage.cacheRead,
                cacheCreation: meta.usage.cacheCreation,
                model: meta.model,
              }
            : undefined,
        });
      }

      const redactionOn = cfg.settings.redaction.enabled;
      for (const m of messages) {
        // queued mid-turn prompts fire no hook — synthesize their prompt event
        // so the timeline and user-prompt counts stay complete
        if (m.queuedPrompt && m.blockIx === 0) {
          const text = redactionOn ? redactSecrets(m.text).text : m.text;
          this.writer.queueEvent({
            id: `att-${m.uuid}`,
            ts: m.ts,
            session_id: m.sessionId,
            surface: meta?.surface ?? "",
            actor: "user",
            kind: "prompt",
            repo,
            workspace,
            branch: at?.branch ?? "",
            task_id: "",
            payload: JSON.stringify({ prompt: text.slice(0, 6000), queued: true }),
            tokens_in: 0,
            tokens_out: 0,
            cost_usd: 0,
            ticket: at?.ticket ?? "",
            step: at?.step ?? "",
            repo_id: at?.repo_id ?? "",
            refs: "",
          });
        }
        for (const chunk of chunkText(m.text)) {
          this.writer.queueMessage({
            id: `${m.uuid}#${m.blockIx}#${chunk.seq}`,
            session_id: m.sessionId,
            ts: m.ts,
            role: m.role,
            seq: chunk.seq,
            content: redactionOn ? redactSecrets(chunk.text).text : chunk.text,
            repo,
            profile,
            branch: at?.branch ?? "",
            ticket: at?.ticket ?? "",
          });
          this.counters.messagesQueued++;
        }
      }
    }
    return count;
  }
}
