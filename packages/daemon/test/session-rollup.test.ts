/**
 * Requirements encoded here (session rollup, 12-16 audit):
 *  - usage counts once per assistant message id: Claude Code repeats the
 *    usage on every content-block line of a message (stored output tokens
 *    were 1.7x the real figure); the last report of a message wins;
 *  - every message's usage is also a `usage` event (id use-<message id>),
 *    the ledger a restarted writer rebuilds the totals from;
 *  - after a restart the first commit no longer overwrites the stored row:
 *    started_at, branch, ticket and the token and cost totals survive;
 *  - a session stored before the ledger existed keeps its old totals as a
 *    `use-base-<session>` ledger row, so they survive later restarts too;
 *  - tickets accumulate; ticket is the latest one;
 *  - sessions idle for 6 h leave memory once committed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";

const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0.1));
let dir: string;
let store: Store;
let clock = 1_000_000;
const now = (): number => clock;

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-rollup-"));
  store = await Store.open(dir);
  await store.ensureTables();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const row = async (id: string) =>
  (await (await store.table(TABLES.sessions)).query().where(`id = '${id}'`).toArray())[0];

describe("session rollup", () => {
  it("counts usage once per message id, last report wins", async () => {
    const w = new Writer(store, embed, { now });
    w.touchSession({ id: "s", started_at: 10, ended_at: 10, usage: { id: "msg1", ts: 10, in: 3, out: 1 } });
    w.touchSession({ id: "s", ended_at: 11, usage: { id: "msg1", ts: 11, in: 3, out: 1 } });
    w.touchSession({ id: "s", ended_at: 12, usage: { id: "msg1", ts: 12, in: 3, out: 40 } });
    w.touchSession({ id: "s", ended_at: 13, usage: { id: "msg2", ts: 13, in: 5, out: 7 } });
    await w.flush();
    expect(await row("s")).toMatchObject({ tokens_in: 8, tokens_out: 47, started_at: 10, ended_at: 13 });
    const ledger = await (await store.table(TABLES.events)).query().where("kind = 'usage'").toArray();
    expect(ledger.map((e) => [e.id, e.tokens_out]).sort()).toEqual([["use-msg1", 40], ["use-msg2", 7]]);
  });

  it("keeps the stored totals, start and ticket across a restart", async () => {
    const a = new Writer(store, embed, { now });
    a.touchSession({ id: "s", started_at: 100, ended_at: 200, branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d", ticket_source: "branch", usage: { id: "m1", ts: 100, in: 10, out: 20 } });
    a.touchSession({ id: "s", cost: { id: "otlp-1", usd: 0.5 } });
    await a.flush();

    const b = new Writer(store, embed, { now }); // a restarted daemon
    b.touchSession({ id: "s", ended_at: 900, usage: { id: "m2", ts: 900, in: 1, out: 2 } });
    b.touchSession({ id: "s", ended_at: 905, usage: { id: "m1", ts: 905, in: 10, out: 20 } }); // re-read line
    await b.flush();
    expect(await row("s")).toMatchObject({
      started_at: 100,
      ended_at: 905,
      branch: "feat/CU-86c1abc2d-x",
      ticket: "CU-86c1abc2d",
      tokens_in: 11,
      tokens_out: 22,
    });
  });

  it("turns a pre-ledger row's totals into a base the ledger keeps", async () => {
    await (await store.table(TABLES.sessions)).add([
      { id: "old", started_at: 1, ended_at: 2, repo: "/r", workspace: "", branch: "main", profile: "work", surface: "cli", model: "m", tokens_in: 1000, tokens_out: 2000, cost_usd: 3, summary: "", vector: new Array(384).fill(0) },
    ]);
    const a = new Writer(store, embed, { now });
    a.touchSession({ id: "old", ended_at: 50, usage: { id: "n1", ts: 50, in: 1, out: 1 } });
    await a.flush();
    expect(await row("old")).toMatchObject({ started_at: 1, tokens_in: 1001, tokens_out: 2001, cost_usd: 3, branch: "main", profile: "work" });
    const b = new Writer(store, embed, { now });
    b.touchSession({ id: "old", ended_at: 60, usage: { id: "n2", ts: 60, in: 1, out: 1 } });
    await b.flush();
    expect(await row("old")).toMatchObject({ tokens_in: 1002, tokens_out: 2002, cost_usd: 3 });
  });

  it("accumulates tickets and keeps the latest as the ticket", async () => {
    const w = new Writer(store, embed, { now });
    w.touchSession({ id: "t", ticket: "CU-86c1abc2d", ticket_source: "branch" });
    w.touchSession({ id: "t", ticket: "CU-86c9zzz11", ticket_source: "tag", step: "review" });
    w.touchSession({ id: "t", ticket: "CU-86c1abc2d", ticket_source: "branch" });
    await w.flush();
    expect(await row("t")).toMatchObject({ ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d,CU-86c9zzz11", step: "review" });
  });

  it("drops sessions idle for 6 h from memory once committed", async () => {
    const w = new Writer(store, embed, { now });
    w.touchSession({ id: "idle", started_at: clock, ended_at: clock });
    await w.flush();
    expect(w.sessionsInMemory).toBe(1);
    clock += 6 * 3_600_000 + 1;
    w.touchSession({ id: "busy", started_at: clock, ended_at: clock });
    await w.flush();
    expect(w.sessionsInMemory).toBe(1);
  });
});
