/**
 * Requirements encoded here:
 *  - Every daemon log line carries a timestamp, including console.* output
 *    once the daemon log is installed.
 *  - Identical errors repeat as one count line (count + first/last time)
 *    instead of a stack trace each time: the live log holds 32 MB of mostly
 *    repeated traces. Errors that differ only in numbers (versions, offsets)
 *    count as identical.
 *  - daemon.log rotates at 10 MB keeping 3 old files. It is copied, then
 *    truncated in place: launchd and `lzo daemon start` open it O_APPEND as
 *    the daemon's stdout/stderr, so a rename would leave them writing to the
 *    rotated file.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DaemonLog, installDaemonLog, rotateLog } from "../src/log.js";

let tmp: string;
let clock: Date;
const lines: string[] = [];
const now = (): Date => new Date(clock);
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

function freshLog(): DaemonLog {
  lines.length = 0;
  clock = new Date("2026-11-22T10:00:00.000Z");
  return new DaemonLog({ write: (l) => lines.push(l), now });
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-log-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("DaemonLog", () => {
  it("timestamps every line", () => {
    const log = freshLog();
    log.info("[daemon] started");
    log.error("[daemon] failed", new Error("boom"));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatch(TS);
    expect(lines[1]).toContain("Error: boom");
  });

  it("routes console output through the log once installed", () => {
    const log = freshLog();
    const restore = installDaemonLog(log);
    try {
      console.log("[daemon] via console", 42);
      console.error("[writer] via console.error");
    } finally {
      restore();
    }
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(TS);
    expect(lines[0]).toContain("[daemon] via console 42");
  });

  it("collapses repeated identical errors into one count line", () => {
    const log = freshLog();
    for (let i = 0; i < 100; i++) {
      log.error(`[writer] events: commit failed (attempt ${i % 5}):`, new Error(`conflict at version ${147_000 + i}`));
      clock = new Date(clock.getTime() + 1_000);
    }
    log.error("[tailer] something else", new Error("other"));
    expect(lines).toHaveLength(2); // first occurrence + the different error

    log.flushRepeats();
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(TS);
    expect(lines[2]).toContain("repeated 99x");
    expect(lines[2]).toContain("first 2026-11-22T10:00:00.000Z");
    expect(lines[2]).toContain("last 2026-11-22T10:01:39.000Z");

    log.flushRepeats(); // nothing new to report
    expect(lines).toHaveLength(3);
  });

  it("prints an error in full again once it has been quiet for an hour", () => {
    const log = freshLog();
    log.error("[daemon] flaky", new Error("x"));
    clock = new Date(clock.getTime() + 61 * 60_000);
    log.flushRepeats();
    log.error("[daemon] flaky", new Error("x"));
    expect(lines.filter((l) => l.includes("Error: x"))).toHaveLength(2);
  });
});

describe("rotateLog", () => {
  it("copies and truncates at the size limit, keeping 3 old files", async () => {
    const file = path.join(tmp, "daemon.log");
    for (let round = 1; round <= 4; round++) {
      await writeFile(file, `round ${round}\n`.padEnd(2_000, "x"));
      expect(await rotateLog(file, { maxBytes: 1_000, keep: 3 })).toBe(true);
      expect((await stat(file)).size).toBe(0);
    }
    const names = (await readdir(tmp)).filter((n) => n.startsWith("daemon.log")).sort();
    expect(names).toEqual(["daemon.log", "daemon.log.1", "daemon.log.2", "daemon.log.3"]);
    expect(await readFile(`${file}.1`, "utf8")).toMatch(/^round 4/);
    expect(await readFile(`${file}.3`, "utf8")).toMatch(/^round 2/);
  });

  it("leaves a small log alone", async () => {
    const file = path.join(tmp, "small.log");
    await writeFile(file, "short\n");
    expect(await rotateLog(file, { maxBytes: 1_000, keep: 3 })).toBe(false);
    expect(await readFile(file, "utf8")).toBe("short\n");
  });
});
