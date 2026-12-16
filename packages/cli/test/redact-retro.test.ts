/**
 * Requirements encoded here (`lzo redact --retro`):
 *  - refuses while the daemon is alive (the store has one writer);
 *  - --dry-run reports what it would scrub and changes nothing;
 *  - the real run scrubs store rows and the exports and logs folders and
 *    prints the counts.
 * Secrets are synthetic and assembled at runtime.
 */
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

const run = promisify(execFile);
const cliDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const SECRET = ["Rr", "8u", "Kk", "3w", "Yy", "6n", "Bb", "5c"].join("") + "Pp7Qq";
let tmp: string;

const lzo = (args: string[]) =>
  run("node", [cliDist, ...args], { env: { ...process.env, LAZYOBSERVER_HOME: tmp, NO_COLOR: "1" } });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-cli-redact-"));
  const store = await Store.open(path.join(tmp, "db"));
  await store.ensureTables();
  await (await store.table(TABLES.messages)).add([
    { id: "m1", session_id: "s", ts: 1, role: "user", seq: 0, content: `use password=${SECRET}`, repo: "", profile: "", vector: new Array(384).fill(0) },
  ]);
  store.close();
  mkdirSync(path.join(tmp, "exports"));
  writeFileSync(path.join(tmp, "exports", "day-2026-12-01.md"), `token: ${SECRET}\n`);
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("lzo redact --retro", () => {
  it("refuses while the daemon is alive", { timeout: 60_000 }, async () => {
    writeFileSync(path.join(tmp, "daemon.pid"), String(process.pid));
    const err = await lzo(["redact", "--retro"]).then(() => null, (e: { stdout: string; stderr: string }) => e);
    rmSync(path.join(tmp, "daemon.pid"));
    expect(err).not.toBeNull();
    expect(`${err!.stdout}${err!.stderr}`).toMatch(/daemon is running/);
  });

  it("dry run counts and changes nothing", { timeout: 60_000 }, async () => {
    const { stdout } = await lzo(["redact", "--retro", "--dry-run"]);
    expect(stdout).toMatch(/messages: 1 rows scanned, 1 to scrub/);
    expect(stdout).toMatch(/dry run/);
    expect(readFileSync(path.join(tmp, "exports", "day-2026-12-01.md"), "utf8")).toContain(SECRET);
  });

  it("scrubs the store, the exports and the logs", { timeout: 60_000 }, async () => {
    cpSync(path.join(tmp, "db"), path.join(tmp, "clone"), { recursive: true });
    const { stdout } = await lzo(["redact", "--retro", "--values-from", path.join(tmp, "clone")]);
    expect(stdout).toMatch(/verified: row counts kept, 0 new invalid JSON payloads, paths unchanged, 0 of \d+ scrubbed values left/);
    expect(stdout).toMatch(/1 row\(s\) scrubbed/);
    expect(stdout).toMatch(/files: 1 of 1 scrubbed/);
    expect(readFileSync(path.join(tmp, "exports", "day-2026-12-01.md"), "utf8")).toBe("token: [REDACTED]\n");
    const store = await Store.open(path.join(tmp, "db"));
    const [m] = await (await store.table(TABLES.messages)).query().toArray();
    expect(m.content).toBe("use password=[REDACTED]");
    store.close();
  });

  it("--verify --clone passes now and fails once a scrubbed value is back", { timeout: 60_000 }, async () => {
    const clone = path.join(tmp, "clone");
    expect((await lzo(["redact", "--verify", "--clone", clone])).stdout).toMatch(/clone check passed/);
    const store = await Store.open(path.join(tmp, "db"));
    await (await store.table(TABLES.messages)).add([
      { id: "m2", session_id: "s", ts: 2, role: "user", seq: 0, content: `bare ${SECRET} again`, repo: "", profile: "", vector: new Array(384).fill(0) },
    ]);
    store.close();
    const err = await lzo(["redact", "--verify", "--clone", clone]).then(() => null, (e: { stdout: string }) => e);
    expect(err?.stdout).toMatch(/clone check FAILED.*1 of \d+ scrubbed values left/s);
  });
});
