/**
 * Requirements encoded here: memory_save and journal_note record the
 * session they were called from. They read CLAUDE_SESSION_ID, which Claude
 * Code never sets, so every row had "". The MCP server runs in the
 * session's cwd: the newest session of that repo active in the last 10 min
 * is the caller (CLAUDE_SESSION_ID still wins when set).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveMainRepo, Store, TABLES } from "@lazyobserver/core";

import { journalNote, memorySave } from "../src/handlers.js";

let tmp: string;
let store: Store;
const zero = new Array(384).fill(0);

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-mcp-sid-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"));
  store = await Store.open();
  await store.ensureTables();
  const repo = resolveMainRepo(process.cwd())!;
  const now = Date.now();
  const row = (id: string, ended: number, r = repo) => ({ id, started_at: ended - 1000, ended_at: ended, repo: r, workspace: "", branch: "", profile: "", surface: "", model: "", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "", vector: zero });
  await (await store.table(TABLES.sessions)).add([row("older", now - 60_000), row("newest", now - 5_000), row("elsewhere", now, "/other/repo"), row("stale", now - 3_600_000)]);
});
afterAll(() => {
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const written = () => readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("mem-")).map((f) => JSON.parse(readFileSync(path.join(tmp, "spool", f), "utf8")));

describe("session id of MCP writes", () => {
  it("is the newest active session of the server's repo", async () => {
    const ctx = { store, embedder: { embedOne: async () => zero } };
    await memorySave(ctx, { kind: "gotcha", title: "t", body: "b" });
    await journalNote(ctx, { text: "n" });
    const rows = written();
    expect(rows.find((w) => w.table === "codebase_memory").row.source_session).toBe("newest");
    expect(rows.find((w) => w.table === "daily_memory").row.session_id).toBe("newest");
  });
});
