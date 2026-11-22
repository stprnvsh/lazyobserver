/**
 * Requirements encoded here (daemon.state.json "health"):
 *  - last commit time per table (set on success only)
 *  - error counts by class over the last 24 h; a class is the log tag plus
 *    the error's code or name ("tailer:ERR_STRING_TOO_LONG"), and repeats
 *    the log collapses still count
 *  - tailer lag: bytes of tracked transcripts not read yet
 *  - spool backlog: evt-/mem- files waiting in the spool
 *  - free disk bytes on the volume holding LAZYOBSERVER_HOME
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { loadConfig } from "@lazyobserver/core";

import { freeDiskBytes } from "../src/health.js";
import { Writer, type EventRow } from "../src/ingest/writer.js";
import { DaemonLog } from "../src/log.js";
import { spoolBacklog } from "../src/spool.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let clock = 1_000_000;
const now = (): number => clock;
const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

function event(id: string): EventRow {
  return {
    id, ts: 1, session_id: "", surface: "", actor: "user", kind: "prompt", repo: "",
    workspace: "", branch: "", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0,
  };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-health-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("health", () => {
  it("records the last successful commit per table", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    writer.queueEvent(event("h1"));
    fake.failNext("mergeInsert:events");
    await writer.flush();
    expect(writer.lastCommit.events).toBeUndefined();

    clock += 60_000;
    await writer.flush();
    expect(writer.lastCommit.events).toBe(clock);
    await writer.upsertMemoryRow("decisions", { id: "d" }, "text");
    expect(writer.lastCommit.decisions).toBe(clock);
  });

  it("counts errors by class over the last 24 h, repeats included", () => {
    let at = new Date("2026-11-22T10:00:00Z");
    const log = new DaemonLog({ write: () => undefined, now: () => at });
    const tooLong = Object.assign(new Error("Cannot create a string longer"), { code: "ERR_STRING_TOO_LONG" });
    for (let i = 0; i < 3; i++) log.error("[tailer] /x.jsonl:", tooLong);
    log.error("[writer] events: commit failed:", new Error("conflict"));
    log.error("[daemon] plain message");
    expect(log.errorCounts()).toEqual({
      "tailer:ERR_STRING_TOO_LONG": 3,
      "writer:Error": 1,
      "daemon:message": 1,
    });

    at = new Date("2026-11-23T10:30:00Z"); // 24.5 h later
    log.error("[writer] events: commit failed:", new Error("conflict"));
    expect(log.errorCounts()).toEqual({ "writer:Error": 1 });
  });

  it("reports the transcript bytes not read yet", async () => {
    const dir = path.join(tmp, "projects");
    await mkdir(path.join(dir, "p"), { recursive: true });
    const writer = new Writer(new FakeStore(0).asStore(), fakeEmbed, { now });
    const cfg = await loadConfig();
    const tailer = new TranscriptTailer([{ profile: "w", dir }], writer, () => cfg, {
      windowBytes: 1024,
      highWater: 3,
    });
    await tailer.loadState();
    await tailer.sweep(); // first scan
    const line = (i: number): string =>
      JSON.stringify({
        type: "user", uuid: `l-${i}`, sessionId: "s", timestamp: "2026-11-22T10:00:00Z",
        message: { role: "user", content: [{ type: "text", text: `${i} ${"z".repeat(400)}` }] },
      }) + "\n";
    const body = Array.from({ length: 20 }, (_, i) => line(i)).join("");
    await writeFile(path.join(dir, "p", "lag.jsonl"), body);

    await tailer.sweep(); // stops at the high-water mark
    expect(tailer.counters.lagBytes).toBeGreaterThan(0);
    expect(tailer.counters.lagBytes).toBeLessThan(Buffer.byteLength(body));
    for (let i = 0; i < 20 && tailer.counters.lagBytes > 0; i++) {
      await writer.flush();
      await tailer.sweep();
    }
    expect(tailer.counters.lagBytes).toBe(0);
  });

  it("counts the spool files waiting", async () => {
    const spool = path.join(tmp, "spool-backlog");
    await mkdir(spool, { recursive: true });
    for (const name of ["evt-a.json", "evt-b.json", "mem-c.json", ".tmp.x", "other.txt"]) {
      await writeFile(path.join(spool, name), "{}");
    }
    expect(await spoolBacklog(spool)).toBe(3);
    expect(await spoolBacklog(path.join(tmp, "missing"))).toBe(0);
  });

  it("reports free disk bytes for the home volume (matches df)", async () => {
    const free = await freeDiskBytes(tmp);
    const df = execFileSync("df", ["-k", tmp], { encoding: "utf8" }).trim().split("\n")[1];
    const availBytes = Number(df.split(/\s+/)[3]) * 1024;
    expect(Number.isSafeInteger(free)).toBe(true);
    expect(Math.abs(free - availBytes) / availBytes).toBeLessThan(0.05);
  });
});
