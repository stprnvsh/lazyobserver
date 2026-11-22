/**
 * Requirements encoded here:
 *  - Writes pause when free disk drops below 10 GB and resume on their own
 *    once it is back above 11 GB (1 GB of hysteresis so the pause does not
 *    flap); each transition is logged once.
 *  - While paused nothing is written and nothing is lost: queued rows stay
 *    queued, memory upserts are refused (their spool file stays), the spool
 *    queues no new files and the tailer reads nothing, so the sources stay
 *    on disk until writes resume.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { loadConfig } from "@lazyobserver/core";

import { DiskGuard } from "../src/health.js";
import { Writer, type EventRow } from "../src/ingest/writer.js";
import { processSpoolOnce } from "../src/spool.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

const GB = 1_000_000_000;
let tmp: string;
const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

function event(id: string): EventRow {
  return {
    id, ts: 1, session_id: "", surface: "", actor: "user", kind: "prompt", repo: "",
    workspace: "", branch: "", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0,
  };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-disk-"));
  process.env.LAZYOBSERVER_HOME = tmp;
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("disk guard", () => {
  it("pauses below 10 GB, resumes above 11 GB, and logs each change once", async () => {
    const lines: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((...a) => void lines.push(a.join(" ")));
    const log = vi.spyOn(console, "log").mockImplementation((...a) => void lines.push(a.join(" ")));
    const writer = new Writer(new FakeStore(0).asStore(), fakeEmbed);
    const free = [20, 9.9, 9, 8, 10.5, 11.2, 30].map((g) => g * GB);
    const guard = new DiskGuard(writer, tmp, { freeBytes: async () => free.shift()! });

    const paused: boolean[] = [];
    for (let i = 0; i < 7; i++) {
      await guard.check();
      paused.push(writer.paused);
    }
    err.mockRestore();
    log.mockRestore();
    expect(paused).toEqual([false, true, true, true, true, false, false]);
    expect(lines.filter((l) => l.includes("writes paused"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("writes resumed"))).toHaveLength(1);
  });

  it("keeps rows queued and refuses memory upserts while paused", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    writer.pause();
    writer.queueEvent(event("p1"));
    await writer.flush();
    await expect(writer.upsertMemoryRow("decisions", { id: "d" }, "t")).rejects.toThrow(/paused/);
    expect(fake.ops).toEqual([]);
    expect(writer.pending).toBe(1);

    writer.resume();
    await writer.flush();
    expect(fake.rows("events").map((r) => r.id)).toEqual(["p1"]);
  });

  it("leaves spool files and transcripts unread while paused", async () => {
    const writer = new Writer(new FakeStore(0).asStore(), fakeEmbed);
    const spool = path.join(tmp, "spool");
    const projects = path.join(tmp, "projects", "p");
    await mkdir(spool, { recursive: true });
    await mkdir(projects, { recursive: true });
    const cfg = await loadConfig();
    const tailer = new TranscriptTailer([{ profile: "w", dir: path.join(tmp, "projects") }], writer, () => cfg);
    await tailer.loadState();
    await tailer.sweep(); // first scan

    writer.pause();
    await writeFile(path.join(spool, "evt-p2.json"), `${JSON.stringify({ hook_event_name: "Stop" })}\n`);
    await writeFile(
      path.join(projects, "t.jsonl"),
      JSON.stringify({
        type: "user", uuid: "u-p", sessionId: "s", timestamp: "2026-11-22T10:00:00Z",
        message: { role: "user", content: [{ type: "text", text: "while paused" }] },
      }) + "\n",
    );
    expect(await processSpoolOnce(writer, { flush: false })).toBe(0);
    expect(await tailer.sweep()).toBe(0);
    expect(writer.pending).toBe(0);
    expect(await readdir(spool)).toEqual(["evt-p2.json"]);

    writer.resume();
    expect(await processSpoolOnce(writer, { flush: false })).toBe(1);
    expect(await tailer.sweep()).toBe(1);
  });
});
