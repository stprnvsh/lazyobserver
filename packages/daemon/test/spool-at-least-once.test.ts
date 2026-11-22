/**
 * Requirements encoded here:
 *  - A spool file is deleted only after the rows it produced are committed
 *    (or parked). It used to be deleted after flush() returned, even when
 *    that flush had committed nothing: the timer flush could take the
 *    spool's rows and fail, the spool's own flush then saw an empty queue
 *    and deleted the files.
 *  - mem-*.json files carrying events follow the same rule (they used to be
 *    deleted right after queueing).
 *  - A file whose rows are still in flight is not queued a second time.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Writer } from "../src/ingest/writer.js";
import { queueMemWrite } from "../src/memwrite.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let spool: string;
let clock = 0;
const now = (): number => clock;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

async function hookEvent(name: string): Promise<void> {
  const payload = { hook_event_name: "Stop", session_id: "s-spool" };
  await writeFile(
    path.join(spool, name),
    `${JSON.stringify(payload)}\n${JSON.stringify({ _lzo: { ts: 1000 } })}\n`,
  );
}

const spoolFiles = async (): Promise<string[]> =>
  (await readdir(spool)).filter((f) => !f.startsWith("."));

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-spool-alo-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  spool = path.join(tmp, "spool");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

beforeEach(async () => {
  rmSync(spool, { recursive: true, force: true });
  await mkdir(spool, { recursive: true });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("spool deletes files only after their rows commit", () => {
  it("keeps files through a failed commit and deletes them once the rows land", async () => {
    const fake = new FakeStore(1);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    await hookEvent("evt-k1.json");
    fake.failNext("mergeInsert:events");

    await processSpoolOnce(writer);
    expect(await spoolFiles()).toEqual(["evt-k1.json"]);
    expect(fake.rows("events")).toHaveLength(0);

    await processSpoolOnce(writer); // still backing off: not queued twice
    expect(writer.pending).toBe(1); // the event (its session row committed)

    clock += 60_000;
    await processSpoolOnce(writer);
    expect(fake.rows("events").map((r) => r.id)).toEqual(["k1"]);
    expect(await spoolFiles()).toEqual([]);
  });

  it("survives the timer flush taking the spool's rows and failing", async () => {
    const fake = new FakeStore(5);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    await hookEvent("evt-k2.json");
    await hookEvent("evt-k3.json");
    fake.failNext("mergeInsert:events");

    await Promise.all([processSpoolOnce(writer), writer.flush()]);
    expect(await spoolFiles()).toEqual(["evt-k2.json", "evt-k3.json"]);

    clock += 60_000;
    await processSpoolOnce(writer);
    expect(fake.rows("events").map((r) => r.id).sort()).toEqual(["k2", "k3"]);
    expect(await spoolFiles()).toEqual([]);
  });

  it("keeps a mem-spool event file until its event commits", async () => {
    const fake = new FakeStore(1);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    await queueMemWrite({
      table: "events",
      row: { id: "att-1", ts: 1, session_id: "s", kind: "prompt", payload: "{}" },
    });
    fake.failNext("mergeInsert:events");

    await processSpoolOnce(writer);
    expect((await spoolFiles()).filter((f) => f.startsWith("mem-"))).toHaveLength(1);

    clock += 60_000;
    await processSpoolOnce(writer);
    expect(fake.rows("events").map((r) => r.id)).toEqual(["att-1"]);
    expect(await spoolFiles()).toEqual([]);
  });
});
