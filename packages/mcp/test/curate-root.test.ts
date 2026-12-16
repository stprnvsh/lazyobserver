/**
 * Requirements encoded here (independent review): curate_ticket writes only
 * under one allowed root, ~/.lazyobserver/exports/knowledge or the folder
 * settings.knowledgeRoot names; any other path, and any "..", is refused
 * with an error result and nothing is written.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConfig, saveConfig, Store, TABLES } from "@lazyobserver/core";

import { createServer } from "../src/index.js";

let tmp: string;
let store: Store;
let client: Client;
const T = Date.parse("2026-12-10T09:00:00");
const note = { kind: "fact", title: "Exports stream", body: "b", targets: [], evidence: {} };

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lzo-mcp-root-"));
  process.env.LAZYOBSERVER_HOME = path.join(tmp, "home");
  await mkdir(path.join(tmp, "home", "spool"), { recursive: true });
  store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "s1", started_at: T, ended_at: T + 1, repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", profile: "", surface: "", model: "", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "", vector: new Array(384).fill(0), ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "", repo_id: "", ticket_source: "branch" },
  ]);
  const server = createServer({ store, embedder: { embedOne: async () => new Array(384).fill(0) } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "t", version: "0" });
  await client.connect(b);
});
afterAll(async () => {
  await client.close();
  store.close();
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const curate = async (out?: string) => {
  const r = await client.callTool({ name: "curate_ticket", arguments: { ticket: "CU-86c1abc2d", notes: [note], ...(out ? { out } : {}) } });
  return { text: (r.content as { text: string }[])[0].text, isError: r.isError === true };
};

describe("curate_ticket output root", () => {
  it("writes under the default root, also to a subfolder", async () => {
    expect((await curate()).isError).toBe(false);
    expect((await curate("inbox/be")).isError).toBe(false);
    expect(readdirSync(path.join(tmp, "home", "exports", "knowledge", "inbox", "be"))).toHaveLength(1);
  });

  it("refuses paths outside the root and any '..'", async () => {
    for (const out of [path.join(tmp, "elsewhere"), "../../escape", "inbox/../../x", "/etc"]) {
      const r = await curate(out);
      expect(r.isError, out).toBe(true);
    }
    expect(existsSync(path.join(tmp, "elsewhere"))).toBe(false);
    expect(existsSync(path.join(tmp, "home", "exports", "escape"))).toBe(false);
  });

  it("honours settings.knowledgeRoot", async () => {
    const cfg = await loadConfig();
    const root = path.join(tmp, "docs-agents-skills", "engineering", "knowledge");
    (cfg.settings as Record<string, unknown>).knowledgeRoot = root;
    await saveConfig(cfg);
    expect((await curate("inbox")).isError).toBe(false);
    expect(readdirSync(path.join(root, "inbox"))).toHaveLength(1);
    expect((await curate(path.join(tmp, "home", "exports", "knowledge"))).isError).toBe(true);
  });
});
