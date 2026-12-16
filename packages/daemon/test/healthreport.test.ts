/**
 * Requirements encoded here (`lzo health` and the MCP health tool):
 *  - capture completeness today: the message rows today's transcript lines
 *    should have produced (older than the commit window) against the rows
 *    stored;
 *  - the daemon (running, heartbeat, memory, paused writes), the backlog
 *    (spool, tailer lag), write-lane errors over 24 h, free disk, the last
 *    compaction, the last day doc, task and memory-import freshness;
 *  - each check is ok, warn or fail, and the verdict is the worst of them.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { healthReport } from "../src/healthreport.js";

let home: string;
let store: Store;
const NOW = new Date("2026-12-16T15:00:00");
const today = (h: number, m = 0) => new Date(`2026-12-16T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);

beforeAll(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "lzo-health-"));
  process.env.LAZYOBSERVER_HOME = home;
  const claude = path.join(home, "claude");
  const proj = path.join(claude, "projects", "p");
  mkdirSync(proj, { recursive: true });
  mkdirSync(path.join(home, "spool"));
  const mem = path.join(claude, "projects", "p", "memory");
  mkdirSync(mem);
  writeFileSync(path.join(mem, "a.md"), "---\nname: a\n---\nbody");
  writeFileSync(path.join(mem, "b.md"), "---\nname: b\n---\nbody");
  // fixed mtimes: the check compares them with the import time, not the clock
  const anHourBefore = new Date(NOW.getTime() - 3_600_000);
  utimesSync(path.join(mem, "a.md"), anHourBefore, anHourBefore);
  utimesSync(path.join(mem, "b.md"), anHourBefore, anHourBefore);
  writeFileSync(path.join(home, "config.json"), JSON.stringify({ profiles: [{ name: "w", claudeConfigDir: claude }] }));
  const line = (uuid: string, at: Date, text: string) =>
    JSON.stringify({ type: "user", uuid, sessionId: "s", cwd: "/r", timestamp: at.toISOString(), message: { role: "user", content: text } }) + "\n";
  const t = path.join(proj, "s.jsonl");
  writeFileSync(t, line("old", new Date("2026-12-15T10:00:00"), "yesterday") + line("u1", today(9), "one") + line("u2", today(10), "two") + line("u3", today(11), "three") + line("fresh", today(14, 59, ), "too new to count"));
  utimesSync(t, NOW, NOW);
  store = await Store.open(path.join(home, "db"));
  await store.ensureTables();
  const zero = new Array(384).fill(0);
  await (await store.table(TABLES.messages)).add(
    ["u1", "u2"].map((u, i) => ({ id: `${u}#0#0`, session_id: "s", ts: today(9 + i).getTime(), role: "user", seq: 0, content: u, repo: "/r", profile: "w", vector: zero })),
  );
  await (await store.table(TABLES.dailyMemory)).add([
    { id: "day-2026-12-15", date: "2026-12-15", kind: "day_doc", workspaces: "[]", title: "t", body: "b", session_id: "", created_at: 1, vector: zero },
  ]);
  const imported = (f: string) => `import-${createHash("sha1").update(path.join(mem, f)).digest("hex").slice(0, 16)}`;
  await (await store.table(TABLES.codebaseMemory)).add([
    { id: imported("a.md"), repo: "", scope: "global", kind: "reference", title: "a", body: "b", status: "active", supersedes: "", created_at: 1, updated_at: NOW.getTime() + 60_000, source_session: `import:${path.join(mem, "a.md")}`, vector: zero },
  ]);
  writeFileSync(path.join(home, "daemon.pid"), String(process.pid));
  writeFileSync(
    path.join(home, "daemon.state.json"),
    JSON.stringify({
      pid: process.pid, startedAt: NOW.getTime() - 3_600_000, lastBeat: NOW.getTime() - 2_000, otlpPort: 1,
      counters: {},
      health: { lastCommit: {}, errors24h: { "writer:Error": 2 }, tailerLagBytes: 0, spoolBacklog: 3, freeDiskBytes: 40e9, writesPaused: false, rssBytes: 500e6, heapUsedBytes: 80e6, lastCompaction: "2026-12-16" },
    }),
  );
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe("healthReport", () => {
  it("measures capture completeness today and grades every check", async () => {
    const r = await healthReport({ now: NOW });
    expect(r.capture).toMatchObject({ date: "2026-12-16", transcriptsToday: 1, messagesExpected: 3, messagesStored: 2 });
    expect(r.capture.completeness).toBeCloseTo(2 / 3);
    expect(r.daemon).toMatchObject({ running: true, writesPaused: false, rssBytes: 500e6 });
    expect(r.backlog).toEqual({ spool: 0, tailerLagBytes: 0 });
    expect(r.lastCompaction).toBe("2026-12-16");
    expect(r.lastDayDoc).toBe("2026-12-15");
    expect(r.memoryImport).toEqual({ files: 2, imported: 1, stale: 0, missing: 1 });
    const status = Object.fromEntries(r.checks.map((c) => [c.name, c.status]));
    expect(status).toMatchObject({ daemon: "ok", capture: "fail", errors: "warn", disk: "ok", compaction: "ok", eod: "ok", "memory import": "warn" });
    expect(r.verdict).toBe("fail");
  });

  it("fails when the daemon is not running", async () => {
    rmSync(path.join(home, "daemon.pid"));
    const r = await healthReport({ now: NOW });
    expect(r.checks.find((c) => c.name === "daemon")).toMatchObject({ status: "fail" });
  });
});
