/**
 * Health numbers the daemon writes into daemon.state.json next to its
 * counters, for `lzo status` / `lzo doctor` and for a person reading it.
 */
import { statfs } from "node:fs/promises";

import type { Writer } from "./ingest/writer.js";

export interface DaemonHealth {
  /** table -> epoch ms of its last successful commit */
  lastCommit: Record<string, number>;
  /** "<log tag>:<error code or name>" -> errors over the last 24 h */
  errors24h: Record<string, number>;
  /** transcript bytes not read yet */
  tailerLagBytes: number;
  /** evt-/mem- files waiting in the spool */
  spoolBacklog: number;
  /** free bytes on the volume holding LAZYOBSERVER_HOME */
  freeDiskBytes: number;
  /** true while writes are paused for low disk */
  writesPaused: boolean;
  /** resident memory and V8 heap of the daemon process */
  rssBytes?: number;
  heapUsedBytes?: number;
  /** sessions the writer holds in memory */
  sessionsInMemory?: number;
  /** local date of the last nightly compaction ("" before the first) */
  lastCompaction?: string;
}

const GB = 1_000_000_000;

/**
 * Pauses the writer when free disk drops below 10 GB and resumes it above
 * 11 GB (hysteresis, so it does not flap); logs each change once. While
 * paused, spool files and transcript lines stay on disk unread.
 */
export class DiskGuard {
  private readonly freeBytes: (dir: string) => Promise<number>;

  constructor(
    private readonly writer: Writer,
    private readonly dir: string,
    opts: { freeBytes?: (dir: string) => Promise<number> } = {},
  ) {
    this.freeBytes = opts.freeBytes ?? freeDiskBytes;
  }

  /** Check free space, pause or resume writes; returns the free bytes. */
  async check(): Promise<number> {
    const free = await this.freeBytes(this.dir);
    const gb = (free / GB).toFixed(1);
    if (!this.writer.paused && free < 10 * GB) {
      this.writer.pause();
      console.error(`[daemon] free disk ${gb} GB is below 10 GB: writes paused`);
    } else if (this.writer.paused && free > 11 * GB) {
      this.writer.resume();
      console.log(`[daemon] free disk ${gb} GB: writes resumed`);
    }
    return free;
  }
}

export async function freeDiskBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
}
