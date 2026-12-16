/**
 * Requirements encoded here (lzo.handoff.v1, for the handoff skill and the
 * next agent):
 *  - a day handoff lists the day's sessions (with ticket, step, active
 *    minutes, summary), the tickets touched with their commits and PRs, the
 *    day's decisions, journal notes, the day doc and the open threads (each
 *    session's last prompt and answer);
 *  - a ticket handoff covers the ticket across days;
 *  - JSON carries schema "lzo.handoff.v1"; the markdown renders the same;
 *    both are redacted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildHandoff, renderHandoff } from "../src/handoff.js";
import { Store, TABLES } from "../src/store/index.js";

let dir: string;
let store: Store;
const at = (d: number, h: number, m = 0) => Date.parse(`2026-12-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
const SECRET = ["Vv", "3q", "Nn", "8e", "Ww", "1r", "Gg", "5y"].join("");

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-handoff-"));
  store = await Store.open(dir);
  await store.ensureTables();
  const zero = new Array(384).fill(0);
  await (await store.table(TABLES.sessions)).add([
    { id: "s-today", started_at: at(14, 9), ended_at: at(16, 11), repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "export endpoint done, tests green", vector: zero, ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "review", repo_id: "T/be", ticket_source: "branch" },
    { id: "s-other", started_at: at(10, 9), ended_at: at(10, 10), repo: "/r", workspace: "", branch: "dev", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "", vector: zero, ticket: "", tickets: "", step: "", repo_id: "T/be", ticket_source: "" },
  ]);
  const ev = (id: string, ts: number, kind: string, refs = "") => ({
    id, ts, session_id: "s-today", surface: "cli", actor: "agent", kind, repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "review", repo_id: "T/be", refs,
  });
  await (await store.table(TABLES.events)).add([ev("e1", at(16, 10), "command", "commit:3f2a9c4,pr:https://github.com/T/be/pull/812"), ev("e2", at(16, 10, 20), "prompt")]);
  const msg = (id: string, ts: number, role: string, content: string) => ({ id, session_id: "s-today", ts, role, seq: 0, content, repo: "/r", profile: "w", vector: zero, branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d" });
  await (await store.table(TABLES.messages)).add([
    msg("m1", at(16, 10, 30), "user", "open the PR and ask for review"),
    msg("m2", at(16, 10, 31), "assistant", `PR opened; set GH token=${SECRET} for CI`),
  ]);
  await (await store.table(TABLES.decisions)).add([
    { id: "d1", date: "2026-12-16", session_id: "s-today", repo: "/r", context: "export format", options: "[]", choice: "csv", rationale: "excel", proposed_by: "user", decided_by: "user", links: JSON.stringify({ tickets: ["CU-86c1abc2d"] }), vector: zero },
  ]);
  await (await store.table(TABLES.dailyMemory)).add([
    { id: "n1", date: "2026-12-16", kind: "entry", workspaces: "[]", title: "review", body: "wait for Till's review", session_id: "", created_at: at(16, 11), vector: zero },
  ]);
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("day handoff", () => {
  it("covers the day's sessions, tickets, refs, decisions, notes and open threads", async () => {
    const h = await buildHandoff(store, { date: "2026-12-16" });
    expect(h.schema).toBe("lzo.handoff.v1");
    expect(h.scope).toEqual({ kind: "day", date: "2026-12-16" });
    expect(h.sessions).toEqual([
      expect.objectContaining({ id: "s-today", ticket: "CU-86c1abc2d", step: "review", minutes: 15, summary: "export endpoint done, tests green" }),
    ]);
    expect(h.tickets).toEqual([
      expect.objectContaining({ ticket: "CU-86c1abc2d", commits: ["3f2a9c4"], prs: ["https://github.com/T/be/pull/812"] }),
    ]);
    expect(h.decisions.map((d) => d.choice)).toEqual(["csv"]);
    expect(h.notes).toEqual([{ title: "review", body: "wait for Till's review" }]);
    expect(h.open_threads).toEqual([
      expect.objectContaining({ session: "s-today", last_prompt: "open the PR and ask for review" }),
    ]);
    expect(JSON.stringify(h)).not.toContain(SECRET);
    const md = renderHandoff(h);
    expect(md).toContain("# Handoff — 2026-12-16");
    expect(md).toContain("CU-86c1abc2d");
    expect(md).not.toContain(SECRET);
  });
});

describe("ticket handoff", () => {
  it("covers the ticket across days", async () => {
    const h = await buildHandoff(store, { ticket: "CU-86c1abc2d" });
    expect(h.scope).toEqual({ kind: "ticket", ticket: "CU-86c1abc2d" });
    expect(h.sessions.map((s) => s.id)).toEqual(["s-today"]);
    expect(h.window.from).toBe(new Date(at(14, 9)).toISOString());
    expect(renderHandoff(h)).toContain("# Handoff — CU-86c1abc2d");
  });
});
