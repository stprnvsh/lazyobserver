/**
 * Requirements encoded here:
 *  - The tailer reads in bounded windows split on newlines. It used to read
 *    the whole unread slice into one string; one huge transcript threw
 *    ERR_STRING_TOO_LONG 65,640 times.
 *  - A line longer than the window is still read whole; a line longer than
 *    maxLineBytes is skipped and counted, and the lines after it continue.
 *  - One file that throws does not stop the files after it (the sweep used
 *    to throw and starve every later file).
 *  - Back-pressure: reading pauses while the writer holds `highWater`
 *    unflushed rows and resumes on the next sweep without duplicates.
 *  - A file with nothing new is not opened at all.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig, type Config } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer, type TailerOptions } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

const reads: number[] = [];
const opens: string[] = [];
const failOpen = new Set<string>();

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (...args: Parameters<typeof fs.open>): Promise<unknown> => {
    opens.push(String(args[0]));
    if (failOpen.has(String(args[0]))) throw new Error("EIO: injected");
    const fh = await fs.open(...args);
    const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<unknown>;
    (fh as { read: unknown }).read = (...a: unknown[]): Promise<unknown> => {
      const first = a[0] as { buffer?: Buffer; length?: number } | Buffer;
      reads.push(
        Buffer.isBuffer(first)
          ? Number(a[2] ?? first.length)
          : Number(first.length ?? first.buffer?.length ?? 0),
      );
      return read(...a);
    };
    return fh;
  };
  return { ...fs, default: { ...fs, open }, open };
});

let tmp: string;
let projects: string;
let cfg: Config;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.2));

function line(uuid: string, text: string): string {
  return (
    JSON.stringify({
      type: "user",
      uuid,
      sessionId: "sess-win",
      cwd: "/Users/x/repo",
      timestamp: "2026-07-10T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    }) + "\n"
  );
}

async function freshTailer(
  writer: Writer,
  opts: TailerOptions,
): Promise<TranscriptTailer> {
  rmSync(path.join(tmp, "transcript-state.json"), { force: true });
  const tailer = new TranscriptTailer(
    [{ profile: "work", dir: path.join(tmp, "projects") }],
    writer,
    () => cfg,
    opts,
  );
  await tailer.loadState();
  await tailer.sweep(); // first scan: nothing exists yet, later files read from 0
  return tailer;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-tailwin-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  cfg = await loadConfig();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

beforeEach(async () => {
  rmSync(path.join(tmp, "projects"), { recursive: true, force: true });
  projects = path.join(tmp, "projects", "-Users-x-repo");
  await mkdir(projects, { recursive: true });
  reads.length = 0;
  opens.length = 0;
  failOpen.clear();
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailer windows", () => {
  it("reads a multi-MB backlog through a tiny window, every line once", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = await freshTailer(writer, { windowBytes: 64 * 1024 });
    const lines = Array.from({ length: 3_000 }, (_, i) => line(`u-${i}`, `msg ${i} ${"x".repeat(900)}`));
    await writeFile(path.join(projects, "big.jsonl"), lines.join(""));

    expect(await tailer.sweep()).toBe(3_000);
    expect(Math.max(...reads)).toBeLessThanOrEqual(64 * 1024);
    while (writer.pending > 0) await writer.flush(); // 2,000 rows per flush
    expect(new Set(fake.rows("messages").map((r) => r.id)).size).toBe(3_000);
  });

  it("reads a line longer than the window whole, and skips one over maxLineBytes", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = await freshTailer(writer, { windowBytes: 4096, maxLineBytes: 64 * 1024 });
    await writeFile(
      path.join(projects, "long.jsonl"),
      line("u-long", "L".repeat(20_000)) +
        line("u-huge", "H".repeat(100_000)) +
        line("u-after", "still read"),
    );

    expect(await tailer.sweep()).toBe(2);
    expect(tailer.counters.linesSkipped).toBe(1);
    await writer.flush();
    const ids = fake.rows("messages").map((r) => String(r.id));
    expect(ids).toContain("u-long#0#0");
    expect(ids.some((id) => id.startsWith("u-huge#"))).toBe(false);
    expect(ids).toContain("u-after#0#0");
  });

  it("does not open a file with nothing new", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = await freshTailer(writer, {});
    await writeFile(path.join(projects, "done.jsonl"), line("u-done", "read once"));
    expect(await tailer.sweep()).toBe(1);
    opens.length = 0;
    expect(await tailer.sweep()).toBe(0);
    expect(opens.filter((f) => f.endsWith(".jsonl"))).toEqual([]);
  });

  it("one file that throws does not stop the next", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = await freshTailer(writer, {});
    const bad = path.join(projects, "a-bad.jsonl");
    await writeFile(bad, line("u-bad", "unreadable"));
    await writeFile(path.join(projects, "b-good.jsonl"), line("u-good", "fine"));
    failOpen.add(bad);

    expect(await tailer.sweep()).toBe(1);
    expect(tailer.counters.fileErrors).toBe(1);
    failOpen.clear();
    expect(await tailer.sweep()).toBe(1); // the bad file is retried
  });

  it("pauses reading at the writer's high-water mark and resumes without duplicates", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const tailer = await freshTailer(writer, { windowBytes: 2048, highWater: 10 });
    const lines = Array.from({ length: 50 }, (_, i) => line(`p-${i}`, `line ${i} ${"y".repeat(300)}`));
    await writeFile(path.join(projects, "paced.jsonl"), lines.join(""));

    const first = await tailer.sweep();
    expect(first).toBeGreaterThanOrEqual(10);
    expect(first).toBeLessThan(50);
    let total = first;
    for (let i = 0; i < 20 && total < 50; i++) {
      await writer.flush();
      total += await tailer.sweep();
    }
    await writer.flush();
    expect(total).toBe(50);
    expect(fake.rows("messages")).toHaveLength(50);
  });

  it("the first scan never pauses, so no pre-existing file is later backfilled", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    for (let i = 0; i < 5; i++) writer.queueMessage({ id: `q-${i}`, session_id: "s", ts: 1, role: "user", seq: 0, content: "q", repo: "", profile: "" });
    for (const name of ["h1.jsonl", "h2.jsonl"]) {
      await writeFile(path.join(projects, name), line(`old-${name}`, "HISTORIC"));
    }
    rmSync(path.join(tmp, "transcript-state.json"), { force: true });
    const tailer = new TranscriptTailer(
      [{ profile: "work", dir: path.join(tmp, "projects") }], writer, () => cfg, { highWater: 1 },
    );
    await tailer.loadState();
    await tailer.sweep(); // first scan with the writer already over high water
    await writer.flush();
    await tailer.sweep();
    await writer.flush();
    expect(fake.rows("messages").some((r) => String(r.id).startsWith("old-"))).toBe(false);
  });
});
