/**
 * Health numbers the daemon writes into daemon.state.json next to its
 * counters, for `lzo status` / `lzo doctor` and for a person reading it.
 */
import { statfs } from "node:fs/promises";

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
}

export async function freeDiskBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
}
