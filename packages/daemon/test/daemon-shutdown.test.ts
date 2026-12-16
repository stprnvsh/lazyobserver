/**
 * Requirements encoded here (end to end, the built daemon in a temp home):
 *  - SIGTERM drains the write lane: rows still waiting for the 30 s commit
 *    (a hook event, transcript lines) are committed before exit, the spool
 *    file is deleted, the transcript offset is checkpointed.
 *  - daemon.state.json carries the health block (free disk, spool backlog,
 *    tailer lag, error counts, last commit per table).
 *  - The daemon exits 0 with no `libc++abi ... mutex lock failed` abort,
 *    even with an OTLP exporter holding a keep-alive connection open and
 *    another stalled mid-request (shutdown stops waiting for it after 2 s).
 *    12 of 13 live SIGTERMs ended in that abort: process.exit() ran native
 *    static destructors while onnxruntime's threads were alive (reproduced:
 *    5/5 with the embedder loaded, 0/5 without it).
 *
 * Uses the real embedder; the model is cached across runs in
 * $TMPDIR/lazyobserver-test-models (first run downloads ~25 MB). The OTLP
 * receiver binds an ephemeral port so a running daemon is never disturbed.
 */
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLE_SCHEMAS, TABLES } from "@lazyobserver/core";
import { Schema } from "apache-arrow";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let home: string;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("timed out");
    await sleep(200);
  }
}

beforeAll(() => {
  // the spawned daemon runs the compiled code
  execFileSync(process.execPath, [path.join(pkg, "../../node_modules/typescript/bin/tsc"), "-p", pkg]);
  home = mkdtempSync(path.join(os.tmpdir(), "lazyobs-daemon-"));
  const models = path.join(os.tmpdir(), "lazyobserver-test-models");
  mkdirSync(models, { recursive: true });
  symlinkSync(models, path.join(home, "models"));
}, 120_000);

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("daemon shutdown", () => {
  it("SIGTERM drains pending writes and exits 0 without a native abort", async () => {
    const projects = path.join(home, "claude", "projects", "-tmp-repo");
    await mkdir(projects, { recursive: true });
    await mkdir(path.join(home, "spool"), { recursive: true });
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ profiles: [{ name: "t", claudeConfigDir: path.join(home, "claude") }] }),
    );

    // an events table as the previous build created it: the daemon must add
    // the ticket columns before it writes
    const pre = await Store.open(path.join(home, "db"));
    const NEW = new Set(["ticket", "step", "repo_id", "refs"]);
    await pre.db.createEmptyTable(
      TABLES.events,
      new Schema(TABLE_SCHEMAS[TABLES.events].fields.filter((f) => !NEW.has(f.name))),
    );
    pre.close();

    const child = spawn(process.execPath, [path.join(pkg, "dist/index.js"), "run"], {
      env: { ...process.env, LAZYOBSERVER_HOME: home, LAZYOBSERVER_OTLP_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (output += d.toString()));
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    );

    await waitFor(() => existsSync(path.join(home, "daemon.state.json")), 90_000);
    await waitFor(() => existsSync(path.join(home, "transcript-state.json")), 10_000);

    const transcript = path.join(projects, "s.jsonl");
    const line = (uuid: string): string =>
      JSON.stringify({
        type: "user", uuid, sessionId: "sess-sd", cwd: "/tmp/repo",
        timestamp: "2026-11-22T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: `shutdown ${uuid}` }] },
      }) + "\n";
    await appendFile(transcript, line("sd-1") + line("sd-2"));
    await writeFile(
      path.join(home, "spool", "evt-sd1.json"),
      `${JSON.stringify({ hook_event_name: "Stop", session_id: "sess-sd" })}\n`,
    );
    await sleep(6_000); // spool sweeps (2 s), a transcript sweep (3 s), a heartbeat (5 s)

    const live = JSON.parse(await readFile(path.join(home, "daemon.state.json"), "utf8"));
    expect(live.health.freeDiskBytes).toBeGreaterThan(0);
    expect(live.health.spoolBacklog).toBe(1); // queued, waiting for the 30 s commit
    expect(live.health.tailerLagBytes).toBe(0);
    expect(live.health.errors24h).toEqual({});
    expect(live.health.lastCommit).toEqual({}); // nothing committed before 30 s
    // memory is reported (RSS was 1.55 GB after 14 days with no history kept)
    expect(live.health.rssBytes).toBeGreaterThan(10_000_000);
    expect(live.health.heapUsedBytes).toBeGreaterThan(0);
    expect(live.health.sessionsInMemory).toBe(1);
    expect(live.health).toHaveProperty("lastCompaction");

    // a session's OTLP exporter keeps its connection alive
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: live.otlpPort, path: "/v1/logs", method: "POST", agent },
        (res) => res.resume().on("end", () => resolve()),
      );
      req.on("error", reject);
      req.end("{}");
    });

    // ...and one stalls halfway through sending a request body
    const stalled = net.connect(live.otlpPort, "127.0.0.1");
    await new Promise((r) => stalled.once("connect", r));
    stalled.write("POST /v1/logs HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{\"res");
    stalled.on("error", () => undefined);

    child.kill("SIGTERM");
    const { code, signal } = await exited;
    agent.destroy();
    stalled.destroy();

    expect(output).not.toContain("libc++abi");
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expect(existsSync(path.join(home, "daemon.pid"))).toBe(false);
    expect(existsSync(path.join(home, "spool", "evt-sd1.json"))).toBe(false);
    const state = JSON.parse(await readFile(path.join(home, "transcript-state.json"), "utf8"));
    expect(state.offsets[transcript]).toBe((await readFile(transcript)).length);

    const store = await Store.open(path.join(home, "db"));
    const events = await (await store.table(TABLES.events)).query().where("id = 'sd1'").toArray();
    const messages = await (await store.table(TABLES.messages))
      .query()
      .where("session_id = 'sess-sd'")
      .toArray();
    expect(events).toHaveLength(1);
    expect(messages.map((m) => m.id).sort()).toEqual(["sd-1#0#0", "sd-2#0#0"]);
    // the daemon migrated the tables it opened (ticket attribution columns)
    const cols = (await (await store.table(TABLES.events)).schema()).fields.map((f) => f.name);
    expect(cols).toEqual(expect.arrayContaining(["ticket", "step", "repo_id", "refs"]));
  }, 150_000);
});
