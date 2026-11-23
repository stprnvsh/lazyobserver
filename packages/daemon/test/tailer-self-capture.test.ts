/**
 * Requirements encoded here:
 *  - Transcripts of lazyobserver's own runs (the eod distiller's
 *    `claude -p`, filed under the distill dir's project slug, subagent
 *    transcripts included) are never read: no rows and no offsets.
 *  - Lines whose cwd is inside the lazyobserver home are dropped wherever
 *    their transcript is filed.
 *  - Everyone else's transcripts are ingested as before.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { distillWorkDir, loadConfig, repoToSlug, TABLES, type Config } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let projects: string;
let cfg: Config;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.2));

function userLine(uuid: string, sessionId: string, cwd: string): string {
  const message = { role: "user", content: [{ type: "text", text: `prompt ${uuid}` }] };
  return (
    JSON.stringify({ type: "user", uuid, sessionId, cwd, timestamp: "2026-07-10T10:00:00.000Z", message }) +
    "\n"
  );
}

async function transcript(rel: string, content: string): Promise<string> {
  const file = path.join(projects, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

/** a tailer past its first scan, so new files are read from byte 0 */
async function startTailer(): Promise<{ tailer: TranscriptTailer; writer: Writer; store: FakeStore }> {
  const store = new FakeStore();
  const writer = new Writer(store.asStore(), fakeEmbed);
  const tailer = new TranscriptTailer([{ profile: "work", dir: projects }], writer, () => cfg);
  await tailer.loadState();
  await tailer.sweep();
  return { tailer, writer, store };
}

const savedOffsets = (): Record<string, number> =>
  JSON.parse(readFileSync(path.join(tmp, "transcript-state.json"), "utf8")).offsets;

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-tail-self-")));
  process.env.LAZYOBSERVER_HOME = tmp;
  projects = path.join(tmp, "projects");
  cfg = await loadConfig();
});

beforeEach(() => {
  rmSync(projects, { recursive: true, force: true });
  rmSync(path.join(tmp, "transcript-state.json"), { force: true });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailer skips lazyobserver's own runs", () => {
  it("never reads the distiller's transcripts, subagents included", async () => {
    const { tailer, writer, store } = await startTailer();
    const own = repoToSlug(distillWorkDir());
    const ownMain = await transcript(`${own}/s-own.jsonl`, userLine("u-own", "s-own", distillWorkDir()));
    const ownAgent = await transcript(
      `${own}/s-own/subagents/agent-1.jsonl`,
      userLine("u-agent", "s-own", distillWorkDir()),
    );
    const user = await transcript("-Users-x-repo/s-user.jsonl", userLine("u-user", "s-user", "/Users/x/repo"));

    expect(await tailer.sweep()).toBe(1);
    await writer.flush();
    await tailer.checkpoint();

    expect(store.rows(TABLES.messages).map((r) => r.id)).toEqual(["u-user#0#0"]);
    expect(store.rows(TABLES.sessions).map((r) => r.id)).toEqual(["s-user"]);
    const offsets = savedOffsets();
    expect(offsets[user]).toBeGreaterThan(0);
    expect(offsets).not.toHaveProperty([ownMain]);
    expect(offsets).not.toHaveProperty([ownAgent]);
  });

  it("drops lines whose cwd is in the lazyobserver home, wherever they are filed", async () => {
    const { tailer, writer, store } = await startTailer();
    await transcript("-Users-x-other/s-home.jsonl", userLine("u-home", "s-home", distillWorkDir()));
    await transcript("-Users-x-repo/s-user.jsonl", userLine("u-user", "s-user", "/Users/x/repo"));

    expect(await tailer.sweep()).toBe(2);
    await writer.flush();

    expect(store.rows(TABLES.messages).map((r) => r.id)).toEqual(["u-user#0#0"]);
    expect(store.rows(TABLES.sessions).map((r) => r.id)).toEqual(["s-user"]);
  });
});
