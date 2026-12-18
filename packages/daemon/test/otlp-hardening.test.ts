/**
 * Requirements encoded here (OTLP, 12-16 audit):
 *  - api_request rows carry the session's repo, branch and ticket (they were
 *    47 % of events and had none);
 *  - ids derive from the record itself: a re-sent batch replaces its rows,
 *    two different records in the same millisecond both survive (the old
 *    otlp-<session>-<ms>-<index> ids collided across requests);
 *  - the payload keeps the accounting attributes only (no user.email);
 *  - cost counts once per record in the session total;
 *  - while writes are paused (low disk) the receiver answers 503 and
 *    queues nothing, and bodies over 5 MB get 413: nothing grows unbounded.
 */
import { describe, expect, it } from "vitest";

import { TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { ingestOtlpLogs, startOtlpServer } from "../src/otlp.js";
import { FakeStore } from "./helpers/fake-store.js";

const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0));
const rec = (session: string, nano: string, out: number, cost: number) => ({
  timeUnixNano: nano,
  attributes: [
    { key: "event.name", value: { stringValue: "api_request" } },
    { key: "session.id", value: { stringValue: session } },
    { key: "user.email", value: { stringValue: "someone@example.org" } },
    { key: "model", value: { stringValue: "claude-opus-5-5" } },
    { key: "input_tokens", value: { intValue: "10" } },
    { key: "output_tokens", value: { intValue: String(out) } },
    { key: "cache_read_tokens", value: { intValue: "900" } },
    { key: "cost_usd", value: { doubleValue: cost } },
  ],
});
const body = (...records: object[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords: records }] }] });

describe("OTLP api_request rows", () => {
  it("are attributed, slim, idempotent per record and counted once", async () => {
    const fake = new FakeStore(0);
    const w = new Writer(fake.asStore(), embed);
    w.touchSession({ id: "s1", repo: "/r", workspace: "transcality", branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d", repo_id: "Transcality/r" });
    const b1 = body(rec("s1", "1797000000000000000", 5, 0.25), rec("s1", "1797000000000100000", 6, 0.5));
    expect(ingestOtlpLogs(b1, w)).toBe(2);
    expect(ingestOtlpLogs(b1, w)).toBe(2); // the exporter retried the same batch
    expect(ingestOtlpLogs(body(rec("s1", "1797000000000000000", 7, 1)), w)).toBe(1); // same ms, other record
    await w.flush();
    const rows = fake.rows(TABLES.events).filter((e) => e.kind === "api_request");
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({ repo: "/r", workspace: "transcality", branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d", repo_id: "Transcality/r" });
      expect(String(r.payload)).not.toContain("example.org");
      expect(JSON.parse(String(r.payload))).toMatchObject({ model: "claude-opus-5-5", cache_read_tokens: 900 });
    }
    expect(fake.rows(TABLES.sessions)[0].cost_usd).toBeCloseTo(1.75);
  });

  it("falls back to current timestamp when timeUnixNano is non-numeric", async () => {
    const fake = new FakeStore(0);
    const w = new Writer(fake.asStore(), embed);
    const before = Date.now();
    expect(ingestOtlpLogs(body(rec("s-bad-ts", "not-a-number", 5, 0.1)), w)).toBe(1);
    await w.flush();
    const row = fake.rows(TABLES.events)[0];
    expect(Number.isFinite(row.ts)).toBe(true);
    expect(Number(row.ts)).toBeGreaterThanOrEqual(before);
  });
});

describe("OTLP receiver limits", () => {
  it("answers 503 while writes are paused and 413 for an oversized body", async () => {
    const w = new Writer(new FakeStore(0).asStore(), embed);
    const server = await startOtlpServer(w, 0);
    const port = (server.address() as { port: number }).port;
    const post = (data: string) =>
      fetch(`http://127.0.0.1:${port}/v1/logs`, { method: "POST", body: data, headers: { "content-type": "application/json" } });
    w.pause();
    expect((await post(JSON.stringify(body(rec("s", "1", 1, 1))))).status).toBe(503);
    expect(w.pending).toBe(0);
    w.resume();
    expect((await post("x".repeat(5 * 1024 * 1024 + 10))).status).toBe(413);
    expect((await post(JSON.stringify(body(rec("s", "2", 1, 1))))).status).toBe(200);
    expect(w.pending).toBeGreaterThan(0);
    await new Promise<void>((r) => server.close(() => r()));
  });
});
