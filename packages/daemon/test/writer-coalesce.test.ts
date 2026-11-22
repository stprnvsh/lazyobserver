/**
 * Requirements encoded here:
 *  - The flush timer commits once the oldest queued row has waited 30 s, or
 *    at once when a full batch (maxRowsPerFlush) is queued. Every commit is a
 *    new table version, and with compaction only nightly those versions pile
 *    up: measured on LanceDB 0.21, 2,000 small commits left 137 MB of
 *    manifests and slowed each commit to 130 ms, growing quadratically. The
 *    old 2 s cadence made ~437 events and ~611 sessions versions an hour.
 *  - flush() still commits at once (shutdown, tests).
 *  - In the daemon the spool sweep leaves flushing to the timer.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Writer, type EventRow } from "../src/ingest/writer.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let clock = 0;
const now = (): number => clock;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

function event(id: string): EventRow {
  return {
    id, ts: 1, session_id: "s", surface: "", actor: "user", kind: "prompt", repo: "",
    workspace: "", branch: "", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0,
  };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-coalesce-"));
  process.env.LAZYOBSERVER_HOME = tmp;
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("coalesced commits", () => {
  it("commits once the oldest queued row has waited 30 s", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    writer.queueEvent(event("c1"));
    clock += 29_999;
    writer.queueEvent(event("c2"));
    await writer.flushIfDue();
    expect(fake.ops).toEqual([]);
    clock += 1;
    await writer.flushIfDue();
    expect(fake.rows("events")).toHaveLength(2);
  });

  it("commits a full batch at once; leftovers wait a fresh interval", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now, maxRowsPerFlush: 5 });
    for (let i = 0; i < 7; i++) writer.queueEvent(event(`f${i}`));
    clock += 20_000;
    await writer.flushIfDue(); // full batch: commits 5 at once
    expect(fake.rows("events")).toHaveLength(5);
    clock += 15_000; // 35 s since queued, 15 s since that commit
    await writer.flushIfDue();
    expect(fake.rows("events")).toHaveLength(5);
    clock += 15_000;
    await writer.flushIfDue();
    expect(fake.rows("events")).toHaveLength(7);
  });

  it("the spool sweep can leave flushing to the timer", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    const spool = path.join(tmp, "spool");
    await mkdir(spool, { recursive: true });
    await writeFile(
      path.join(spool, "evt-t1.json"),
      `${JSON.stringify({ hook_event_name: "Stop", session_id: "s" })}\n`,
    );
    await processSpoolOnce(writer, { flush: false });
    expect(fake.ops).toEqual([]);
    expect(await readdir(spool)).toEqual(["evt-t1.json"]);

    clock += 30_000;
    await writer.flushIfDue();
    await processSpoolOnce(writer, { flush: false });
    expect(fake.rows("events").map((r) => r.id)).toEqual(["t1"]);
    expect(await readdir(spool)).toEqual([]);
  });
});
