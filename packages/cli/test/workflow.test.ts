/**
 * Requirements encoded here (the workflow commands, run as built):
 *  - `lzo ticket CU-<id>` prints the ticket's recall; --json is parseable;
 *    a malformed id is refused;
 *  - `lzo curate --ticket --offline --out` writes one decision note per
 *    recorded decision, with front matter; a runner's notes are validated;
 *  - `lzo handoff --ticket` and `lzo daily --date` write lzo.handoff.v1 JSON
 *    and markdown; a bad date is refused;
 *  - `lzo daily --catch-up --offline` distils days without a day doc;
 *  - `lzo decisions --ticket` and `lzo area --paths` filter;
 *  - `lzo health --json` exits 1 with verdict fail while no daemon runs.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { curateCommand } from "../src/commands/workflow.js";

const run = promisify(execFile);
const cliDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
let tmp: string;
const lzo = (args: string[]) =>
  // a claude that always fails: no test sends anything anywhere
  run("node", [cliDist, ...args], { env: { ...process.env, LAZYOBSERVER_HOME: tmp, NO_COLOR: "1", LAZYOBSERVER_CLAUDE_BIN: "/usr/bin/false" } });
const T = Date.parse("2026-12-10T09:00:00");
const zero = new Array(384).fill(0);

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-cli-workflow-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  mkdirSync(path.join(tmp, "spool"));
  mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });
  writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ profiles: [{ name: "w", claudeConfigDir: path.join(tmp, "claude") }] }));
  const store = await Store.open(path.join(tmp, "db"));
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "sess-0001", started_at: T, ended_at: T + 3_600_000, repo: "/r/be", workspace: "", branch: "feat/CU-86c1abc2d-export", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "streamed the export", vector: zero, ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "build", repo_id: "T/be", ticket_source: "branch" },
  ]);
  await (await store.table(TABLES.events)).add([
    { id: "f1", ts: T + 60_000, session_id: "sess-0001", surface: "cli", actor: "agent", kind: "file_edit", repo: "/r/be", workspace: "", branch: "feat/CU-86c1abc2d-export", task_id: "", payload: JSON.stringify({ tool_input: { file_path: "/r/be/apisim/views/export.py" } }), tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "build", repo_id: "T/be", refs: "commit:3f2a9c4" },
  ]);
  await (await store.table(TABLES.messages)).add([
    { id: "m1", session_id: "sess-0001", ts: T + 30_000, role: "user", seq: 0, content: "stream the export", repo: "/r/be", profile: "w", vector: zero, branch: "feat/CU-86c1abc2d-export", ticket: "CU-86c1abc2d" },
  ]);
  await (await store.table(TABLES.decisions)).add([
    { id: "d1", date: "2026-12-10", session_id: "sess-0001", repo: "/r/be", context: "Export format", options: "[\"csv\",\"parquet\"]", choice: "csv", rationale: "opens in Excel", proposed_by: "user", decided_by: "user", links: JSON.stringify({ tickets: ["CU-86c1abc2d"], sessions: ["sess-0001"] }), vector: zero },
  ]);
  await (await store.table(TABLES.dailyMemory)).add([
    { id: "day-2026-12-09", date: "2026-12-09", kind: "day_doc", workspaces: "[]", title: "t", body: "b", session_id: "", created_at: 1, vector: zero },
  ]);
  store.close();
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("lzo ticket", () => {
  it("prints the recall, and JSON with --json", { timeout: 60_000 }, async () => {
    expect((await lzo(["ticket", "CU-86c1abc2d"])).stdout).toContain("commit 3f2a9c4");
    const j = JSON.parse((await lzo(["ticket", "cu-86C1ABC2D", "--json"])).stdout);
    expect(j).toMatchObject({ ticket: "CU-86c1abc2d", commits: ["3f2a9c4"], files: [{ path: "/r/be/apisim/views/export.py", edits: 1 }] });
    await expect(lzo(["ticket", "86c1abc2d"])).rejects.toThrow();
  });
});

describe("lzo curate", () => {
  it("--offline writes a decision note per recorded decision", { timeout: 60_000 }, async () => {
    const out = path.join(tmp, "inbox");
    await lzo(["curate", "--ticket", "CU-86c1abc2d", "--offline", "--out", out]);
    expect(readdirSync(out)).toEqual(["CU-86c1abc2d-decision-export-format.md"]);
    const md = readFileSync(path.join(out, "CU-86c1abc2d-decision-export-format.md"), "utf8");
    expect(md).toMatch(/^---\nticket: CU-86c1abc2d\nkind: decision\n/);
    expect(md).toContain("    - id: sess-0001");
  });

  it("validates a distiller's notes", { timeout: 60_000 }, async () => {
    const out = path.join(tmp, "inbox2");
    const files = await curateCommand({
      ticket: "CU-86c1abc2d",
      out,
      runner: async () => JSON.stringify({ notes: [{ kind: "gotcha", title: "Exports must stream", body: "Over 1 GB times out.", targets: [], evidence: { sessions: ["sess-000"], commits: ["3f2a9c4", "0000000"] } }, { kind: "rant", title: "x", body: "y" }] }),
    });
    expect(files).toHaveLength(1);
    expect(readFileSync(files[0], "utf8")).toContain("  commits:\n    - 3f2a9c4\n  prs: []");
  });
});

describe("lzo handoff / daily", () => {
  it("writes lzo.handoff.v1 for a ticket and a day", { timeout: 60_000 }, async () => {
    const out = path.join(tmp, "handoff");
    await lzo(["handoff", "--ticket", "CU-86c1abc2d", "--out", out]);
    await lzo(["daily", "--date", "2026-12-10", "--out", out]);
    const t = JSON.parse(readFileSync(path.join(out, "handoff-CU-86c1abc2d.json"), "utf8"));
    const d = JSON.parse(readFileSync(path.join(out, "handoff-2026-12-10.json"), "utf8"));
    expect([t.schema, d.schema]).toEqual(["lzo.handoff.v1", "lzo.handoff.v1"]);
    expect(d.sessions[0]).toMatchObject({ id: "sess-0001", ticket: "CU-86c1abc2d" });
    expect(existsSync(path.join(out, "handoff-2026-12-10.md"))).toBe(true);
    await expect(lzo(["daily", "--date", "2026-12-1x"])).rejects.toThrow();
  });

  it("--catch-up sends nothing to Claude: no distillation without --distill", { timeout: 120_000 }, async () => {
    const { stdout } = await lzo(["daily", "--date", "2026-12-11", "--catch-up", "--out", path.join(tmp, "handoff")]);
    expect(stdout).not.toContain("eod —");
    expect(stdout).toMatch(/distillation off/);
  });

  it("--catch-up --distill --offline distils the days without a day doc", { timeout: 120_000 }, async () => {
    const { stdout } = await lzo(["daily", "--date", "2026-12-11", "--catch-up", "--distill", "--offline", "--out", path.join(tmp, "handoff")]);
    expect(stdout).toContain("eod — 2026-12-10");
    expect(stdout).not.toContain("eod — 2026-12-09"); // has a day doc
    const queued = readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("mem-"));
    expect(queued.length).toBeGreaterThan(0);
  });
});

describe("lzo decisions / area / health", () => {
  it("filters decisions and recalls an area", { timeout: 60_000 }, async () => {
    expect((await lzo(["decisions", "--ticket", "CU-86c1abc2d"])).stdout).toContain("Export format: csv");
    expect((await lzo(["decisions", "--ticket", "CU-86c9other1"])).stdout).toContain("no decisions match");
    const a = JSON.parse((await lzo(["area", "--paths", "apisim/views", "--json"])).stdout);
    expect(a.tickets.map((t: { ticket: string }) => t.ticket)).toEqual(["CU-86c1abc2d"]);
  });

  it("health exits 1 with verdict fail while no daemon runs", { timeout: 60_000 }, async () => {
    const err = await lzo(["health", "--json"]).then(() => null, (e: { code: number; stdout: string }) => e);
    expect(err?.code).toBe(1);
    expect(JSON.parse(err!.stdout).verdict).toBe("fail");
  });
});
