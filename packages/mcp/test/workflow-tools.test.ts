/**
 * Requirements encoded here (the MCP contract with the workflow, docs/WORKFLOW.md):
 *  - the server lists ticket_recall, curate_ticket, area_recall, decisions,
 *    handoff and health next to the memory tools;
 *  - ticket_recall returns the ticket's recall as markdown, or JSON with
 *    format: "json"; a malformed id is an error result, not a crash;
 *  - curate_ticket without notes returns the material and the note schema
 *    (the calling agent distils); with notes it validates them against the
 *    store and writes the files to `out`, returning their paths;
 *  - area_recall and decisions filter; handoff returns lzo.handoff.v1;
 *    health returns the graded checks;
 *  - every answer is redacted.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Store, TABLES } from "@lazyobserver/core";

import { createServer } from "../src/index.js";

let tmp: string;
let store: Store;
let client: Client;
const T = Date.parse("2026-12-10T09:00:00");
const zero = new Array(384).fill(0);
const SECRET = ["Bb", "4n", "Yy", "9u", "Cc", "2i", "Ee", "6o"].join("");

const call = async (name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  return { text: (res.content as { text: string }[])[0].text, isError: res.isError === true };
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-mcp-wf-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
  store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "sess-0001", started_at: T, ended_at: T + 3_600_000, repo: "/r/be", workspace: "", branch: "feat/CU-86c1abc2d-export", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "streamed the export", vector: zero, ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "build", repo_id: "T/be", ticket_source: "branch" },
  ]);
  await (await store.table(TABLES.events)).add([
    { id: "f1", ts: T + 60_000, session_id: "sess-0001", surface: "cli", actor: "user", kind: "prompt", repo: "/r/be", workspace: "", branch: "feat/CU-86c1abc2d-export", task_id: "", payload: JSON.stringify({ prompt: `export with password=${SECRET}` }), tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "build", repo_id: "T/be", refs: "commit:3f2a9c4" },
    { id: "f2", ts: T + 90_000, session_id: "sess-0001", surface: "cli", actor: "agent", kind: "file_edit", repo: "/r/be", workspace: "", branch: "feat/CU-86c1abc2d-export", task_id: "", payload: JSON.stringify({ tool_input: { file_path: "/r/be/apisim/views/export.py" } }), tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "build", repo_id: "T/be", refs: "" },
  ]);
  await (await store.table(TABLES.messages)).add([
    { id: "m1", session_id: "sess-0001", ts: T + 30_000, role: "user", seq: 0, content: "stream the export", repo: "/r/be", profile: "w", vector: zero, branch: "feat/CU-86c1abc2d-export", ticket: "CU-86c1abc2d" },
  ]);
  await (await store.table(TABLES.decisions)).add([
    { id: "d1", date: "2026-12-10", session_id: "sess-0001", repo: "/r/be", context: "Export format", options: "[]", choice: "csv", rationale: "Excel", proposed_by: "user", decided_by: "user", links: JSON.stringify({ tickets: ["CU-86c1abc2d"] }), vector: zero },
  ]);
  const server = createServer({ store, embedder: { embedOne: async () => new Array(384).fill(0.1) } });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
});
afterAll(async () => {
  await client.close();
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("workflow MCP tools", () => {
  it("are listed", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["ticket_recall", "curate_ticket", "area_recall", "decisions", "handoff", "health"]));
  });

  it("ticket_recall: markdown, JSON, and an error result for a bad id", async () => {
    const md = await call("ticket_recall", { ticket: "CU-86c1abc2d" });
    expect(md.text).toContain("# CU-86c1abc2d");
    expect(md.text).toContain("password=[REDACTED]");
    expect(md.text).not.toContain(SECRET);
    const j = JSON.parse((await call("ticket_recall", { ticket: "cu-86c1abc2d", format: "json" })).text);
    expect(j.commits).toEqual(["3f2a9c4"]);
    expect((await call("ticket_recall", { ticket: "nope" })).isError).toBe(true);
  });

  it("curate_ticket: material first, then validated notes written to out", async () => {
    const m = await call("curate_ticket", { ticket: "CU-86c1abc2d" });
    expect(m.text).toContain("story_status");
    expect(m.text).toContain("stream the export");
    const out = path.join(tmp, "exports", "knowledge", "inbox"); // under the notes root
    const w = await call("curate_ticket", {
      ticket: "CU-86c1abc2d",
      out: "inbox",
      notes: [{ kind: "fact", title: "Exports stream", body: "via StreamingHttpResponse", targets: ["plan-backend-endpoints"], evidence: { sessions: ["sess-000"], commits: ["3f2a9c4"] } }],
    });
    expect(w.text).toContain("1 note(s) written");
    expect(readdirSync(out)).toEqual(["CU-86c1abc2d-fact-exports-stream.md"]);
    expect(readFileSync(path.join(out, "CU-86c1abc2d-fact-exports-stream.md"), "utf8")).toContain("    - id: sess-0001");
  });

  it("area_recall, decisions, handoff and health answer", async () => {
    expect((await call("area_recall", { paths: ["apisim/views"] })).text).toContain("CU-86c1abc2d");
    expect((await call("decisions", { ticket: "CU-86c1abc2d" })).text).toContain("Export format");
    const h = JSON.parse((await call("handoff", { ticket: "CU-86c1abc2d" })).text);
    expect(h.schema).toBe("lzo.handoff.v1");
    expect((await call("health", {})).text).toMatch(/lazyobserver health: (OK|WARN|FAIL)/);
  });
});
