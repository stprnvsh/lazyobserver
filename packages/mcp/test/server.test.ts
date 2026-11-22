/**
 * Requirements encoded here:
 *  - MCP tool output is a handoff back into a Claude session: it is always
 *    redacted, whatever the capture-time redaction setting (rows captured
 *    with redaction off still hold raw secrets).
 * Drives the real server over an in-memory transport.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConfig, saveConfig, Store, TABLES } from "@lazyobserver/core";

import { createServer } from "../src/index.js";

let tmp: string;
let store: Store;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-mcpsrv-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  const cfg = await loadConfig();
  cfg.settings.redaction.enabled = false;
  await saveConfig(cfg);
  store = await Store.open();
  await store.ensureTables();
  await (await store.table(TABLES.codebaseMemory)).add([
    {
      id: "cm-secret",
      repo: "",
      scope: "global",
      kind: "gotcha",
      title: "deploy token",
      body: "use ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456 and tell ops@corp.example.com",
      status: "active",
      supersedes: "",
      created_at: 1,
      updated_at: 1,
      source_session: "s",
      vector: new Array(384).fill(0.1),
    },
  ]);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("mcp server", () => {
  it("redacts tool output even with capture redaction off", async () => {
    const server = createServer({ store, embedder: { embedOne: async () => new Array(384).fill(0.1) } });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    try {
      const res = await client.callTool({ name: "memory_search", arguments: { query: "deploy token" } });
      const text = (res.content as { text: string }[])[0].text;
      expect(text).toContain("deploy token");
      expect(text).toContain("[REDACTED:github-token]");
      expect(text).not.toContain("ghp_AbCd");
      expect(text).not.toContain("ops@corp.example.com");
    } finally {
      await client.close();
    }
  });
});
