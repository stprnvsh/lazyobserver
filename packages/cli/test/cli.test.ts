/**
 * CLI integration tests — run the BUILT binary the way a user would.
 * Requirements encoded here:
 *  - `lzo init --no-model` sets up dirs + config + all LanceDB tables.
 *  - `lzo profile add` / `workspace add` persist and print correctly.
 *  - `lzo doctor --no-model` exits 0 on a healthy install.
 *  - `lzo status` reports row counts for every table.
 *  - `lzo tasks` names the last sync and warns when it is older than 24 h.
 *  - `lzo brief` prints nothing for lazyobserver's own runs (skip marker).
 *  - `lzo report` output and exports are redacted even with redaction off.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

const run = promisify(execFile);

const cliDist = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../dist/index.js",
);

let tmp: string;

function lzo(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  return run("node", [cliDist, ...args], {
    env: { ...process.env, LAZYOBSERVER_HOME: tmp, NO_COLOR: "1", ...env },
  });
}

beforeAll(() => {
  if (!existsSync(cliDist)) {
    throw new Error("CLI not built — run `npm run build` before tests");
  }
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-cli-"));
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("lzo end-to-end", () => {
  it("init creates home, config and all tables", { timeout: 120_000 }, async () => {
    const { stdout } = await lzo(["init", "--no-model"]);
    expect(stdout).toMatch(/directories ready/);
    expect(stdout).toMatch(/LanceDB store ready \(9 tables\)/);
    expect(existsSync(path.join(tmp, "config.json"))).toBe(true);
    expect(existsSync(path.join(tmp, "db"))).toBe(true);
  });

  it("profile + workspace management persists", { timeout: 60_000 }, async () => {
    await lzo(["profile", "add", "work", "--config-dir", "~/.claude"]);
    const { stdout: wsOut } = await lzo([
      "workspace",
      "add",
      "transcality",
      "--repos",
      `${tmp},${tmp}`,
      "--profile",
      "work",
    ]);
    expect(wsOut).toMatch(/workspace "transcality" — 1 repo\(s\), profile: work/);

    const { stdout: listOut } = await lzo(["workspace", "list"]);
    expect(listOut).toContain("transcality");
    expect(listOut).toContain("[profile: work]");
  });

  it("doctor passes on a healthy install (model skipped)", { timeout: 120_000 }, async () => {
    const { stdout } = await lzo(["doctor", "--no-model"]);
    expect(stdout).toMatch(/all checks passed/);
  });

  it("status reports row counts for every table", { timeout: 60_000 }, async () => {
    const { stdout } = await lzo(["status"]);
    for (const t of [
      "events",
      "messages",
      "sessions",
      "tasks",
      "codebase_memory",
      "memory_chunks",
      "daily_memory",
      "decisions",
      "artifacts",
    ]) {
      expect(stdout).toContain(t);
    }
  });

  it("rejects removing a pinned profile (fail-closed)", { timeout: 60_000 }, async () => {
    // must exit non-zero AND explain why (message goes to the CLI's output)
    const err = (await lzo(["profile", "remove", "work"]).then(
      () => null,
      (e: Error & { stdout?: string; stderr?: string }) => e,
    ))!;
    expect(err).not.toBeNull();
    expect(`${err.stdout}${err.stderr}`).toMatch(/pinned/i);
  });

  it("tasks warns that a months-old task list is stale", { timeout: 60_000 }, async () => {
    const store = await Store.open(path.join(tmp, "db"));
    await (await store.table(TABLES.tasks)).add([
      {
        id: "clickup:old1",
        source: "clickup",
        source_id: "old1",
        title: "an old task",
        description: "{}",
        status: "todo",
        sprint: "",
        url: "u",
        repo: "",
        branch: "",
        pr_url: "",
        assignee: "me",
        updated_at: 1,
        synced_at: Date.parse("2026-07-10T09:00:00"),
        vector: new Array(384).fill(0),
      },
    ]);
    const { stdout } = await lzo(["tasks"]);
    expect(stdout).toContain("an old task");
    expect(stdout).toContain("last synced 2026-07-10");
    expect(stdout).toMatch(/stale/i);
  });

  it("brief stays silent under the skip marker", { timeout: 60_000 }, async () => {
    expect((await lzo(["brief"])).stdout).toContain("lazyobserver context");
    expect((await lzo(["brief"], { LAZYOBSERVER_SKIP: "1" })).stdout).toBe("");
  });

  it("report print and export are redacted with capture redaction off", { timeout: 60_000 }, async () => {
    await lzo(["redaction", "off"]);
    const store = await Store.open(path.join(tmp, "db"));
    await (await store.table(TABLES.dailyMemory)).add([
      {
        id: "day-2026-07-12",
        date: "2026-07-12",
        kind: "day_doc",
        workspaces: "[]",
        title: "secret day",
        body: "token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456 for ops@corp.example.com",
        session_id: "",
        created_at: 1,
        vector: new Array(384).fill(0),
      },
    ]);
    const { stdout } = await lzo(["report", "--date", "2026-07-12"]);
    expect(stdout).toContain("[REDACTED:github-token]");
    expect(stdout).not.toContain("ops@corp.example.com");
    await lzo(["report", "--date", "2026-07-12", "--export", "md"]);
    const file = readFileSync(path.join(tmp, "exports", "report-2026-07-12.md"), "utf8");
    expect(file).toContain("[REDACTED:github-token]");
    expect(file).not.toContain("ghp_AbCd");
  });
});
