/**
 * Requirements encoded here:
 *  - At-least-once: a transcript offset is persisted only after the flush
 *    holding that window's rows commits. The tailer used to advance and save
 *    offsets every sweep before any commit, so a failed flush (or a crash)
 *    lost the lines for good: many transcripts have 0 captured chunks.
 *  - After a restart the unconfirmed lines are read again; deterministic row
 *    ids make the re-read harmless (no duplicate rows).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig, Store, TABLES, type Config } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";

let tmp: string;
let projects: string;
let cfg: Config;
let store: Store;
let clock = 0;
const now = (): number => clock;

const okEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.2));
const failingEmbed = async (): Promise<number[][]> => {
  throw new Error("embedder down");
};

function line(uuid: string, text: string): string {
  return (
    JSON.stringify({
      type: "user",
      uuid,
      sessionId: "sess-alo",
      cwd: "/Users/x/repo",
      timestamp: "2026-07-10T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    }) + "\n"
  );
}

const roots = (): { profile: string; dir: string }[] => [
  { profile: "work", dir: path.join(tmp, "projects") },
];

async function start(writer: Writer): Promise<TranscriptTailer> {
  const tailer = new TranscriptTailer(roots(), writer, () => cfg, { minSaveIntervalMs: 0 }); // every sweep saves here
  await tailer.loadState();
  return tailer;
}

async function savedOffset(file: string): Promise<number | undefined> {
  const state = JSON.parse(await readFile(path.join(tmp, "transcript-state.json"), "utf8"));
  return state.offsets[file];
}

async function messageIds(): Promise<string[]> {
  const rows = await (await store.table(TABLES.messages))
    .query()
    .where("session_id = 'sess-alo'")
    .toArray();
  return rows.map((r) => String(r.id)).sort();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-tail-alo-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  cfg = await loadConfig();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

beforeEach(async () => {
  rmSync(path.join(tmp, "projects"), { recursive: true, force: true });
  rmSync(path.join(tmp, "transcript-state.json"), { force: true });
  rmSync(path.join(tmp, "db"), { recursive: true, force: true });
  projects = path.join(tmp, "projects", "-Users-x-repo");
  await mkdir(projects, { recursive: true });
  store = await Store.open();
  await store.ensureTables();
  await (await start(new Writer(store, okEmbed))).sweep(); // first scan
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailer at-least-once", () => {
  it("keeps the saved offset until the flush with those rows commits", async () => {
    const writer = new Writer(store, okEmbed, { now });
    const tailer = await start(writer);
    const file = path.join(projects, "t1.jsonl");
    await writeFile(file, line("a-1", "first") + line("a-2", "second"));

    expect(await tailer.sweep()).toBe(2);
    expect(await savedOffset(file)).toBe(0); // read, not yet committed

    await writer.flush();
    await tailer.sweep();
    expect(await savedOffset(file)).toBe((await readFile(file)).length);
  });

  it("re-reads lines after a failed flush and a restart, without duplicates", async () => {
    const file = path.join(projects, "t2.jsonl");
    await writeFile(file, line("b-1", "committed before the failure"));
    let writer = new Writer(store, okEmbed, { now });
    let tailer = await start(writer);
    await tailer.sweep();
    await writer.flush();
    await tailer.checkpoint(); // b-1 confirmed

    // the next flush fails, then the daemon dies
    writer = new Writer(store, failingEmbed, { now });
    tailer = await start(writer);
    await appendFile(file, line("b-2", "lost before") + line("b-3", "also lost before"));
    expect(await tailer.sweep()).toBe(2);
    await writer.flush();
    await tailer.sweep();

    // restart
    writer = new Writer(store, okEmbed, { now });
    tailer = await start(writer);
    expect(await tailer.sweep()).toBe(2);
    await writer.flush();
    expect(await messageIds()).toEqual(["b-1#0#0", "b-2#0#0", "b-3#0#0"]);
  });

  it("a crash after the commit but before the checkpoint re-reads harmlessly", async () => {
    const file = path.join(projects, "t3.jsonl");
    let writer = new Writer(store, okEmbed, { now });
    let tailer = await start(writer);
    await writeFile(file, line("c-1", "one") + line("c-2", "two"));
    await tailer.sweep();
    await writer.flush(); // committed; the offset is not saved yet

    writer = new Writer(store, okEmbed, { now });
    tailer = await start(writer);
    expect(await tailer.sweep()).toBe(2); // read again
    await writer.flush();
    expect(await messageIds()).toEqual(["c-1#0#0", "c-2#0#0"]);
  });
});
