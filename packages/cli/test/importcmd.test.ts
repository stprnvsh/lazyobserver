/**
 * Requirements encoded here (`lzo import claude-memory` keeps up with the
 * memory dir instead of being a one-off):
 *  - Re-importing is idempotent: ids derive from the file path.
 *  - A memory whose source file disappeared is marked superseded, once; the
 *    other imported memories and non-imported memories stay unchanged.
 * Rows go through the daemon's real spool ingest, as in production.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { saveConfig, ConfigSchema, Store, TABLES } from "@lazyobserver/core";

import { Writer } from "../../daemon/src/ingest/writer.js";
import { processSpoolOnce } from "../../daemon/src/spool.js";
import { importClaudeMemory } from "../src/commands/importcmd.js";

let tmp: string;
let store: Store;
let writer: Writer;
let memDir: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-import-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
  const claudeDir = path.join(tmp, "claude");
  memDir = path.join(claudeDir, "projects", "-r-django", "memory");
  await mkdir(memDir, { recursive: true });
  await saveConfig(
    ConfigSchema.parse({
      profiles: [{ name: "work", claudeConfigDir: claudeDir }],
      workspaces: [{ name: "transcality", repos: ["/r/django"] }],
    }),
  );
  for (const name of ["a", "b", "c"]) {
    await writeFile(
      path.join(memDir, `${name}.md`),
      `---\nname: ${name}\ndescription: memory ${name}\ntype: project\n---\nbody of ${name}\n`,
    );
  }
  await writeFile(path.join(memDir, "MEMORY.md"), "# index\n");
  store = await Store.open();
  await store.ensureTables();
  writer = new Writer(store, async (texts) => texts.map(() => new Array(384).fill(0.1)));
  await (await store.table(TABLES.codebaseMemory)).add([
    {
      id: "mem-eod-1",
      repo: "/r/django",
      scope: "repo",
      kind: "gotcha",
      title: "not imported",
      body: "from eod",
      status: "active",
      supersedes: "",
      created_at: 1,
      updated_at: 1,
      source_session: "eod-2026-07-10",
      vector: new Array(384).fill(0.1),
    },
  ]);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const rows = async (): Promise<Record<string, unknown>[]> =>
  (
    (await (await store.table(TABLES.codebaseMemory))
      .query()
      .select(["id", "title", "body", "status", "updated_at"])
      .toArray()) as Record<string, unknown>[]
  ).sort((x, y) => String(x.title).localeCompare(String(y.title)));

describe("import claude-memory", () => {
  it("is idempotent and supersedes memories whose file is gone", async () => {
    await importClaudeMemory(store);
    await processSpoolOnce(writer);
    const first = await rows();
    expect(first.map((r) => [r.title, r.status])).toEqual([
      ["memory a", "active"],
      ["memory b", "active"],
      ["memory c", "active"],
      ["not imported", "active"],
    ]);

    await importClaudeMemory(store);
    await processSpoolOnce(writer);
    expect(await rows()).toEqual(first);

    await rm(path.join(memDir, "b.md"));
    await importClaudeMemory(store);
    await processSpoolOnce(writer);
    const after = await rows();
    expect(after.map((r) => [r.title, r.status])).toEqual([
      ["memory a", "active"],
      ["memory b", "superseded"],
      ["memory c", "active"],
      ["not imported", "active"],
    ]);
    expect(after[0]).toEqual(first[0]);
    expect(after[2]).toEqual(first[2]);
    expect(after[3]).toEqual(first[3]);

    await importClaudeMemory(store); // superseding happens once
    await processSpoolOnce(writer);
    expect(await rows()).toEqual(after);
  });
});
