/**
 * Requirements encoded here (search ranking, 12-16 eval: with equal-weight
 * RRF the right memory came first for 5-6 of 10 natural-language queries,
 * vector-only for 7):
 *  - for a natural-language question, keyword hits on common words do not
 *    push the semantically matching record off rank 1;
 *  - for an identifier (snake_case, CamelCase, codes, paths, quoted), an
 *    exact keyword hit still ranks first;
 *  - without a full-text index it degrades to vector search.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { looksLikeIdentifier, smartSearch } from "../src/store/search.js";
import { Store, TABLES } from "../src/store/index.js";

let dir: string;
let store: Store;
const axis = (i: number, lean = -1): number[] => {
  const v = new Array(384).fill(0);
  v[i] = lean >= 0 ? 0.9 : 1;
  if (lean >= 0) v[lean] = 0.436;
  return v;
};
const mem = (id: string, title: string, body: string, vector: number[]) => ({
  id, repo: "", scope: "global", kind: "gotcha", title, body, status: "active", supersedes: "", created_at: 1, updated_at: 1, source_session: "", vector,
});

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-smart-"));
  store = await Store.open(dir);
  await store.ensureTables();
  await (await store.table(TABLES.codebaseMemory)).add([
    mem("target", "Exports stream large files", "StreamingHttpResponse keeps memory flat for downloads over 1 GB", axis(0)),
    mem("noise1", "How do we do the thing", "how do we handle the the the how do we", axis(0, 5)),
    mem("noise2", "How we work", "how do we plan the sprint and how do we handle the board", axis(6)),
    mem("ident", "Job failure code", "the controller reports SUMOK8JobFailed when the pod is evicted", axis(2)),
    mem("near", "Pod evictions", "evicted pods are retried by the controller", axis(1)),
  ]);
  await store.createFtsIndexes();
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("smartSearch ranking", () => {
  it("keeps the semantic match first for a natural-language question", async () => {
    const r = await smartSearch(store, TABLES.codebaseMemory, { query: "how do we handle the big export downloads", vector: axis(0), k: 3 });
    expect(r.mode).toBe("hybrid");
    expect(r.rows[0].id).toBe("target");
  });

  it("puts an exact identifier hit first", async () => {
    const r = await smartSearch(store, TABLES.codebaseMemory, { query: "SUMOK8JobFailed", vector: axis(1), k: 3 });
    expect(r.rows[0].id).toBe("ident");
  });

  it("recognises identifiers", () => {
    for (const q of ["SUMOK8JobFailed", "GH_PAT", "apisim/views", "CU-86c1abc2d", "`lzo tag`", "ERR_STRING_TOO_LONG", "v0.21.3"]) {
      expect(looksLikeIdentifier(q), q).toBe(true);
    }
    for (const q of ["how do we handle exports", "why is production slow", "Docker restart"]) {
      expect(looksLikeIdentifier(q), q).toBe(false);
    }
  });
});
