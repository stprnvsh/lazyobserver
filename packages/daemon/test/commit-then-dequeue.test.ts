/**
 * Requirements encoded here:
 *  - Rows leave the pending queue only after their commit succeeds. A failed
 *    mergeInsert (or a failed embed) used to drop them: flush emptied the
 *    queue with splice(0) before writing.
 *  - Failed commits retry with bounded, doubling backoff; after 5 attempts
 *    the rows are parked to disk (JSONL) and logged — never silently dropped.
 *  - mark()/isDurable() tell callers whether everything queued up to a point
 *    is committed (or parked) — the spool and the tailer build on this.
 *  - Rows or session touches queued while a commit is in flight stay queued.
 *  - Duplicate ids in one batch collapse to the last row (LanceDB's
 *    mergeInsert would otherwise store both).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { Writer, type EventRow } from "../src/ingest/writer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let clock = 0;
const now = (): number => clock;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

function event(id: string, payload = "{}"): EventRow {
  return {
    id, ts: 1, session_id: "s", surface: "", actor: "user", kind: "prompt", repo: "",
    workspace: "", branch: "", task_id: "", payload, tokens_in: 0, tokens_out: 0, cost_usd: 0,
  };
}

function message(id: string): Parameters<Writer["queueMessage"]>[0] {
  return { id, session_id: "s", ts: 1, role: "user", seq: 0, content: id, repo: "", profile: "" };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-ctd-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("commit-then-dequeue", () => {
  it("keeps rows queued when the commit fails and lands them on the next flush", async () => {
    const fake = new FakeStore(1);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    fake.failNext("mergeInsert:events");
    writer.queueEvent(event("e1"));
    const mark = writer.mark();

    await writer.flush();
    expect(fake.rows("events")).toHaveLength(0);
    expect(writer.pending).toBe(1);
    expect(writer.isDurable(mark)).toBe(false);

    clock += 60_000;
    await writer.flush();
    expect(fake.rows("events").map((r) => r.id)).toEqual(["e1"]);
    expect(writer.pending).toBe(0);
    expect(writer.isDurable(mark)).toBe(true);
  });

  it("retries with bounded doubling backoff", async () => {
    const fake = new FakeStore(1);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now, backoffMs: 1_000 });
    const attempts = (): number => fake.ops.filter((o) => o === "mergeInsert:events").length;
    fake.failNext("mergeInsert:events", 2);
    writer.queueEvent(event("e2"));

    await writer.flush(); // attempt 1 fails -> wait 1 s
    await writer.flush();
    expect(attempts()).toBe(1);
    clock += 1_000;
    await writer.flush(); // attempt 2 fails -> wait 2 s
    expect(attempts()).toBe(2);
    clock += 1_999;
    await writer.flush();
    expect(attempts()).toBe(2);
    clock += 1;
    await writer.flush(); // attempt 3 succeeds
    expect(attempts()).toBe(3);
    expect(fake.rows("events")).toHaveLength(1);
  });

  it("parks rows to disk after 5 failed attempts instead of dropping them", async () => {
    const fake = new FakeStore(1);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    fake.failNext("mergeInsert:messages", 5);
    writer.queueMessage(message("m-park"));
    const mark = writer.mark();

    for (let i = 0; i < 5; i++) {
      await writer.flush();
      clock += 600_000;
    }
    expect(writer.pending).toBe(0);
    expect(writer.isDurable(mark)).toBe(true);
    const parkedDir = path.join(tmp, "parked");
    const files = await readdir(parkedDir);
    expect(files.some((f) => f.startsWith("messages-"))).toBe(true);
    const parked = (await readFile(path.join(parkedDir, files[0]), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parked.map((r) => r.id)).toEqual(["m-park"]);
    expect(parked[0].vector).toBeUndefined(); // re-embeddable; keep the file small

    // the retry count was reset: one new failure backs off, it does not park
    fake.failNext("mergeInsert:messages");
    writer.queueMessage(message("m-after"));
    await writer.flush();
    expect(writer.pending).toBe(1);
    clock += 600_000;
    await writer.flush();
    expect(fake.rows("messages").map((r) => r.id)).toEqual(["m-after"]);
    expect(await readdir(parkedDir)).toHaveLength(1);
  });

  it("keeps messages queued when the embedder fails", async () => {
    const fake = new FakeStore(1);
    let calls = 0;
    const flaky = async (texts: string[]): Promise<number[][]> => {
      if (calls++ === 0) throw new Error("tokenizer OOM");
      return fakeEmbed(texts);
    };
    const writer = new Writer(fake.asStore(), flaky, { now });
    writer.queueMessage(message("m-embed"));
    await writer.flush();
    expect(writer.pending).toBe(1);
    clock += 60_000;
    await writer.flush();
    expect(fake.rows("messages").map((r) => r.id)).toEqual(["m-embed"]);
  });

  it("rows and session touches queued during a commit stay queued", async () => {
    const fake = new FakeStore(20);
    const writer = new Writer(fake.asStore(), fakeEmbed, { now });
    writer.queueEvent(event("e-first"));
    let inFlight = writer.flush();
    await new Promise((r) => setTimeout(r, 5));
    writer.queueEvent(event("e-during"));
    await inFlight;
    expect(writer.pending).toBe(1); // e-during
    await writer.flush();
    expect(fake.rows("events").map((r) => r.id).sort()).toEqual(["e-during", "e-first"]);

    writer.touchSession({ id: "s-live", started_at: 1, ended_at: 1, tokens_in: 10 });
    inFlight = writer.flush(); // only the session is dirty: its commit is in flight
    await new Promise((r) => setTimeout(r, 5));
    writer.touchSession({ id: "s-live", tokens_in: 5 });
    const mark = writer.mark();
    await inFlight;
    expect(writer.pending).toBe(1); // the re-touched session
    expect(writer.isDurable(mark)).toBe(false);

    await writer.flush();
    expect(fake.rows("sessions")[0].tokens_in).toBe(15);
    expect(writer.isDurable(mark)).toBe(true);
  });

  it("collapses duplicate ids within a batch to the last row (real LanceDB)", async () => {
    const store = await Store.open(path.join(tmp, "db-dup"));
    await store.ensureTables();
    const writer = new Writer(store, fakeEmbed, { now });
    writer.queueEvent(event("dup", '{"v":1}'));
    writer.queueEvent(event("dup", '{"v":2}'));
    await writer.flush();
    const rows = await (await store.table(TABLES.events)).query().where("id = 'dup'").toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toBe('{"v":2}');
  });
});
