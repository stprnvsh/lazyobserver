/**
 * Requirements encoded here: a session that starts on a ticket branch
 * (<type>/CU-<id>-<slug>) gets one line about that ticket's history: how
 * many earlier sessions, the last one's date and summary, its commits and
 * PRs, and a pointer to ticket_recall. A branch without a ticket adds
 * nothing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSessionStartBrief } from "../src/brief.js";
import { Store, TABLES } from "../src/store/index.js";

let tmp: string;
let repo: string;
let store: Store;
const zero = new Array(384).fill(0);

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-brief-ticket-")));
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "feat/CU-86c1abc2d-export"]);
  store = await Store.open(path.join(tmp, "home", "db"));
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "s-old", started_at: Date.parse("2026-12-10T09:00:00"), ended_at: Date.parse("2026-12-10T11:00:00"), repo, workspace: "", branch: "feat/CU-86c1abc2d-export", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "export endpoint streams; tests green", vector: zero, ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "build", repo_id: "T/be", ticket_source: "branch" },
  ]);
  await (await store.table(TABLES.events)).add([
    { id: "c1", ts: Date.parse("2026-12-10T10:00:00"), session_id: "s-old", surface: "cli", actor: "agent", kind: "command", repo, workspace: "", branch: "feat/CU-86c1abc2d-export", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "build", repo_id: "T/be", refs: "commit:3f2a9c4,pr:https://github.com/T/be/pull/812" },
  ]);
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("brief on a ticket branch", () => {
  it("names the ticket's history", async () => {
    const brief = await buildSessionStartBrief(store, repo, new Date("2026-12-16T09:00:00"));
    expect(brief).toContain("Ticket CU-86c1abc2d: 1 earlier session(s), last 2026-12-10: export endpoint streams; tests green");
    expect(brief).toContain("commits 3f2a9c4");
    expect(brief).toContain("PRs https://github.com/T/be/pull/812");
    expect(brief).toContain("ticket_recall");
  });

  it("adds nothing on a branch without a ticket", async () => {
    execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "dev"]);
    const brief = await buildSessionStartBrief(store, repo, new Date("2026-12-16T09:00:00"));
    expect(brief).not.toContain("Ticket CU-");
  });
});
