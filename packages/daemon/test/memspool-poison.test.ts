/**
 * Requirements encoded here: a mem-*.json file that keeps failing (a bad
 * row, a table it cannot write) was retried every 2 s forever, re-embedded
 * each time, with the error swallowed. After 5 failed attempts it moves to
 * $LAZYOBSERVER_HOME/parked/ with one logged error; unparsable files park
 * at once. Other files keep flowing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0.3));

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-memspool-poison-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("poison mem files", () => {
  it("park after 5 failed attempts; unparsable ones at once", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), embed);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fake.failNext(`mergeInsert:${TABLES.decisions}`, 100);
    const spool = path.join(tmp, "spool");
    await writeFile(path.join(spool, "mem-1-bad.json"), JSON.stringify({ table: TABLES.decisions, row: { id: "d1", context: "c" } }));
    await writeFile(path.join(spool, "mem-2-junk.json"), "{not json");
    for (let i = 0; i < 6; i++) await processSpoolOnce(writer);
    expect(await readdir(spool)).toEqual([]);
    expect((await readdir(path.join(tmp, "parked"))).sort()).toEqual(["mem-1-bad.json", "mem-2-junk.json"]);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("parked mem-1-bad.json"))).toHaveLength(1);
    errors.mockRestore();
  });
});
