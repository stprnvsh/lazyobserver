/**
 * Requirements encoded here (schema upgrade for ticket attribution):
 *  - events gain ticket, step, repo_id and refs; sessions gain ticket,
 *    tickets, step, repo_id and ticket_source; messages gain branch and
 *    ticket;
 *  - migrate() adds only what a table lacks, keeps every existing row and
 *    value, and is idempotent;
 *  - tables written by the old schema still accept old-shape rows after the
 *    upgrade (a rollback to the previous build keeps working).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Field, Float64, Schema, Utf8 } from "apache-arrow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Store, TABLES } from "../src/store/index.js";
import { TABLE_SCHEMAS } from "../src/store/schemas.js";

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-migrate-"));
  store = await Store.open(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const cols = async (t: string): Promise<string[]> =>
  (await (await store.table(t as never)).schema()).fields.map((f) => f.name);

describe("schema", () => {
  it("declares the attribution columns", () => {
    const names = (t: string) => TABLE_SCHEMAS[t as never].fields.map((f: Field) => f.name);
    expect(names(TABLES.events)).toEqual(expect.arrayContaining(["branch", "ticket", "step", "repo_id", "refs"]));
    expect(names(TABLES.sessions)).toEqual(expect.arrayContaining(["ticket", "tickets", "step", "repo_id", "ticket_source"]));
    expect(names(TABLES.messages)).toEqual(expect.arrayContaining(["branch", "ticket"]));
  });
});

describe("migrate", () => {
  it("adds missing columns to an old table, keeps rows, and is idempotent", async () => {
    const old = new Schema([new Field("id", new Utf8(), true), new Field("ts", new Float64(), true), new Field("kind", new Utf8(), true)]);
    const t = await store.db.createEmptyTable(TABLES.events, old);
    await t.add([{ id: "e1", ts: 5, kind: "prompt" }]);
    await store.ensureTables();

    const added = await store.migrate();
    expect(added[TABLES.events]).toEqual(expect.arrayContaining(["ticket", "step", "repo_id", "refs", "branch"]));
    expect(await cols(TABLES.events)).toEqual(expect.arrayContaining(["ticket", "refs"]));
    const [row] = await (await store.table(TABLES.events)).query().toArray();
    expect(row).toMatchObject({ id: "e1", ts: 5, kind: "prompt", ticket: null });

    expect(await store.migrate()).toEqual({});
    // old-shape writes still work (rollback safety)
    await (await store.table(TABLES.events)).mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([{ id: "e2", ts: 6, kind: "stop" }]);
    expect(await (await store.table(TABLES.events)).countRows()).toBe(2);
  });
});
