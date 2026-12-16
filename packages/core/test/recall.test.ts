/**
 * Requirements encoded here (workflow recall, Phase C):
 *  - ticketRecall: a ticket's sessions, prompts, files touched, commits, PRs,
 *    decisions and steps, across repos and days, from rows attributed to it
 *    (sessions by ticket or tickets list, events by ticket, decisions by
 *    links or session);
 *  - areaRecall: tickets and sessions that touched given paths, plus
 *    decisions, memories and day docs that mention the paths, story ids or
 *    keywords;
 *  - decisionsRegister: decisions filtered by ticket, repo, date and text,
 *    newest first, with their links;
 *  - everything handed back is redacted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { areaRecall, decisionsRegister, renderTicketRecall, ticketRecall } from "../src/recall.js";
import { Store, TABLES } from "../src/store/index.js";

let dir: string;
let store: Store;
const D = (day: number, h = 10) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00`);
const vec = (i = 0) => Array.from({ length: 384 }, (_, k) => (k === i ? 1 : 0));
const SECRET = ["Hq", "7z", "Wm", "3x", "Pp", "9r", "Tt", "4k"].join("");

function ev(id: string, o: Record<string, unknown>): Record<string, unknown> {
  return {
    id, ts: D(1), session_id: "s1", surface: "cli", actor: "agent", kind: "tool_call", repo: "/r/be", workspace: "transcality",
    branch: "feat/CU-86c1abc2d-export", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0,
    ticket: "CU-86c1abc2d", step: "", repo_id: "Transcality/be", refs: "", ...o,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-recall-"));
  store = await Store.open(dir);
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "s1", started_at: D(1, 9), ended_at: D(1, 12), repo: "/r/be", workspace: "transcality", branch: "feat/CU-86c1abc2d-export", profile: "w", surface: "cli", model: "m", tokens_in: 1, tokens_out: 2, cost_usd: 0.1, summary: "built the export endpoint", vector: vec(), ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "build", repo_id: "Transcality/be", ticket_source: "branch" },
    { id: "s2", started_at: D(3, 9), ended_at: D(3, 11), repo: "/r/fe", workspace: "transcality", branch: "main", profile: "w", surface: "cli", model: "m", tokens_in: 1, tokens_out: 2, cost_usd: 0.1, summary: "", vector: vec(), ticket: "CU-86c9other", tickets: "CU-86c1abc2d,CU-86c9other", step: "", repo_id: "Transcality/fe", ticket_source: "prompt" },
    { id: "s3", started_at: D(2), ended_at: D(2), repo: "/r/be", workspace: "", branch: "dev", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "", vector: vec(), ticket: "", tickets: "", step: "", repo_id: "Transcality/be", ticket_source: "" },
  ]);
  await (await store.table(TABLES.events)).add([
    ev("p1", { ts: D(1, 9), kind: "prompt", actor: "user", payload: JSON.stringify({ prompt: `add the CSV export, token=${SECRET}` }) }),
    ev("f1", { ts: D(1, 10), kind: "file_edit", payload: JSON.stringify({ tool_input: { file_path: "/r/be/apisim/views/export.py" } }) }),
    ev("f2", { ts: D(1, 11), kind: "file_edit", payload: JSON.stringify({ tool_input: { file_path: "/r/be/apisim/views/export.py" } }) }),
    ev("c1", { ts: D(1, 11), kind: "command", refs: "commit:3f2a9c4,pr:https://github.com/Transcality/be/pull/812" }),
    ev("t1", { ts: D(1, 9), kind: "tag", actor: "user", step: "build", payload: JSON.stringify({ ticket: "CU-86c1abc2d", step: "build" }) }),
    ev("p2", { ts: D(3, 9), session_id: "s2", ticket: "CU-86c9other", repo: "/r/fe", repo_id: "Transcality/fe", kind: "prompt", actor: "user", payload: JSON.stringify({ prompt: "wire the export button" }) }),
    ev("x1", { ts: D(2), session_id: "s3", ticket: "", branch: "dev", kind: "file_edit", payload: JSON.stringify({ tool_input: { file_path: "/r/be/apisim/views/runs.py" } }) }),
  ]);
  await (await store.table(TABLES.decisions)).add([
    { id: "d1", date: "2026-12-01", session_id: "s1", repo: "/r/be", context: "export format", options: "[\"csv\",\"parquet\"]", choice: "csv", rationale: "customers open it in Excel", proposed_by: "user", decided_by: "user", links: JSON.stringify({ tickets: ["CU-86c1abc2d"], sessions: ["s1"] }), vector: vec(1) },
    { id: "d2", date: "2026-12-02", session_id: "", repo: "/r/be", context: "runs view pagination", options: "[]", choice: "cursor", rationale: "stable under inserts", proposed_by: "agent", decided_by: "user", links: "{}", vector: vec(2) },
  ]);
  await (await store.table(TABLES.codebaseMemory)).add([
    { id: "m1", repo: "/r/be", scope: "repo", kind: "gotcha", title: "apisim/views/export.py streams", body: "the export view must stream; US-12 needs files over 1 GB", status: "active", supersedes: "", created_at: D(1), updated_at: D(1), source_session: "s1", vector: vec(3) },
  ]);
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("ticketRecall", () => {
  it("gathers sessions, prompts, files, commits, PRs, decisions and steps", async () => {
    const r = await ticketRecall(store, "cu-86C1ABC2D");
    expect(r.ticket).toBe("CU-86c1abc2d");
    expect(r.sessions.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(r.repos).toEqual(["Transcality/be", "Transcality/fe"]);
    expect(r.prompts.map((p) => p.session_id)).toEqual(["s1"]);
    expect(r.prompts[0].text).toContain("token=[REDACTED]");
    expect(r.files).toEqual([{ path: "/r/be/apisim/views/export.py", edits: 2 }]);
    expect(r.commits).toEqual(["3f2a9c4"]);
    expect(r.prs).toEqual(["https://github.com/Transcality/be/pull/812"]);
    expect(r.decisions.map((d) => d.id)).toEqual(["d1"]);
    expect(r.steps).toEqual(["build"]);
    expect(r.firstSeen).toBe(D(1, 9));
    const md = renderTicketRecall(r);
    expect(md).toContain("# CU-86c1abc2d");
    expect(md).toContain("built the export endpoint");
    expect(md).not.toContain(SECRET);
  });

  it("keeps the newest maxPrompts prompts (0 keeps none)", async () => {
    expect((await ticketRecall(store, "CU-86c1abc2d", { maxPrompts: 0 })).prompts).toEqual([]);
    expect((await ticketRecall(store, "CU-86c1abc2d", { maxPrompts: 1 })).prompts).toHaveLength(1);
  });

  it("is empty, not an error, for an unknown ticket", async () => {
    const r = await ticketRecall(store, "CU-86c0none0");
    expect(r.sessions).toEqual([]);
    expect(renderTicketRecall(r)).toContain("Nothing captured");
  });
});

describe("areaRecall", () => {
  it("finds tickets and sessions that touched a path, and what mentions it", async () => {
    const r = await areaRecall(store, { paths: ["apisim/views"], keywords: [], storyIds: ["US-12"] });
    expect(r.tickets.map((t) => t.ticket)).toEqual(["CU-86c1abc2d"]);
    expect(r.sessions.map((s) => s.id).sort()).toEqual(["s1", "s3"]);
    expect(r.files.map((f) => f.path).sort()).toEqual(["/r/be/apisim/views/export.py", "/r/be/apisim/views/runs.py"]);
    expect(r.memories.map((m) => m.id)).toEqual(["m1"]);
  });
});

describe("decisionsRegister", () => {
  it("filters by ticket, repo and date, newest first", async () => {
    expect((await decisionsRegister(store, {})).map((d) => d.id)).toEqual(["d2", "d1"]);
    expect((await decisionsRegister(store, { ticket: "CU-86c1abc2d" })).map((d) => d.id)).toEqual(["d1"]);
    expect((await decisionsRegister(store, { since: "2026-12-02" })).map((d) => d.id)).toEqual(["d2"]);
    expect((await decisionsRegister(store, { text: "pagination" })).map((d) => d.id)).toEqual(["d2"]);
    const [d1] = await decisionsRegister(store, { ticket: "CU-86c1abc2d" });
    expect(d1).toMatchObject({ choice: "csv", tickets: ["CU-86c1abc2d"], sessions: ["s1"] });
  });
});
