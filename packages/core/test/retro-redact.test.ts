/**
 * Requirements encoded here (`lzo redact --retro`):
 *  - every stored text column of every table is re-scrubbed with the
 *    current patterns; ids, numbers and vectors are kept, row counts too;
 *  - nothing unredacted is left anywhere under the db directory: not in an
 *    older table version, not in a full-text index (byte scan of every file);
 *  - text files under exports/ and logs/ are re-scrubbed in place;
 *  - a dry run counts without writing;
 *  - a second run finds nothing more.
 * Secrets are synthetic and assembled at runtime.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { retroRedact, retroRedactFiles } from "../src/retro.js";
import { Store, TABLES } from "../src/store/index.js";

const SECRET = ["Zq", "9x", "Lm", "Ww", "4r", "Tt", "Pp", "7k", "Hh", "2j"].join("") + "QQ88vvBB";
const vec = (x: number): number[] => Array.from({ length: 384 }, (_, i) => (i === 0 ? x : 0));

let dir: string;
let store: Store;

function filesUnder(root: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(path.join(e.parentPath, e.name));
  }
  return out;
}
function bytesContain(root: string, needle: string): string[] {
  return filesUnder(root).filter((f) => readFileSync(f).includes(Buffer.from(needle)));
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-retro-"));
  store = await Store.open(path.join(dir, "db"));
  await store.ensureTables();
  await (await store.table(TABLES.messages)).add([
    { id: "m1", session_id: "s1", ts: 1, role: "user", seq: 0, content: `export PGPASSWORD=${SECRET} now`, repo: "/r", profile: "p", vector: vec(0.5) },
    { id: "m2", session_id: "s1", ts: 2, role: "assistant", seq: 0, content: "nothing secret here", repo: "/r", profile: "p", vector: vec(0.25) },
  ]);
  await (await store.table(TABLES.events)).add([
    { id: "e1", ts: 1, session_id: "s1", surface: "cli", actor: "agent", kind: "command", repo: "/r", workspace: "", branch: "", task_id: "", payload: JSON.stringify({ tool_input: { command: `curl -H "Authorization: Bearer ${SECRET}xyz"` } }), tokens_in: 0, tokens_out: 0, cost_usd: 0 },
  ]);
  await (await store.table(TABLES.codebaseMemory)).add([
    { id: "c1", repo: "/r", scope: "repo", kind: "gotcha", title: "db", body: `postgres://app:${SECRET}@db:5432/x`, status: "active", supersedes: "", created_at: 1, updated_at: 1, source_session: "", vector: vec(0.1) },
  ]);
  await store.createFtsIndexes();
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("retroRedact", () => {
  it("dry run counts the rows it would change and writes nothing", async () => {
    const before = await (await store.table(TABLES.messages)).version();
    const r = await retroRedact(store, { dryRun: true });
    expect(r.tables.messages.changed).toBe(1);
    expect(r.tables.events.changed).toBe(1);
    expect(r.tables.codebase_memory.changed).toBe(1);
    expect(await (await store.table(TABLES.messages)).version()).toBe(before);
    expect(bytesContain(path.join(dir, "db"), SECRET).length).toBeGreaterThan(0);
  });

  it("scrubs every table, keeps ids, vectors and row counts, and leaves no copy on disk", async () => {
    expect(bytesContain(path.join(dir, "db"), SECRET).length).toBeGreaterThan(0);
    const r = await retroRedact(store);
    expect(r.tables.messages).toMatchObject({ scanned: 2, changed: 1 });
    expect(r.totalChanged).toBe(3);

    const msgs = await (await store.table(TABLES.messages)).query().toArray();
    expect(msgs).toHaveLength(2);
    const m1 = msgs.find((m) => m.id === "m1")!;
    expect(m1.content).toBe("export PGPASSWORD=[REDACTED] now");
    expect(Array.from(m1.vector as Float32Array)[0]).toBeCloseTo(0.5);
    expect(msgs.find((m) => m.id === "m2")!.content).toBe("nothing secret here");
    const ev = await (await store.table(TABLES.events)).query().toArray();
    expect(JSON.parse(String(ev[0].payload)).tool_input.command).toContain("Bearer [REDACTED]");
    const mem = await (await store.table(TABLES.codebaseMemory)).query().toArray();
    expect(mem[0].body).toBe("postgres://app:[REDACTED]@db:5432/x");

    // not in an older version, not in an FTS index: no file holds the bytes
    expect(bytesContain(path.join(dir, "db"), SECRET)).toEqual([]);
    // full-text search still works after the index rebuild
    const hits = await (await store.table(TABLES.messages)).query().fullTextSearch("secret").toArray();
    expect(hits.map((h) => h.id)).toEqual(["m2"]);
  });

  it("leaves no copy when only a few rows of a big table change", async () => {
    // a mergeInsert soft-deletes the old row; compaction rewrites a fragment
    // only above 10 % deleted rows, so on the copy 67 of 300 sampled secrets
    // stayed on disk inside fragments whose few changed rows were masked
    const tbl = await store.table(TABLES.messages);
    await tbl.add(
      Array.from({ length: 200 }, (_, i) => ({
        id: `bulk${i}`, session_id: "s2", ts: 10 + i, role: "assistant", seq: 0, content: `ordinary text number ${i}`, repo: "/r", profile: "p", vector: vec(0.3),
      })),
    );
    await tbl.add([{ id: "late", session_id: "s2", ts: 999, role: "user", seq: 0, content: `token=${SECRET} late`, repo: "/r", profile: "p", vector: vec(0.3) }]);
    // one big fragment holding the secret, as after a nightly compaction
    await store.optimizeChanged({ [TABLES.messages]: -1 }, 0);
    expect(bytesContain(path.join(dir, "db"), SECRET).length).toBeGreaterThan(0);
    await retroRedact(store);
    expect(bytesContain(path.join(dir, "db"), SECRET)).toEqual([]);
    const after = await store.table(TABLES.messages);
    expect(await after.countRows()).toBe(203);
    const hits = await after.query().fullTextSearch("ordinary").limit(500).toArray();
    expect(hits).toHaveLength(200);
  });

  it("also removes a scrubbed value where it appears without its label", async () => {
    // on a copy of the live store, 75 of 300 sampled scrubbed values were
    // still present in other rows that named them bare (psql ... VALUE)
    await (await store.table(TABLES.messages)).add([
      { id: "bare", session_id: "s3", ts: 5, role: "assistant", seq: 0, content: `connect with ${SECRET} as the password`, repo: "/r", profile: "p", vector: vec(0.2) },
      { id: "glued", session_id: "s3", ts: 6, role: "assistant", seq: 0, content: `it ends in ${SECRET}. and https://x.example/${SECRET}/y`, repo: "/r", profile: "p", vector: vec(0.2) },
    ]);
    const exp = path.join(dir, "exports");
    mkdirSync(exp, { recursive: true });
    writeFileSync(path.join(exp, "day.md"), `used ${SECRET} today\n`);
    const r = await retroRedact(store);
    const bare = (await (await store.table(TABLES.messages)).query().where("id = 'bare'").toArray())[0];
    expect(bare.content).toBe("connect with [REDACTED] as the password");
    const glued = (await (await store.table(TABLES.messages)).query().where("id = 'glued'").toArray())[0];
    expect(glued.content).toBe("it ends in [REDACTED]. and https://x.example/[REDACTED]/y");
    expect(r.knownValues).toBeGreaterThan(0);
    expect(retroRedactFiles([exp], r.values)).toEqual({ scanned: 1, changed: 1 });
    expect(readFileSync(path.join(exp, "day.md"), "utf8")).toBe("used [REDACTED] today\n");
    expect(bytesContain(path.join(dir, "db"), SECRET)).toEqual([]);
  });

  it("finds nothing more on a second run", async () => {
    await retroRedact(store);
    const again = await retroRedact(store);
    expect(again.totalChanged).toBe(0);
  });
});

describe("retroRedactFiles", () => {
  it("re-scrubs text files in place and leaves clean ones untouched", () => {
    const exp = path.join(dir, "exports");
    mkdirSync(exp);
    writeFileSync(path.join(exp, "day-2026-12-01.md"), `# day\nused token=${SECRET} here\n`);
    writeFileSync(path.join(exp, "clean.md"), "# clean\n");
    const cleanMtime = statSync(path.join(exp, "clean.md")).mtimeMs;
    const r = retroRedactFiles([exp]);
    expect(r).toEqual({ scanned: 2, changed: 1 });
    expect(readFileSync(path.join(exp, "day-2026-12-01.md"), "utf8")).toBe("# day\nused token=[REDACTED] here\n");
    expect(statSync(path.join(exp, "clean.md")).mtimeMs).toBe(cleanMtime);
  });
});
