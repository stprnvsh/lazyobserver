/**
 * Requirements encoded here (`lzo migrate`): refuses while the daemon is
 * alive; adds the ticket columns to a table an older build created;
 * --backfill --dry-run reports what it would write and writes nothing.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Field, Float64, Schema, Utf8 } from "apache-arrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

const run = promisify(execFile);
const cliDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
let tmp: string;
const lzo = (args: string[]) =>
  run("node", [cliDist, ...args], { env: { ...process.env, LAZYOBSERVER_HOME: tmp, NO_COLOR: "1" } });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-cli-migrate-"));
  mkdirSync(path.join(tmp, "claude", "projects"), { recursive: true });
  writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ profiles: [{ name: "w", claudeConfigDir: path.join(tmp, "claude") }] }));
  const store = await Store.open(path.join(tmp, "db"));
  await store.db.createEmptyTable(TABLES.events, new Schema([new Field("id", new Utf8(), true), new Field("ts", new Float64(), true)]));
  store.close();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("lzo migrate", () => {
  it("refuses while the daemon is alive", { timeout: 60_000 }, async () => {
    writeFileSync(path.join(tmp, "daemon.pid"), String(process.pid));
    const err = await lzo(["migrate"]).then(() => null, (e: { stdout: string; stderr: string }) => e);
    rmSync(path.join(tmp, "daemon.pid"));
    expect(`${err?.stdout}${err?.stderr}`).toMatch(/daemon is running/);
  });

  it("adds the ticket columns to an old table", { timeout: 60_000 }, async () => {
    const { stdout } = await lzo(["migrate"]);
    expect(stdout).toMatch(/columns added: events\(.*ticket.*\)/);
    expect((await lzo(["migrate"])).stdout).toMatch(/schema up to date/);
  });

  it("backfill dry run writes nothing", { timeout: 120_000 }, async () => {
    const { stdout } = await lzo(["migrate", "--backfill", "--dry-run"]);
    expect(stdout).toMatch(/dry run: would write 0 messages recovered/);
  });
});
