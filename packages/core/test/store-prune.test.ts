/**
 * Requirements encoded here (12-16 audit: events.lance was 1.7 GB, twice
 * its 0.9 GB of rows): when the nightly compaction prunes with
 * keepVersionsMs = 0, the copy compaction replaced goes at once. Pruning
 * versions older than 1 h kept the pre-compaction copy (its last version
 * was seconds old) until the next night.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "../src/store/index.js";

let tmp: string;
let store: Store;
const dataFiles = (): string[] => readdirSync(path.join(tmp, `${TABLES.events}.lance`, "data"));

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-prune-"));
  store = await Store.open(tmp);
  await store.ensureTables();
});
afterAll(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("optimizeChanged(seen, 0)", () => {
  it("leaves one version and none of the pre-compaction files", async () => {
    const { versions } = await store.optimizeChanged({});
    const tbl = await store.table(TABLES.events);
    for (let i = 0; i < 5; i++) {
      await tbl.add([{ id: `e${i}`, ts: i, session_id: "s", kind: "prompt", payload: "x".repeat(2000) }]);
    }
    const before = dataFiles();
    expect(before.length).toBe(5);
    const r = await store.optimizeChanged(versions, 0);
    expect(r.optimized).toContain(TABLES.events);
    expect((await tbl.listVersions()).length).toBe(1);
    expect(dataFiles().filter((f) => before.includes(f))).toEqual([]);
    expect(await tbl.countRows()).toBe(5);
  });
});
