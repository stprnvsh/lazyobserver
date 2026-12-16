/**
 * Requirements encoded here:
 *  - Compaction runs once a night: on the first tick at or after 03:00
 *    local (a laptop asleep at 03:00 catches up on wake), not hourly. The
 *    hourly optimize rewrote events (~569 MB) and messages (~187 MB) whole,
 *    about 18 GB of writes a day.
 *  - Only tables whose version moved since the last compaction are
 *    optimized (Store.optimizeChanged); the versions and the last compaction
 *    date survive restarts, so a restart neither re-runs tonight's pass nor
 *    forgets which tables are dirty.
 *  - Every tick creates FTS indexes that are missing; everything runs on
 *    the write lane.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { WriteLane } from "../src/ingest/lane.js";
import { Maintenance } from "../src/maintenance.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let clock: Date;
const now = (): Date => new Date(clock);
const at = (day: number, hour: number, minute = 0): Date => new Date(2026, 10, day, hour, minute);

async function started(fake: FakeStore): Promise<Maintenance> {
  const m = new Maintenance(fake.asStore(), new WriteLane(), { now });
  await m.load();
  return m;
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-maint-"));
  process.env.LAZYOBSERVER_HOME = tmp;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
});

describe("nightly maintenance", () => {
  it("compacts on the first tick at or after 03:00, once per night", async () => {
    const fake = new FakeStore(0);
    fake.versions = { events: 4 };
    clock = at(22, 1);
    const m = await started(fake);
    const compactions = (): number => fake.optimizeCalls.length - 1; // minus load's baseline

    for (const [day, hour, minute] of [[22, 2, 59], [22, 3, 0], [22, 3, 10], [23, 2, 0], [23, 5, 30]]) {
      clock = at(day, hour, minute);
      await m.tick();
    }
    expect(compactions()).toBe(2); // 22nd 03:00 and 23rd 05:30 (asleep at 03:00)
    expect(fake.optimizeCalls[1]).toEqual({ events: 4 }); // dirty check against the baseline
  });

  it("prunes the versions the compaction replaced at once (keepVersionsMs 0)", async () => {
    // pruning versions older than 1 h kept the pre-compaction copy until the
    // next night: events.lance held 2x its rows (store-prune.test)
    const fake = new FakeStore(0);
    fake.versions = { events: 4 };
    clock = at(22, 1);
    const m = await started(fake);
    clock = at(22, 3, 5);
    await m.tick();
    expect(fake.optimizeKeep.at(-1)).toBe(0);
  });

  it("a first start after 03:00 waits for the next night", async () => {
    const fake = new FakeStore(0);
    clock = at(22, 14);
    const m = await started(fake);
    for (const hour of [14, 23]) {
      clock = at(22, hour);
      await m.tick();
    }
    expect(fake.optimizeCalls).toHaveLength(1); // only load's baseline
    clock = at(23, 3);
    await m.tick();
    expect(fake.optimizeCalls).toHaveLength(2);
  });

  it("keeps the last compaction date and versions across restarts", async () => {
    const fake = new FakeStore(0);
    clock = at(22, 1);
    const first = await started(fake);
    fake.versions = { events: 7 }; // what the compaction leaves behind
    clock = at(22, 3);
    await first.tick();

    fake.versions = { events: 9, decisions: 2 }; // later writes, then a restart
    clock = at(22, 9);
    const second = await started(fake);
    await second.tick();
    expect(fake.optimizeCalls).toHaveLength(3); // no second pass tonight
    clock = at(23, 3);
    await second.tick();
    expect(fake.optimizeCalls[3]).toEqual({ events: 7, decisions: 2 });
  });

  it("a restart before the first compaction keeps the original baseline", async () => {
    const fake = new FakeStore(0);
    fake.versions = { events: 4 };
    clock = at(22, 1);
    await started(fake);
    fake.versions = { events: 9 }; // written, then restarted before 03:00
    clock = at(22, 2);
    const m = await started(fake);
    clock = at(22, 3);
    await m.tick();
    expect(fake.optimizeCalls.at(-1)).toEqual({ events: 4 }); // still dirty
  });

  it("a daemon stopped through a night compacts on its next tick", async () => {
    const fake = new FakeStore(0);
    clock = at(20, 1);
    const before = await started(fake);
    clock = at(20, 3);
    await before.tick(); // compacted on the 20th, then stopped
    clock = at(22, 14);
    const after = await started(fake);
    await after.tick();
    expect(fake.optimizeCalls).toHaveLength(4); // 2 baselines + 20th + now
  });

  it("creates missing FTS indexes on every tick", async () => {
    const fake = new FakeStore(0);
    clock = at(22, 10);
    const m = await started(fake);
    await m.tick();
    await m.tick();
    expect(fake.ops.filter((o) => o === "ensureFtsIndexes")).toHaveLength(2);
  });
});
