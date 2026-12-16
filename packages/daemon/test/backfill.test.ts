/**
 * Requirements encoded here (`lzo migrate --backfill`, run with the daemon
 * stopped):
 *  - messages missing from the store (the capture loss before 11-23) are
 *    recovered from the transcripts still on disk, embedded, with the same
 *    ids the tailer uses;
 *  - every message, event and session gets branch, ticket and repo id as of
 *    its own time (the nearest line of a per-session timeline from the
 *    transcripts), never from what is checked out today;
 *  - Bash events get the commits and PRs in their payload as refs;
 *    api_request rows get their session's repo;
 *  - the usage ledger (use-<message id>) is written from the transcripts and
 *    the session totals are recomputed from it (stored totals were 1.7x);
 *  - a dry run counts and writes nothing; a second run changes nothing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfigSchema, Store, TABLES } from "@lazyobserver/core";

import { backfill } from "../src/backfill.js";

let tmp: string;
let repo: string;
let projects: string;
let store: Store;
const cfg = ConfigSchema.parse({ workspaces: [{ name: "transcality" }] });
const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0.4));
const T0 = Date.parse("2026-10-01T09:00:00.000Z");
const iso = (dt: number) => new Date(T0 + dt).toISOString();
const vec = () => new Array(384).fill(0.1);

function line(o: Record<string, unknown>): string {
  return JSON.stringify({ sessionId: "s1", cwd: repo, ...o }) + "\n";
}

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-backfill-")));
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  mkdirSync(path.join(tmp, "home"));
  repo = path.join(tmp, "django_base_login");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]); // today's branch: must not leak into history
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Transcality/django_base_login.git"]);
  projects = path.join(tmp, "projects");
  mkdirSync(path.join(projects, "x"), { recursive: true });
  const usage = (out: number) => ({ input_tokens: 2, output_tokens: out, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 });
  writeFileSync(
    path.join(projects, "x", "s1.jsonl"),
    line({ type: "user", uuid: "u1", timestamp: iso(0), gitBranch: "dev", message: { role: "user", content: "plan CU-86c5plan1 please" } }) +
      line({ type: "assistant", uuid: "a1", timestamp: iso(1000), gitBranch: "dev", message: { id: "msg_1", role: "assistant", model: "m", usage: usage(3), content: [{ type: "thinking", thinking: "t" }] } }) +
      line({ type: "assistant", uuid: "a2", timestamp: iso(2000), gitBranch: "dev", message: { id: "msg_1", role: "assistant", model: "m", usage: usage(30), content: [{ type: "text", text: "the plan" }] } }) +
      line({ type: "user", uuid: "u2", timestamp: iso(60_000), gitBranch: "feat/CU-86c1abc2d-x", message: { role: "user", content: "build it" } }) +
      line({ type: "assistant", uuid: "a3", timestamp: iso(61_000), gitBranch: "feat/CU-86c1abc2d-x", message: { id: "msg_2", role: "assistant", model: "m", usage: usage(7), content: [{ type: "text", text: "done" }] } }),
  );

  store = await Store.open(path.join(tmp, "home", "db"));
  await store.ensureTables();
  // what the old daemon stored: one message, unattributed events, an overcounted session
  await (await store.table(TABLES.messages)).add([
    { id: "u1#0#0", session_id: "s1", ts: T0, role: "user", seq: 0, content: "plan CU-86c5plan1 please", repo, profile: "work", vector: vec() },
  ]);
  const ev = (id: string, dt: number, kind: string, payload: object, extra: object = {}) => ({
    id, ts: T0 + dt, session_id: "s1", surface: "cli", actor: "agent", kind, repo, workspace: "transcality",
    branch: "", task_id: "", payload: JSON.stringify(payload), tokens_in: 0, tokens_out: 0, cost_usd: 0, ...extra,
  });
  // a session with no transcript left: only its hook events
  const s9 = (id: string, dt: number, kind: string, payload: object) => ({ ...ev(id, dt, kind, payload), session_id: "s9" });
  await (await store.table(TABLES.events)).add([
    s9("q1", 1_000, "prompt", { prompt: "work on CU-86c7turn1 now" }),
    s9("x1", 2_000, "command", {}),
    s9("q2", 3_000, "prompt", { prompt: "something unrelated" }),
    s9("x2", 4_000, "command", {}),
  ]);
  await (await store.table(TABLES.events)).add([
    ev("p2", 59_000, "prompt", { hook_event_name: "UserPromptSubmit", prompt: "build it", cwd: repo }),
    ev("c1", 62_000, "command", {
      tool_name: "Bash", tool_input: { command: "git commit -m x" },
      tool_response: { stdout: "[feat/CU-86c1abc2d-x 3f2a9c4] x\n" },
    }),
    ev("otlp-1", 61_500, "api_request", { model: "m" }, { repo: "", workspace: "", cost_usd: 0.5 }),
  ]);
  await (await store.table(TABLES.sessions)).add([
    { id: "s1", started_at: T0, ended_at: T0 + 61_000, repo, workspace: "transcality", branch: "feat/CU-86c1abc2d-x", profile: "work", surface: "cli", model: "m", tokens_in: 999, tokens_out: 999, cost_usd: 0.5, summary: "", vector: new Array(384).fill(0) },
  ]);
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const opts = () => ({ cfg, roots: [{ profile: "work", dir: projects }], embed, since: T0 - 86_400_000 });

describe("backfill", () => {
  it("dry run counts and writes nothing", async () => {
    const v = await (await store.table(TABLES.messages)).version();
    const r = await backfill(store, { ...opts(), dryRun: true });
    expect(r).toMatchObject({ messagesRecovered: 4, usageRows: 2 });
    expect(await (await store.table(TABLES.messages)).version()).toBe(v);
  });

  it("recovers messages and attributes everything as of its own time", async () => {
    const r = await backfill(store, opts());
    expect(r.messagesRecovered).toBe(4);

    const msgs = Object.fromEntries(
      (await (await store.table(TABLES.messages)).query().toArray()).map((m) => [m.id, [m.branch, m.ticket]]),
    );
    expect(msgs).toEqual({
      "u1#0#0": ["dev", "CU-86c5plan1"],
      "a1#0#0": ["dev", "CU-86c5plan1"],
      "a2#0#0": ["dev", "CU-86c5plan1"],
      "u2#0#0": ["feat/CU-86c1abc2d-x", "CU-86c1abc2d"],
      "a3#0#0": ["feat/CU-86c1abc2d-x", "CU-86c1abc2d"],
    });

    const ev = Object.fromEntries((await (await store.table(TABLES.events)).query().toArray()).map((e) => [e.id, e]));
    // the hook fires a moment before the transcript line: the nearest line decides
    expect(ev.p2).toMatchObject({ branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d", repo_id: "Transcality/django_base_login" });
    expect(ev.c1).toMatchObject({ branch: "feat/CU-86c1abc2d-x", ticket: "CU-86c1abc2d", refs: "commit:3f2a9c4" });
    expect(ev["otlp-1"]).toMatchObject({ repo, workspace: "transcality", ticket: "CU-86c1abc2d" });
    expect(ev["use-msg_1"]).toMatchObject({ kind: "usage", tokens_in: 2, tokens_out: 30, ticket: "CU-86c5plan1" });
    expect(ev["use-msg_2"]).toMatchObject({ kind: "usage", tokens_out: 7 });
    // without a transcript, a prompt's ticket covers its turn only
    expect([ev.q1.ticket, ev.x1.ticket, ev.q2.ticket ?? "", ev.x2.ticket ?? ""]).toEqual(["CU-86c7turn1", "CU-86c7turn1", "", ""]);

    const [s] = await (await store.table(TABLES.sessions)).query().toArray();
    expect(s).toMatchObject({
      tokens_in: 4, tokens_out: 37, cost_usd: 0.5,
      ticket: "CU-86c1abc2d", tickets: "CU-86c5plan1,CU-86c1abc2d", ticket_source: "branch",
      repo_id: "Transcality/django_base_login", branch: "feat/CU-86c1abc2d-x",
    });
  });

  it("dry-runs on a store the previous build made (no new columns yet)", async () => {
    const { Schema } = await import("apache-arrow");
    const { TABLE_SCHEMAS } = await import("@lazyobserver/core");
    const NEW = new Set(["branch", "ticket", "step", "repo_id", "refs", "tickets", "ticket_source"]);
    const oldSchema = (t: keyof typeof TABLE_SCHEMAS) =>
      new Schema(TABLE_SCHEMAS[t].fields.filter((f) => !NEW.has(f.name) || (t === TABLES.events && f.name === "branch") || (t === TABLES.sessions && f.name === "branch")));
    const old = await Store.open(path.join(tmp, "old-db"));
    for (const t of [TABLES.messages, TABLES.events, TABLES.sessions]) await old.db.createEmptyTable(t, oldSchema(t));
    await old.ensureTables();
    await expect(backfill(old, { ...opts(), dryRun: true })).resolves.toMatchObject({ messagesRecovered: 5 });
    old.close();
  });

  it("does not multiply a duplicated id (the live store had 25 duplicated prompts)", async () => {
    const dupDb = await Store.open(path.join(tmp, "dup-db"));
    await dupDb.ensureTables();
    const row = { id: "dup1", ts: T0 + 59_000, session_id: "s1", surface: "cli", actor: "user", kind: "prompt", repo, workspace: "", branch: "", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0 };
    await (await dupDb.table(TABLES.events)).add([row]);
    await (await dupDb.table(TABLES.events)).add([row]);
    await backfill(dupDb, opts());
    await backfill(dupDb, opts());
    const n = (await (await dupDb.table(TABLES.events)).query().where("id = 'dup1'").toArray()).length;
    dupDb.close();
    expect(n).toBe(1);
  });

  it("changes nothing on a second run", async () => {
    const r = await backfill(store, opts());
    expect(r).toMatchObject({ messagesRecovered: 0, messagesAttributed: 0, eventsAttributed: 0, sessionsUpdated: 0 });
  });
});
