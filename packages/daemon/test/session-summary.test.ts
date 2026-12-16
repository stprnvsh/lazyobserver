/**
 * Requirements encoded here (per-session summaries; 0 of 1,952 sessions
 * had one): a mem-*.json {table: "sessions", row: {id, summary}} (queued by
 * eod) sets the session's summary and its embedding; later activity in the
 * session, or a restart, does not erase it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { queueMemWrite } from "../src/memwrite.js";
import { processSpoolOnce } from "../src/spool.js";

let tmp: string;
let store: Store;
const embed = async (t: string[]): Promise<number[][]> => t.map((x) => new Array(384).fill(x.length % 7 === 0 ? 0.7 : 0.3));

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-summary-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
  store = await Store.open();
  await store.ensureTables();
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const row = async (id: string) => (await (await store.table(TABLES.sessions)).query().where(`id = '${id}'`).toArray())[0];

describe("session summaries", () => {
  it("are set from the spool and survive later touches and restarts", async () => {
    const a = new Writer(store, embed);
    a.touchSession({ id: "s1", started_at: 1, ended_at: 2, branch: "dev" });
    await a.flush();
    await queueMemWrite({ table: "sessions", row: { id: "s1", summary: "fixed the export view" } });
    await processSpoolOnce(a);
    expect(await row("s1")).toMatchObject({ summary: "fixed the export view", branch: "dev", started_at: 1 });
    expect(Array.from((await row("s1")).vector as Float32Array).some((x) => x !== 0)).toBe(true);
    a.touchSession({ id: "s1", ended_at: 5 });
    await a.flush();
    expect((await row("s1")).summary).toBe("fixed the export view");
    const b = new Writer(store, embed);
    b.touchSession({ id: "s1", ended_at: 9 });
    await b.flush();
    expect(await row("s1")).toMatchObject({ summary: "fixed the export view", ended_at: 9 });
  });
});
