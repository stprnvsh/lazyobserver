/**
 * Requirements encoded here:
 *  - Every table write in the daemon goes through ONE serialized lane:
 *    flush mergeInserts, memory upserts, and Maintenance's optimize and FTS
 *    creation. Four timers used to write on their own and LanceDB answered
 *    with "Too many concurrent writers" and "Retryable commit conflict".
 *  - Proven with an instrumented store that counts writes in flight while
 *    the spool sweep, the timer flush, a memory upsert and maintenance race.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Writer } from "../src/ingest/writer.js";
import { Maintenance } from "../src/maintenance.js";
import { queueMemWrite } from "../src/memwrite.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

function spoolEvent(session: string, prompt: string): string {
  const payload = { hook_event_name: "UserPromptSubmit", session_id: session, prompt };
  return `${JSON.stringify(payload)}\n${JSON.stringify({ _lzo: { ts: 1000 } })}\n`;
}

function message(id: string): Parameters<Writer["queueMessage"]>[0] {
  return { id, session_id: "s", ts: 1, role: "user", seq: 0, content: id, repo: "", profile: "" };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-lane-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("one write lane", () => {
  it("never overlaps writes when the spool sweep, the timer flush and a memory upsert race", async () => {
    const fake = new FakeStore(15);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    const spool = path.join(tmp, "spool");
    await writeFile(path.join(spool, "evt-r1.json"), spoolEvent("s1", "one"));
    await writeFile(path.join(spool, "evt-r2.json"), spoolEvent("s1", "two"));
    await queueMemWrite({
      table: "decisions",
      row: { id: "d-race", context: "c", choice: "x", rationale: "r" },
    });
    writer.queueMessage(message("m-1"));
    writer.touchSession({ id: "s2", started_at: 1, ended_at: 2 });

    await Promise.all([processSpoolOnce(writer), writer.flush(), writer.flush()]);

    expect(fake.ops.length).toBeGreaterThanOrEqual(4);
    expect(fake.maxActive).toBe(1);
    expect(fake.rows("events").map((r) => r.id).sort()).toEqual(["r1", "r2"]);
    expect(fake.rows("decisions")).toHaveLength(1);
  });

  it("maintenance and FTS creation share the lane with a concurrent flush", async () => {
    const fake = new FakeStore(15);
    const writer = new Writer(fake.asStore(), fakeEmbed);
    await writeFile(
      path.join(tmp, "maintenance-state.json"),
      JSON.stringify({ lastCompaction: "2026-11-20", versions: {} }), // two nights ago
    );
    const maintenance = new Maintenance(fake.asStore(), writer.lane, {
      now: () => new Date(2026, 10, 22, 4), // past 03:00, so the tick compacts
    });
    await maintenance.load();
    fake.ops.length = 0;

    writer.queueMessage(message("m-3"));
    writer.touchSession({ id: "s3", started_at: 1, ended_at: 2 });
    await Promise.all([maintenance.tick(), writer.flush()]);

    expect(fake.ops).toContain("optimizeChanged");
    expect(fake.ops).toContain("ensureFtsIndexes");
    expect(fake.maxActive).toBe(1);
  });
});
