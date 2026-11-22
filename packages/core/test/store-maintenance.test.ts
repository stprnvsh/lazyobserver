/**
 * Requirements encoded here:
 *  - optimizeChanged() optimizes only tables whose version moved since the
 *    versions it returned last time. optimize() on an indexed table writes a
 *    new version (and a new _indices dir) even with no writes: untouched
 *    tables (decisions 4 rows, memory_chunks 0 rows) grew 80,814 empty
 *    index dirs that way.
 *  - A table seen for the first time is recorded, not optimized.
 *  - ensureFtsIndexes() creates only the FTS indexes listIndices() lacks and
 *    never rebuilds a working one (createFtsIndexes(replace: true)
 *    re-indexed whole tables on every daemon restart).
 *  - It skips empty tables and rebuilds an index that was built on an empty
 *    table once rows arrive: LanceDB 0.21 hides rows added after such an
 *    index from full-text search until an optimize.
 *  - Rows added after a (non-empty) FTS index exists are found before any
 *    optimize, which is why compaction can wait for the nightly pass.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EMBEDDING_DIMENSIONS } from "../src/embeddings.js";
import { Store, TABLES } from "../src/store/index.js";

let tmp: string;
let store: Store;

const version = async (t: string): Promise<number> => (await store.table(t as never)).version();
const indexDirs = (t: string): number => {
  const dir = path.join(tmp, "db", `${t}.lance`, "_indices");
  return existsSync(dir) ? readdirSync(dir).length : 0;
};

async function addMessage(id: string, content: string): Promise<void> {
  await (await store.table(TABLES.messages)).add([
    {
      id, session_id: "s", ts: 1, role: "user", seq: 0, content, repo: "", profile: "",
      vector: new Array(EMBEDDING_DIMENSIONS).fill(0.1),
    },
  ]);
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-maint-"));
  store = await Store.open(path.join(tmp, "db"));
  await store.ensureTables();
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("FTS creation", () => {
  it("creates a missing FTS index once a table has rows, and never rebuilds it", async () => {
    expect(await store.ensureFtsIndexes()).toEqual([]); // every table is empty
    await addMessage("first", "the first message");
    expect(await store.ensureFtsIndexes()).toEqual(["messages.content"]);

    const before = await version(TABLES.messages);
    expect(await store.ensureFtsIndexes()).toEqual([]);
    expect(await version(TABLES.messages)).toBe(before);
  });

  it("rebuilds an index that was built on an empty table once rows arrive", async () => {
    const tbl = await store.table(TABLES.decisions);
    for (const col of ["context", "choice", "rationale"]) {
      await tbl.createIndex(col, { config: lancedb.Index.fts() });
    }
    await tbl.add([
      {
        id: "d1", date: "", session_id: "", repo: "", context: "NEBULA4410 choice", options: "[]",
        choice: "", rationale: "", proposed_by: "", decided_by: "", links: "{}",
        vector: new Array(EMBEDDING_DIMENSIONS).fill(0.1),
      },
    ]);
    const search = async (): Promise<unknown[]> =>
      (await store.table(TABLES.decisions)).query().fullTextSearch("NEBULA4410").toArray();
    expect(await search()).toHaveLength(0); // the LanceDB behaviour this works around

    expect(await store.ensureFtsIndexes()).toEqual([
      "decisions.context",
      "decisions.choice",
      "decisions.rationale",
    ]);
    expect(await search()).toHaveLength(1);
    expect(await store.ensureFtsIndexes()).toEqual([]);
  });

  it("finds rows added after the index before any optimize", async () => {
    await addMessage("late", "QUASAR7731 arrives after the index");
    const hits = await (await store.table(TABLES.messages))
      .query()
      .fullTextSearch("QUASAR7731")
      .toArray();
    expect(hits.map((h) => h.id)).toContain("late");
  });
});

describe("optimizeChanged", () => {
  it("records unseen tables without optimizing them", async () => {
    const before = await version(TABLES.messages);
    const { optimized } = await store.optimizeChanged({});
    expect(optimized).toEqual([]);
    expect(await version(TABLES.messages)).toBe(before);
  });

  it("optimizes a written table once; a second pass with no writes changes nothing", async () => {
    let { versions } = await store.optimizeChanged({});
    const chunksVersion = await version(TABLES.memoryChunks);
    const chunksDirs = indexDirs(TABLES.memoryChunks);

    await addMessage("m-new", "fresh row");
    let optimized: string[];
    ({ versions, optimized } = await store.optimizeChanged(versions));
    expect(optimized).toEqual([TABLES.messages]);

    const settled = await version(TABLES.messages);
    ({ versions, optimized } = await store.optimizeChanged(versions));
    expect(optimized).toEqual([]);
    expect(await version(TABLES.messages)).toBe(settled);

    // an untouched indexed table never gets a new version or index dir
    expect(await version(TABLES.memoryChunks)).toBe(chunksVersion);
    expect(indexDirs(TABLES.memoryChunks)).toBe(chunksDirs);
  });
});
