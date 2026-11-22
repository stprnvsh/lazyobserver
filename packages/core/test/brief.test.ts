/**
 * Requirements encoded here:
 *  - The SessionStart brief never injects a day doc older than 3 days: a
 *    months-old journal presented as "last day" misleads every new session.
 *  - Instead it says there is no recent journal and to run `lzo eod`.
 *  - A day doc within the window is still injected.
 *  - A session in a worktree gets its main repo's memories.
 *  - The brief is a handoff into a session: always redacted, whatever the
 *    capture-time setting.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildSessionStartBrief } from "../src/brief.js";
import { isRecentDayDoc } from "../src/freshness.js";
import { Store, TABLES } from "../src/store/index.js";

let tmp: string;
let store: Store;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-brief-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.dailyMemory)).add([
    {
      id: "day-2026-07-10",
      date: "2026-07-10",
      kind: "day_doc",
      workspaces: "[]",
      title: "old day",
      body: "worked on the webhook RLS fix",
      session_id: "",
      created_at: 1,
      vector: new Array(384).fill(0),
    },
  ]);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("isRecentDayDoc", () => {
  it("accepts up to 3 days old and rejects older", () => {
    expect(isRecentDayDoc("2026-07-10", "2026-07-10")).toBe(true);
    expect(isRecentDayDoc("2026-07-10", "2026-07-13")).toBe(true);
    expect(isRecentDayDoc("2026-07-10", "2026-07-14")).toBe(false);
    expect(isRecentDayDoc("2026-07-10", "2026-11-22")).toBe(false);
  });
});

describe("buildSessionStartBrief day doc", () => {
  it("injects a day doc from 2 days ago", async () => {
    const brief = await buildSessionStartBrief(
      store,
      undefined,
      new Date("2026-07-12T09:00:00"),
    );
    expect(brief).toContain("Last day doc (2026-07-10)");
    expect(brief).toContain("webhook RLS fix");
  });

  it("does not inject a months-old day doc; points at lzo eod instead", async () => {
    const brief = await buildSessionStartBrief(
      store,
      undefined,
      new Date("2026-11-22T09:00:00"),
    );
    expect(brief).not.toContain("webhook RLS fix");
    expect(brief).not.toContain("Last day doc");
    expect(brief).toContain("No recent journal");
    expect(brief).toContain("lzo eod");
  });
});

describe("buildSessionStartBrief repo memory", () => {
  it("shows the main repo's memories in a worktree session", async () => {
    const root = realpathSync(tmp);
    const main = path.join(root, "repo");
    const wt = path.join(root, "wt", "feature");
    const git = (...args: string[]): void => {
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        stdio: "ignore",
      });
    };
    git("init", "-q", main);
    git("-C", main, "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", main, "worktree", "add", "-q", wt);
    await (await store.table(TABLES.codebaseMemory)).add([
      {
        id: "cm-main",
        repo: main,
        scope: "repo",
        kind: "gotcha",
        title: "webhook needs the org context",
        body: "b",
        status: "active",
        supersedes: "",
        created_at: 1,
        updated_at: 1,
        source_session: "s",
        vector: new Array(384).fill(0),
      },
    ]);
    const brief = await buildSessionStartBrief(store, wt);
    expect(brief).toContain("webhook needs the org context");
  });
});

describe("buildSessionStartBrief redaction", () => {
  it("scrubs secrets from journal text it hands to the session", async () => {
    await (await store.table(TABLES.dailyMemory)).add([
      {
        id: "note-secret",
        date: "2026-07-12",
        kind: "entry",
        workspaces: "[]",
        title: "rotated AKIAIOSFODNN7EXAMPLE for ops@corp.example.com",
        body: "",
        session_id: "",
        created_at: 1,
        vector: new Array(384).fill(0),
      },
    ]);
    const brief = await buildSessionStartBrief(store, undefined, new Date("2026-07-12T09:00:00"));
    expect(brief).toContain("rotated [REDACTED:aws-key-id] for [REDACTED:email]");
  });
});
