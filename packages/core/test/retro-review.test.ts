/**
 * Requirements encoded here (independent review of lzo redact --retro):
 *  - a JSON payload is redacted field by field and stays valid JSON;
 *  - a scrubbed value is removed elsewhere only when it is token-shaped with
 *    a digit, on word boundaries, and never from paths: "Authentication"
 *    and "SessionAuthentication" stay, file paths stay;
 *  - duplicate ids are collapsed once and never multiplied by a rewrite
 *    (the live store had 25 duplicated prompt ids and 1 duplicated session);
 *  - values can be taken from a pre-cutover clone, so a run killed midway
 *    is completed by running it again;
 *  - verifyRedaction reports row counts, JSON validity, path changes and
 *    known values left.
 * Secrets are synthetic and assembled at runtime.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collapseDuplicates, retroRedact, retroSnapshot, verifyRedaction } from "../src/retro.js";
import { Store, TABLES } from "../src/store/index.js";

const SECRET = ["Kq", "4w", "Ze", "8r", "Tt", "2y", "Uu", "6i"].join("") + "Op9";
const vec = (): number[] => new Array(384).fill(0.1);
let dir: string;
let store: Store;

const ev = (id: string, payload: unknown, extra: Record<string, unknown> = {}) => ({
  id, ts: 1, session_id: "s", surface: "cli", actor: "agent", kind: "command", repo: "/r", workspace: "", branch: "", task_id: "",
  payload: JSON.stringify(payload), tokens_in: 0, tokens_out: 0, cost_usd: 0, ...extra,
});

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-retro-review-"));
  store = await Store.open(path.join(dir, "db"));
  await store.ensureTables();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const rows = async (t: string) => (await store.table(t as never)).query().toArray();

describe("retroRedact on JSON payloads and plain words", () => {
  it("keeps payloads valid, paths and identifiers intact", async () => {
    await (await store.table(TABLES.events)).add([
      ev("e1", { tool_input: { command: `export PGPASSWORD="${SECRET}" && psql`, file_path: "/r/app/x.py" } }),
      ev("e2", { tool_input: { command: `echo ${SECRET}; echo ${SECRET}x; echo pre${SECRET}` } }),
      ev("e3", { text: 'DRF "Basic Authentication" and SessionAuthentication, quoted \\"x\\"' }),
    ]);
    await (await store.table(TABLES.messages)).add([
      { id: "m1", session_id: "s", ts: 1, role: "user", seq: 0, content: "use Basic Authentication", repo: "/r", profile: "", vector: vec() },
    ]);
    const before = await retroSnapshot(store);
    const r = await retroRedact(store);
    const byId = Object.fromEntries((await rows(TABLES.events)).map((e) => [e.id, JSON.parse(String(e.payload))]));
    expect(byId.e1.tool_input.command).toBe('export PGPASSWORD="[REDACTED]" && psql');
    expect(byId.e1.tool_input.file_path).toBe("/r/app/x.py"); // paths are never rewritten (see the identifiers test)
    expect(byId.e2.tool_input.command).toBe(`echo [REDACTED]; echo ${SECRET}x; echo pre${SECRET}`); // word boundaries
    expect(byId.e3.text).toBe('DRF "Basic Authentication" and SessionAuthentication, quoted \\"x\\"');
    expect((await rows(TABLES.messages))[0].content).toBe("use Basic Authentication");
    const v = await verifyRedaction(store, { before, values: r.values, collapsed: r.collapsed });
    expect(v).toMatchObject({ countsEqual: true, invalidJsonAfter: 0, pathsUnchanged: true, valuesLeft: 0 });
  });

  it("propagates only values with a digit", async () => {
    await (await store.table(TABLES.events)).add([
      ev("w1", { cmd: "token=Authentication" }),
      ev("w2", { cmd: "SessionAuthentication and Authentication" }),
    ]);
    await retroRedact(store);
    const byId = Object.fromEntries((await rows(TABLES.events)).map((e) => [e.id, JSON.parse(String(e.payload))]));
    expect(byId.w2.cmd).toBe("SessionAuthentication and Authentication");
  });
});

describe("identifiers are never propagated", () => {
  it("leaves UUIDs, hex ids, session ids and path parts alone everywhere", async () => {
    // on a live clone a session UUID caught by an assignment pattern was then
    // removed from 74k messages and every scratchpad path that named it
    const sid = "0e0b6a8e-6919-489b-8c9f-6fe80bcd24c6";
    const hex = "3f2a9c4e1b7d8a6f5e4c3b2a19";
    const named = "Abc123Def456Gh"; // also the name of a folder in a path
    await (await store.table(TABLES.events)).add([
      ev("i1", { cmd: `SESSION_TOKEN=${sid} and token: ${hex} and secret=${named}` }, { session_id: sid }),
      ev("i2", { cmd: `see ${sid} ${hex} ${named}`, cwd: `/work/${named}/x` }, { session_id: sid }),
    ]);
    await (await store.table(TABLES.messages)).add([
      { id: "mi", session_id: sid, ts: 1, role: "user", seq: 0, content: `scratchpad /tmp/${sid}/x and ${hex}`, repo: "/r", profile: "", vector: vec() },
    ]);
    const r = await retroRedact(store);
    expect([...r.values]).toEqual([]);
    const i2 = JSON.parse(String((await rows(TABLES.events)).find((e) => e.id === "i2")!.payload));
    expect(i2.cmd).toBe(`see ${sid} ${hex} ${named}`);
    expect((await rows(TABLES.messages)).find((m) => m.id === "mi")!.content).toBe(`scratchpad /tmp/${sid}/x and ${hex}`);
  });
});

describe("path fragments are never propagated", () => {
  it("leaves a value alone that is part of a path or a repo anywhere", async () => {
    // on a live clone 786 values were propagated, many of them path
    // fragments (\"wt/lzo-1216-data\") that also sat inside cwd and repo
    const frag = "wt/lzo-1216-data";
    await (await store.table(TABLES.events)).add([
      ev("f1", { cmd: `secret=${frag}` }),
      ev("f2", { cmd: `cd ~/${frag} && ls`, cwd: `/Users/a/${frag}` }),
    ]);
    const r = await retroRedact(store);
    expect([...r.values]).toEqual([]);
    const f2 = JSON.parse(String((await rows(TABLES.events)).find((e) => e.id === "f2")!.payload));
    expect(f2.cmd).toBe(`cd ~/${frag} && ls`);
  });
});

describe("payloads stored as invalid JSON", () => {
  it("become valid by wrapping their (redacted) text, so every payload parses", async () => {
    // 1,280 live payloads captured since 11-23 were stored broken by the old
    // capture-time redaction; their text is kept, as one string field
    const tbl = await store.table(TABLES.events);
    const broken = `{"tool_input":{"command":"export PGPASSWORD=\\"${SECRET}\\PGPASSWORD=\\[REDACTED]\\" && x"}}`;
    await tbl.add([{ ...ev("bad", {}), payload: broken }]);
    expect(() => JSON.parse(broken)).toThrow();
    const before = await retroSnapshot(store);
    expect(before.invalidJson).toBe(1);
    const r = await retroRedact(store);
    const [row] = await (await store.table(TABLES.events)).query().where("id = 'bad'").toArray();
    const parsed = JSON.parse(String(row.payload));
    expect(parsed._invalid_json).toContain("export PGPASSWORD=");
    expect(String(row.payload)).not.toContain(SECRET);
    const v = await verifyRedaction(store, { before, values: r.values, collapsed: r.collapsed });
    expect(v).toMatchObject({ invalidJsonAfter: 0, countsEqual: true });
  });
});

describe("duplicate ids", () => {
  it("are collapsed once and not multiplied by a rewrite", async () => {
    const tbl = await store.table(TABLES.events);
    await tbl.add([ev("p1", { prompt: `password=${SECRET}` }, { kind: "prompt" })]);
    await tbl.add([ev("p1", { prompt: `password=${SECRET}` }, { kind: "prompt" })]);
    await tbl.add([ev("p2", { prompt: "hello" }, { kind: "prompt" })]);
    const sessions = await store.table(TABLES.sessions);
    const s = (ended: number) => ({ id: "s1", started_at: 1, ended_at: ended, repo: "", workspace: "", branch: "", profile: "", surface: "", model: "", tokens_in: 5, tokens_out: 5, cost_usd: 0, summary: "", vector: vec() });
    await sessions.add([s(10)]);
    await sessions.add([s(20)]);
    expect(await collapseDuplicates(store)).toEqual({ [TABLES.events]: 1, [TABLES.sessions]: 1 });
    expect((await rows(TABLES.sessions)).map((x) => x.ended_at)).toEqual([20]); // the newest kept
    await retroRedact(store);
    await retroRedact(store);
    expect(await (await store.table(TABLES.events)).countRows()).toBe(2);
    expect(await collapseDuplicates(store)).toEqual({});
  });
});

describe("resuming", () => {
  it("a run killed midway is completed by running again with the clone's values", async () => {
    const tbl = await store.table(TABLES.events);
    await tbl.add(Array.from({ length: 30 }, (_, i) => ev(`a${i}`, { cmd: i === 0 ? `PGPASSWORD=${SECRET}` : `echo ${SECRET} ${i}` })));
    const clone = path.join(dir, "clone");
    cpSync(path.join(dir, "db"), clone, { recursive: true });
    const before = await retroSnapshot(store);
    // killed after its first write batch, which held the only labelled occurrence
    await expect(
      retroRedact(store, { writeBatch: 1, onBatch: () => { throw new Error("killed"); } }),
    ).rejects.toThrow("killed");
    const cloneStore = await Store.open(clone);
    const r = await retroRedact(store, { valuesFrom: cloneStore });
    cloneStore.close();
    const left = (await rows(TABLES.events)).filter((e) => String(e.payload).includes(SECRET));
    expect(left).toEqual([]);
    const v = await verifyRedaction(store, { before, values: r.values, collapsed: r.collapsed });
    expect(v).toMatchObject({ countsEqual: true, invalidJsonAfter: 0, valuesLeft: 0 });
  });
});

describe("verifyAgainstClone", () => {
  it("passes when nothing was lost and no value is left, fails otherwise", async () => {
    const { verifyAgainstClone } = await import("../src/retro.js");
    const tbl = await store.table(TABLES.events);
    await tbl.add([
      ev("k1", { cmd: `PGPASSWORD=${SECRET}`, file_path: "/r/a.py" }),
      ev("k2", { cmd: `echo ${SECRET}` }),
      ev("k3", { cmd: "ok" }),
    ]);
    const clone = path.join(dir, "clone");
    cpSync(path.join(dir, "db"), clone, { recursive: true });
    await retroRedact(store);
    await (await store.table(TABLES.events)).add([ev("new", { cmd: "captured after the cutover" })]);
    const c = await Store.open(clone);
    const good = await verifyAgainstClone(store, c);
    expect(good).toMatchObject({ ok: true, valuesLeft: 0, pathsKept: true, rowsLost: {}, invalidJsonLive: 0 });
    await (await store.table(TABLES.events)).add([ev("leak", { cmd: `again ${SECRET}` })]);
    await (await store.table(TABLES.events)).delete("id = 'k3'");
    const bad = await verifyAgainstClone(store, c);
    c.close();
    expect(bad).toMatchObject({ ok: false, valuesLeft: 1, rowsLost: { [TABLES.events]: 1 } });
  });
});
