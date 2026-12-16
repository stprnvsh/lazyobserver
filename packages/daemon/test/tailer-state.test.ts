/**
 * Requirements encoded here:
 *  - transcript-state.json is written only when it changed. It used to be
 *    rewritten on every 3 s sweep (435 KB each time, ~12.5 GB a day).
 *  - Entries for transcripts that no longer exist are pruned (the live file
 *    holds 1,385 entries for deleted files).
 *  - Pruning is decided by stat(), not by the listing: a root that is not
 *    listed (removed profile, unreadable dir) keeps its offsets, otherwise
 *    its files would later be re-read from byte 0.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { loadConfig, type Config } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let cfg: Config;
let stateFile: string;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.2));

function line(uuid: string): string {
  return (
    JSON.stringify({
      type: "user",
      uuid,
      sessionId: "sess-state",
      timestamp: "2026-07-10T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: uuid }] },
    }) + "\n"
  );
}

const root = (name: string): { profile: string; dir: string } => ({
  profile: name,
  dir: path.join(tmp, name, "projects"),
});

async function tailer(roots: { profile: string; dir: string }[]): Promise<[TranscriptTailer, Writer]> {
  const writer = new Writer(new FakeStore(0).asStore(), fakeEmbed);
  const t = new TranscriptTailer(roots, writer, () => cfg, { minSaveIntervalMs: 0 }); // every sweep saves here
  await t.loadState();
  return [t, writer];
}

const offsets = async (): Promise<Record<string, number>> =>
  JSON.parse(await readFile(stateFile, "utf8")).offsets;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-tailstate-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  stateFile = path.join(tmp, "transcript-state.json");
  cfg = await loadConfig();
});

beforeEach(async () => {
  rmSync(stateFile, { force: true });
  for (const name of ["a", "b"]) {
    rmSync(path.join(tmp, name), { recursive: true, force: true });
    await mkdir(root(name).dir, { recursive: true });
  }
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("transcript state hygiene", () => {
  it("an idle sweep writes nothing", async () => {
    const [t, writer] = await tailer([root("a")]);
    await t.sweep(); // first scan
    await writeFile(path.join(root("a").dir, "s.jsonl"), line("u-1"));
    await t.sweep();
    await writer.flush();
    await t.sweep(); // promotes the offset: a real change
    expect(existsSync(stateFile)).toBe(true);

    await unlink(stateFile);
    await t.sweep(); // nothing new
    await t.sweep();
    expect(existsSync(stateFile)).toBe(false);
  });

  it("prunes entries for transcripts that were deleted", async () => {
    const [t] = await tailer([root("a")]);
    const gone = path.join(root("a").dir, "gone.jsonl");
    await writeFile(gone, line("u-2"));
    await t.sweep(); // first scan records it at EOF
    expect(Object.keys(await offsets())).toContain(gone);

    await unlink(gone);
    await t.sweep();
    expect(Object.keys(await offsets())).not.toContain(gone);
  });

  it("keeps entries of files that still exist but were not listed", async () => {
    const kept = path.join(root("b").dir, "kept.jsonl");
    await writeFile(kept, line("u-3"));
    const [both] = await tailer([root("a"), root("b")]);
    await both.sweep();

    const [onlyA] = await tailer([root("a")]); // profile b removed from config
    await writeFile(path.join(root("a").dir, "new.jsonl"), line("u-4"));
    await onlyA.sweep();
    expect(Object.keys(await offsets())).toContain(kept);
  });
});

describe("state write debounce", () => {
  it("a sweep saves the state at most once per minSaveIntervalMs; checkpoint() always saves", async () => {
    // transcript-state.json (296 KB live) was rewritten on every confirmed
    // window, about every 30 s while working: ~35 MB an hour
    const dir = path.join(tmp, "debounce");
    await mkdir(path.join(dir, "p"), { recursive: true });
    let clock = 1_000_000;
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = new TranscriptTailer([{ profile: "work", dir }], writer, () => cfg, {
      minSaveIntervalMs: 120_000,
      now: () => clock,
    });
    await tailer.loadState();
    await tailer.sweep(); // first scan: saved
    const file = path.join(dir, "p", "t.jsonl");
    let saves = 0;
    const orig = tailer.saveState.bind(tailer);
    tailer.saveState = async () => {
      saves++;
      await orig();
    };
    for (let i = 0; i < 5; i++) {
      await writeFile(file, line(`d${i}`), { flag: "a" });
      clock += 30_000;
      await tailer.sweep();
      await writer.flush();
      await tailer.sweep();
    }
    expect(saves).toBe(1); // at 120 s, the first due save
    await tailer.checkpoint();
    expect(saves).toBe(2);
  });
});
