/**
 * Requirements encoded here (eod, 12-16 audit):
 *  - a session's minutes for a day are its active 5-minute slices that day
 *    (ended_at - started_at counted a multi-day session's whole span on
 *    every day it touched);
 *  - the material names each session's ticket and its 8-char key;
 *  - the distiller returns per-session summaries and the sessions behind a
 *    decision; apply queues the summaries for the sessions table and links
 *    every decision to its sessions, their tickets and the day's commits
 *    and PRs of those tickets (192 of 192 stored decisions had no link).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { applyDistillation, gatherDayMaterial, parseDistillation } from "../src/lib/eod.js";

let tmp: string;
let store: Store;
const at = (h: number, m = 0, day = 10) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-eod-links-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
  store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "aaaaaaaa-1111", started_at: at(9, 0, 7), ended_at: at(18), repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "", vector: new Array(384).fill(0), ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "", repo_id: "T/r", ticket_source: "branch" },
  ]);
  const ev = (id: string, ts: number, kind: string, refs = "") => ({
    id, ts, session_id: "aaaaaaaa-1111", surface: "cli", actor: "user", kind, repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x",
    task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "", repo_id: "T/r", refs,
  });
  await (await store.table(TABLES.events)).add([
    ev("e1", at(9, 1), "prompt"), ev("e2", at(9, 3), "command"), ev("e3", at(9, 7), "command", "commit:3f2a9c4"),
    ev("e4", at(14, 0), "prompt"), ev("e5", at(14, 2), "command", "pr:https://github.com/T/r/pull/9"),
  ]);
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("eod material", () => {
  it("counts active minutes within the day and names the ticket and key", async () => {
    const m = await gatherDayMaterial(store, "2026-12-10");
    expect(m.sessions).toEqual([expect.objectContaining({ id: "aaaaaaaa-1111", key: "aaaaaaaa", ticket: "CU-86c1abc2d", minutes: 15 })]);
    expect(m.refs).toEqual({ "CU-86c1abc2d": { commits: ["3f2a9c4"], prs: ["https://github.com/T/r/pull/9"] } });
  });
});

describe("eod apply", () => {
  it("queues session summaries and links decisions to sessions, tickets, commits and PRs", async () => {
    const m = await gatherDayMaterial(store, "2026-12-10");
    const d = parseDistillation(JSON.stringify({
      day_doc: { title: "t", body: "b" },
      memory_upserts: [],
      decisions: [{ context: "export format", options: ["csv"], choice: "csv", rationale: "excel", proposed_by: "user", decided_by: "user", sessions: ["aaaaaaaa"] }],
      session_summaries: [{ session: "aaaaaaaa", summary: "built the export" }],
    }));
    await applyDistillation(d, "2026-12-10", [], m);
    const files = readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("mem-"));
    const writes = files.map((f) => JSON.parse(readFileSync(path.join(tmp, "spool", f), "utf8")));
    expect(writes.find((w) => w.table === "sessions")).toEqual({ table: "sessions", row: { id: "aaaaaaaa-1111", summary: "built the export" } });
    const dec = writes.find((w) => w.table === "decisions").row;
    expect(dec.session_id).toBe("aaaaaaaa-1111");
    expect(JSON.parse(dec.links)).toEqual({
      sessions: ["aaaaaaaa-1111"], tickets: ["CU-86c1abc2d"], commits: ["3f2a9c4"], prs: ["https://github.com/T/r/pull/9"],
    });
  });
});
