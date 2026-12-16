/**
 * Requirements encoded here (transcripts, ticket attribution and usage):
 *  - messages carry the line's branch and ticket; the session row carries
 *    ticket, tickets, ticket_source and repo_id;
 *  - a session on a branch without a ticket takes the one ticket a typed
 *    prompt named;
 *  - a message's usage repeated on each of its lines counts once, and the
 *    cache tokens reach the usage ledger row;
 *  - files tracked counts every root, not only the last one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ConfigSchema, TABLES } from "@lazyobserver/core";

import { Attributor } from "../src/attribution.js";
import { Writer } from "../src/ingest/writer.js";
import { TranscriptTailer } from "../src/transcript/tailer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let repo: string;
const cfg = ConfigSchema.parse({ workspaces: [{ name: "transcality" }] });
const embed = async (t: string[]): Promise<number[][]> => t.map(() => new Array(384).fill(0.2));

function line(o: Record<string, unknown>): string {
  return JSON.stringify({ sessionId: "s-t", cwd: repo, timestamp: "2026-12-16T10:00:00.000Z", ...o }) + "\n";
}
const user = (uuid: string, text: string, gitBranch: string) =>
  line({ type: "user", uuid, gitBranch, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (uuid: string, msgId: string, block: object, out: number, gitBranch: string) =>
  line({
    type: "assistant",
    uuid,
    gitBranch,
    message: {
      id: msgId,
      role: "assistant",
      model: "claude-opus-5-5",
      usage: { input_tokens: 4, output_tokens: out, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 },
      content: [block],
    },
  });

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-tail-tix-")));
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  mkdirSync(path.join(tmp, "home"));
  repo = path.join(tmp, "django_base_login");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "dev"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Transcality/django_base_login.git"]);
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("tailer ticket attribution and usage", () => {
  it("attributes messages and sessions and counts usage once", async () => {
    const store = new FakeStore(0);
    const writer = new Writer(store.asStore(), embed);
    const roots = [
      { profile: "work", dir: path.join(tmp, "p1") },
      { profile: "other", dir: path.join(tmp, "p2") },
    ];
    const tailer = new TranscriptTailer(roots, writer, () => cfg, { attributor: new Attributor(path.join(tmp, "tags.json")) });
    await tailer.loadState();
    await tailer.sweep();
    await mkdir(path.join(tmp, "p1", "x"), { recursive: true });
    await mkdir(path.join(tmp, "p2", "y"), { recursive: true });
    await writeFile(path.join(tmp, "p2", "y", "other.jsonl"), "");
    await writeFile(
      path.join(tmp, "p1", "x", "s-t.jsonl"),
      user("u1", "let us plan CU-86c5plan1 first", "dev") +
        assistant("a1", "msg_1", { type: "thinking", thinking: "hmm" }, 2, "dev") +
        assistant("a2", "msg_1", { type: "text", text: "planned" }, 50, "dev") +
        user("u2", "now build it", "feat/CU-86c1abc2d-export") +
        assistant("a3", "msg_2", { type: "text", text: "built" }, 7, "feat/CU-86c1abc2d-export"),
    );
    await tailer.sweep();
    await writer.flush();

    const msgs = Object.fromEntries(store.rows(TABLES.messages).map((m) => [m.id, [m.branch, m.ticket]]));
    expect(msgs["u1#0#0"]).toEqual(["dev", "CU-86c5plan1"]);
    expect(msgs["a2#0#0"]).toEqual(["dev", "CU-86c5plan1"]);
    expect(msgs["u2#0#0"]).toEqual(["feat/CU-86c1abc2d-export", "CU-86c1abc2d"]);

    const [s] = store.rows(TABLES.sessions);
    expect(s).toMatchObject({
      ticket: "CU-86c1abc2d",
      tickets: "CU-86c5plan1,CU-86c1abc2d",
      ticket_source: "branch",
      repo_id: "Transcality/django_base_login",
      tokens_in: 8,
      tokens_out: 57,
    });
    const usage = store.rows(TABLES.events).filter((e) => e.kind === "usage");
    expect(usage.map((u) => u.id).sort()).toEqual(["use-msg_1", "use-msg_2"]);
    expect(JSON.parse(String(usage.find((u) => u.id === "use-msg_1")!.payload))).toMatchObject({ cache_read: 9000, cache_creation: 300 });
    expect(tailer.counters.filesTracked).toBe(2);
  });
});
