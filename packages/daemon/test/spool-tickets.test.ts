/**
 * Requirements encoded here (hook events, 12-16 audit):
 *  - a hook event gets the branch checked out at its cwd, the ticket, the
 *    repo id from the remote and the session's tagged step (0.1 % of events
 *    had a branch, none a ticket);
 *  - Bash events keep the command, its description and the head of the
 *    output only (they kept up to 8 KB of output: 481 MB of 830 MB), and
 *    the commits and PRs the command made land in the refs column first;
 *  - other tool calls drop the tool response, and long strings are cut;
 *  - a tag-*.json spool file (written by `lzo tag`) sets the session's
 *    ticket and step for its later events, and is recorded as a tag event.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { saveConfig, ConfigSchema, TABLES } from "@lazyobserver/core";

import { Attributor } from "../src/attribution.js";
import { Writer } from "../src/ingest/writer.js";
import { processSpoolOnce, slimPayload } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let home: string;
let repo: string;
const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0.1));

async function spool(name: string, payload: object, ts = 1_797_000_000_000): Promise<void> {
  await writeFile(path.join(home, "spool", name), `${JSON.stringify(payload)}\n{"_lzo":{"term":"vscode","ts":${ts}}}\n`);
}

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-spool-tix-")));
  home = path.join(tmp, "home");
  process.env.LAZYOBSERVER_HOME = home;
  mkdirSync(path.join(home, "spool"), { recursive: true });
  await saveConfig(ConfigSchema.parse({ workspaces: [{ name: "transcality" }] }));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "feat/CU-86c1abc2d-export"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/Transcality/planning_tool_frontend.git"]);
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("slimPayload", () => {
  it("keeps a Bash command, its description and the head of its output", () => {
    const big = "x".repeat(20_000);
    const p = slimPayload({
      hook_event_name: "PostToolUse", session_id: "s", cwd: "/r", tool_name: "Bash",
      transcript_path: "/t.jsonl",
      tool_input: { command: "npm test", description: "run tests", timeout: 5 },
      tool_response: { stdout: `ok\n${big}`, stderr: "warn", interrupted: false, isImage: false },
    });
    expect(p.tool_input).toEqual({ command: "npm test", description: "run tests" });
    expect(String((p.tool_response as Record<string, unknown>).stdout).length).toBeLessThanOrEqual(400);
    expect(JSON.stringify(p).length).toBeLessThan(1_000);
  });
  it("drops other tools' responses and cuts long strings", () => {
    const p = slimPayload({
      hook_event_name: "PostToolUse", session_id: "s", tool_name: "Read",
      tool_input: { file_path: "/r/a.ts", limit: 20 },
      tool_response: { file: { content: "y".repeat(50_000) } },
    });
    expect(p).not.toHaveProperty("tool_response");
    expect(p.tool_input).toEqual({ file_path: "/r/a.ts", limit: 20 });
    const stop = slimPayload({ hook_event_name: "Stop", session_id: "s", last_assistant_message: "z".repeat(5_000) });
    expect(String(stop.last_assistant_message).length).toBeLessThanOrEqual(301);
  });
  it("bounds nested arrays and objects too (Stop's background_tasks averaged 2.9 KB)", () => {
    const tasks = Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, description: "d".repeat(400), status: "running", meta: { log: "l".repeat(2_000) } }));
    const p = slimPayload({ hook_event_name: "SubagentStop", session_id: "s", background_tasks: tasks });
    expect(JSON.stringify(p).length).toBeLessThan(2_000);
    expect((p.background_tasks as unknown[]).length).toBeLessThanOrEqual(5);
  });

  it("keeps prompts and file edits whole (capPayload still bounds them)", () => {
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: "s", prompt: "p".repeat(3_000) };
    expect(slimPayload(prompt)).toEqual(prompt);
  });
});

describe("hook event redaction", () => {
  it("keeps the stored payload valid JSON when it scrubs inside quoted strings", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), embed);
    const secret = ["Qw", "8e", "Rt", "5y", "Ui", "3o", "Pa", "7s"].join("");
    await spool("evt-json1.json", {
      hook_event_name: "PostToolUse", session_id: "s-json", cwd: repo, tool_name: "Bash",
      tool_input: { command: `export PGPASSWORD="${secret}" && psql -c "select 'token: abcdefgh'"` },
      tool_response: { stdout: `{"api_key": "${secret}x"}`, stderr: "" },
    });
    await processSpoolOnce(writer, { attributor: new Attributor(path.join(home, "t2.json")) });
    const row = fake.rows(TABLES.events).find((e) => e.id === "json1")!;
    expect(() => JSON.parse(String(row.payload))).not.toThrow();
    expect(String(row.payload)).not.toContain(secret);
  });

  it("redacts field by field: a key block split across two fields cannot swallow the JSON between them", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), embed);
    await spool("evt-json2.json", {
      hook_event_name: "PostToolUse", session_id: "s-json", cwd: repo, tool_name: "Bash",
      tool_input: { command: "echo '-----BEGIN RSA PRIVATE KEY----- MIIEsynthetic'", description: "/r/key.pem" },
      tool_response: { stdout: "tail -----END RSA PRIVATE KEY-----", stderr: "" },
    });
    await processSpoolOnce(writer, { attributor: new Attributor(path.join(home, "t3.json")) });
    const row = fake.rows(TABLES.events).find((e) => e.id === "json2")!;
    const parsed = JSON.parse(String(row.payload));
    expect(parsed.tool_input.description).toBe("/r/key.pem");
    expect(parsed.tool_response.stdout).toContain("tail");
    expect(String(row.payload)).not.toContain("MIIEsynthetic");
  });
});

describe("hook events", () => {
  it("carry branch, ticket, repo id, step and refs; tags apply to later events", async () => {
    const fake = new FakeStore(0);
    const writer = new Writer(fake.asStore(), embed);
    const attributor = new Attributor(path.join(home, "session-tags.json"));
    await spool("evt-a.json", { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: repo, prompt: "go" });
    await spool("evt-b.json", {
      hook_event_name: "PostToolUse", session_id: "s1", cwd: repo, tool_name: "Bash",
      tool_input: { command: "git commit -m 'feat: x' && gh pr create --fill" },
      tool_response: { stdout: "[feat/CU-86c1abc2d-export 3f2a9c4] feat: x\nhttps://github.com/Transcality/planning_tool_frontend/pull/1340\n", stderr: "" },
    });
    await processSpoolOnce(writer, { attributor });
    await writeFile(path.join(home, "spool", "tag-1-ab.json"), JSON.stringify({ session_id: "s1", ticket: "CU-86c7over1", step: "review", ts: 1_797_000_000_500 }));
    await spool("evt-c.json", { hook_event_name: "Stop", session_id: "s1", cwd: repo });
    await processSpoolOnce(writer, { attributor });
    await processSpoolOnce(writer, { attributor });

    const ev = Object.fromEntries(fake.rows(TABLES.events).map((e) => [e.id, e]));
    expect(ev.a).toMatchObject({
      branch: "feat/CU-86c1abc2d-export", ticket: "CU-86c1abc2d", repo_id: "Transcality/planning_tool_frontend", step: "", workspace: "transcality",
    });
    expect(ev.b.refs).toBe("commit:3f2a9c4,pr:https://github.com/Transcality/planning_tool_frontend/pull/1340");
    expect(ev["tag-1-ab"]).toMatchObject({ kind: "tag", session_id: "s1", ticket: "CU-86c7over1", step: "review" });
    expect(ev.c).toMatchObject({ ticket: "CU-86c7over1", step: "review" });
    expect((await readdir(path.join(home, "spool"))).filter((f) => !f.startsWith("."))).toEqual([]);
    const [s] = fake.rows(TABLES.sessions);
    expect(s).toMatchObject({ ticket: "CU-86c7over1", step: "review", ticket_source: "tag" });
  });
});
