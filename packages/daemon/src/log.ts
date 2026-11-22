/**
 * The daemon's log: every line timestamped, repeated errors collapsed, the
 * file rotated. The live log held 32 MB of mostly repeated stack traces with
 * no timestamps.
 *
 *  - error() prints an error in full the first time; identical errors (same
 *    text once digits are ignored, so changing versions or offsets still
 *    match) within the next hour are only counted, and flushRepeats() prints
 *    one "repeated Nx, first …, last …" line for them.
 *  - errorCounts() reports errors per class ("<tag>:<code or name>") over
 *    the last 24 h, repeats included, for the daemon's health state.
 *  - installDaemonLog() routes console.* through the log, so every module's
 *    output is timestamped too. Native crashes written straight to fd 2 are
 *    not.
 *  - rotateLog() copies daemon.log to daemon.log.1 (shifting older copies)
 *    and truncates it in place: launchd and `lzo daemon start` open it
 *    O_APPEND as the daemon's stdout/stderr, so a rename would leave both
 *    writing into the rotated file.
 */
import { copyFile, rename, stat, truncate } from "node:fs/promises";
import { format } from "node:util";

const REPEAT_WINDOW_MS = 60 * 60 * 1000;
const COUNT_WINDOW_MS = 24 * 60 * 60 * 1000;

interface Repeat {
  head: string;
  count: number;
  first: Date | undefined;
  last: Date;
}

export class DaemonLog {
  private readonly repeats = new Map<string, Repeat>();
  /** class -> minute bucket -> errors */
  private readonly counts = new Map<string, Map<number, number>>();
  private readonly write: (record: string) => void;
  private readonly now: () => Date;

  constructor(opts: { write?: (record: string) => void; now?: () => Date } = {}) {
    this.write = opts.write ?? ((record) => process.stderr.write(`${record}\n`));
    this.now = opts.now ?? (() => new Date());
  }

  info(...args: unknown[]): void {
    this.out(format(...args));
  }

  error(...args: unknown[]): void {
    const now = this.now();
    this.count(args, now);
    const key = args
      .map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a)))
      .join(" ")
      .replace(/\d+/g, "#");
    const seen = this.repeats.get(key);
    if (seen && now.getTime() - seen.last.getTime() < REPEAT_WINDOW_MS) {
      seen.count++;
      seen.first ??= now;
      seen.last = now;
      return;
    }
    if (seen) this.summarize(seen);
    const text = format(...args);
    this.repeats.set(key, { head: text.split("\n")[0], count: 0, first: now, last: now });
    this.out(text);
  }

  /** Errors per class over the last 24 h. */
  errorCounts(): Record<string, number> {
    const since = Math.floor((this.now().getTime() - COUNT_WINDOW_MS) / 60_000);
    const out: Record<string, number> = {};
    for (const [cls, buckets] of this.counts) {
      for (const minute of buckets.keys()) if (minute < since) buckets.delete(minute);
      if (buckets.size === 0) this.counts.delete(cls);
      else out[cls] = [...buckets.values()].reduce((a, b) => a + b, 0);
    }
    return out;
  }

  private count(args: unknown[], now: Date): void {
    const tag = /^\[([^\]]+)\]/.exec(typeof args[0] === "string" ? args[0] : "")?.[1];
    const err = args.find((a): a is Error & { code?: string } => a instanceof Error);
    const cls = `${tag ?? "untagged"}:${err ? (err.code ?? err.name) : "message"}`;
    const buckets = this.counts.get(cls) ?? new Map<number, number>();
    const minute = Math.floor(now.getTime() / 60_000);
    buckets.set(minute, (buckets.get(minute) ?? 0) + 1);
    this.counts.set(cls, buckets);
  }

  /** Print one count line per error repeated since the last call. */
  flushRepeats(): void {
    const now = this.now().getTime();
    for (const [key, r] of this.repeats) {
      this.summarize(r);
      if (now - r.last.getTime() >= REPEAT_WINDOW_MS) this.repeats.delete(key);
    }
  }

  private summarize(r: Repeat): void {
    if (r.count === 0) return;
    const first = (r.first ?? r.last).toISOString();
    this.out(`(repeated ${r.count}x, first ${first}, last ${r.last.toISOString()}) ${r.head}`);
    r.count = 0;
    r.first = undefined;
  }

  private out(text: string): void {
    const ts = this.now().toISOString();
    this.write(
      text
        .split("\n")
        .map((line) => `${ts} ${line}`)
        .join("\n"),
    );
  }
}

/** Route console.* through `log`; returns a function restoring the originals. */
export function installDaemonLog(log: DaemonLog): () => void {
  const saved = { ...console };
  console.log = console.info = console.debug = (...a: unknown[]) => log.info(...a);
  console.warn = console.error = (...a: unknown[]) => log.error(...a);
  return () => Object.assign(console, saved);
}

/** Copy-then-truncate rotation once `file` reaches `maxBytes`; keeps `keep` old files. */
export async function rotateLog(
  file: string,
  opts: { maxBytes?: number; keep?: number } = {},
): Promise<boolean> {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const keep = opts.keep ?? 3;
  try {
    if ((await stat(file)).size < maxBytes) return false;
  } catch {
    return false;
  }
  for (let i = keep - 1; i >= 1; i--) {
    await rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => undefined);
  }
  await copyFile(file, `${file}.1`);
  await truncate(file, 0);
  return true;
}
