/**
 * Requirements encoded here:
 *  - gatherDayMaterial pulls exactly the requested day: sessions, event
 *    stats, edited files, journal notes, and a capped ordered narrative.
 *  - parseDistillation tolerates fences/prose around the JSON and fills
 *    missing keys safely.
 *  - offlineDistillation produces a real day doc with zero LLM.
 *  - applyDistillation writes ONLY spool files (single-writer invariant).
 *  - Memory and decision ids derive from (date, kind, normalized title), so
 *    re-running eod for a date updates rows instead of duplicating them.
 *  - The narrative covers the whole day within budget: every session with
 *    enough chunks is represented, thinking and injected text never reach
 *    the prompt, exact repeats appear once.
 *  - The exported day doc file is redacted even with capture redaction off.
 *  - The distill prompt (a handoff to claude -p) is always redacted.
 *  - The distiller's own sessions (run in the distill work dir) are not
 *    material for the next eod, even if they were captured.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  distillWorkDir,
  loadConfig,
  saveConfig,
  Store,
  TABLES,
} from "@lazyobserver/core";

// the daemon's real ingest path, so row counts are what the store would hold
import { Writer } from "../../daemon/src/ingest/writer.js";
import { processSpoolOnce } from "../../daemon/src/spool.js";
import {
  applyDistillation,
  buildDistillPrompt,
  eodRecordId,
  gatherDayMaterial,
  offlineDistillation,
  parseDistillation,
  writeDayDocExport,
} from "../src/lib/eod.js";

let tmp: string;
let store: Store;
const DAY = "2026-07-10";
const T0 = Date.parse(`${DAY}T09:00:00`);

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-eod-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
  store = await Store.open();
  await store.ensureTables();

  await (await store.table(TABLES.sessions)).add([
    {
      id: "s-1",
      started_at: T0,
      ended_at: T0 + 45 * 60_000,
      repo: "/r/django",
      workspace: "transcality",
      branch: "fix/webhook",
      profile: "work",
      surface: "vscode",
      model: "claude-opus-4-8",
      tokens_in: 1000,
      tokens_out: 400,
      cost_usd: 0.5,
      summary: "",
      vector: new Array(384).fill(0),
    },
    {
      // previous day — must NOT be gathered
      id: "s-old",
      started_at: T0 - 86_400_000,
      ended_at: T0 - 86_000_000,
      repo: "/r/django",
      workspace: "transcality",
      branch: "old",
      profile: "work",
      surface: "cli",
      model: "",
      tokens_in: 1,
      tokens_out: 1,
      cost_usd: 0,
      summary: "",
      vector: new Array(384).fill(0),
    },
  ]);
  await (await store.table(TABLES.events)).add([
    {
      id: "e-1",
      ts: T0 + 60_000,
      session_id: "s-1",
      surface: "vscode",
      actor: "agent",
      kind: "file_edit",
      repo: "/r/django",
      workspace: "transcality",
      branch: "",
      task_id: "",
      payload: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "/r/django/app.py" } }),
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
    },
    {
      id: "e-2",
      ts: T0 + 120_000,
      session_id: "s-1",
      surface: "vscode",
      actor: "user",
      kind: "prompt",
      repo: "/r/django",
      workspace: "transcality",
      branch: "",
      task_id: "",
      payload: JSON.stringify({ prompt: "fix it" }),
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
    },
  ]);
  await (await store.table(TABLES.messages)).add([
    {
      id: "m-1",
      session_id: "s-1",
      ts: T0 + 90_000,
      role: "user",
      seq: 0,
      content: "the db does not update when the simulation finishes",
      repo: "/r/django",
      profile: "work",
      vector: new Array(384).fill(0),
    },
    {
      id: "m-2",
      session_id: "s-1",
      ts: T0 + 95_000,
      role: "assistant",
      seq: 0,
      content: "the webhook runs without org context so fail-closed RLS hides the row",
      repo: "/r/django",
      profile: "work",
      vector: new Array(384).fill(0),
    },
  ]);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("gatherDayMaterial", () => {
  it("collects exactly the day's material, ordered narrative included", async () => {
    const m = await gatherDayMaterial(store, DAY);
    expect(m.sessions.map((s) => s.id)).toEqual(["s-1"]);
    // active 5-minute slices that day, not ended_at - started_at (eod-links.test)
    expect(m.sessions[0].minutes).toBe(5);
    expect(m.eventStats).toMatchObject({ file_edit: 1, prompt: 1 });
    expect(m.filesEdited).toContain("/r/django/app.py");
    expect(m.narrative.map((n) => n.role)).toEqual(["user", "assistant"]);
  });
});

describe("parseDistillation", () => {
  it("tolerates fences and prose around the JSON", () => {
    const raw =
      'Here you go:\n```json\n{"day_doc":{"title":"T","body":"B"},"memory_upserts":[],"decisions":[]}\n```';
    const d = parseDistillation(raw);
    expect(d.day_doc.title).toBe("T");
  });

  it("fills missing keys safely and rejects non-JSON", () => {
    expect(parseDistillation('{"day_doc":{"title":"x"}}').memory_upserts).toEqual([]);
    expect(() => parseDistillation("no json here")).toThrow();
  });
});

describe("offline + apply", () => {
  it("offline distillation builds a real day doc from material", async () => {
    const m = await gatherDayMaterial(store, DAY);
    const d = offlineDistillation(m);
    expect(d.day_doc.body).toContain("Sessions (1)");
    expect(d.day_doc.body).toContain("file_edit: 1");
  });

  it("applyDistillation writes only spool files, never the tables", async () => {
    const memBefore = await (await store.table(TABLES.codebaseMemory)).countRows();
    const res = await applyDistillation(
      {
        day_doc: { title: "T", body: "B" },
        memory_upserts: [
          { kind: "gotcha", title: "g", body: "b", repo: "/r/django" },
        ],
        decisions: [
          {
            context: "c",
            options: ["a", "b"],
            choice: "a",
            rationale: "r",
            proposed_by: "agent",
            decided_by: "user",
          },
        ],
      },
      DAY,
      ["transcality"],
    );
    expect(res.dayDocId).toBe(`day-${DAY}`);
    expect(res.memoryIds).toHaveLength(1);
    expect(res.decisionIds).toHaveLength(1);
    expect(await (await store.table(TABLES.codebaseMemory)).countRows()).toBe(memBefore);

    const spool = (await readdir(path.join(tmp, "spool"))).filter((f) =>
      f.startsWith("mem-"),
    );
    expect(spool.length).toBe(3); // day doc + memory + decision
    const tables = await Promise.all(
      spool.map(async (f) =>
        (JSON.parse(await readFile(path.join(tmp, "spool", f), "utf8")) as { table: string })
          .table,
      ),
    );
    expect(tables.sort()).toEqual(["codebase_memory", "daily_memory", "decisions"]);
  });
});

describe("deterministic apply", () => {
  const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
    texts.map(() => new Array(384).fill(0.1));
  const counts = async (): Promise<number[]> =>
    Promise.all(
      [TABLES.codebaseMemory, TABLES.decisions, TABLES.dailyMemory].map(
        async (t) => (await store.table(t)).countRows(),
      ),
    );

  it("re-running apply for a date updates rows instead of duplicating", async () => {
    const writer = new Writer(store, fakeEmbed);
    const d = {
      day_doc: { title: "T", body: "B" },
      memory_upserts: [
        { kind: "gotcha", title: "Webhook runs without org context", body: "b1", repo: "/r/django" },
        { kind: "runbook", title: "Redeploy the setup lambda", body: "b2" },
      ],
      decisions: [
        {
          context: "fallback policy for missing demand",
          options: ["a", "b"],
          choice: "a",
          rationale: "r",
          proposed_by: "agent",
          decided_by: "user",
        },
      ],
    };
    const first = await applyDistillation(d, DAY, ["transcality"]);
    await processSpoolOnce(writer);
    const after1 = await counts();
    const second = await applyDistillation(d, DAY, ["transcality"]);
    await processSpoolOnce(writer);
    expect(await counts()).toEqual(after1);
    expect(second.memoryIds).toEqual(first.memoryIds);
    expect(second.decisionIds).toEqual(first.decisionIds);
  });

  it("ids depend on date, kind and the normalized title only", () => {
    const id = eodRecordId("mem", DAY, "gotcha", "Webhook runs without org context");
    expect(eodRecordId("mem", DAY, "gotcha", "  webhook RUNS  without org context ")).toBe(id);
    expect(eodRecordId("mem", "2026-07-11", "gotcha", "Webhook runs without org context")).not.toBe(id);
    expect(eodRecordId("mem", DAY, "runbook", "Webhook runs without org context")).not.toBe(id);
    expect(eodRecordId("dec", DAY, "gotcha", "Webhook runs without org context")).not.toBe(id);
  });
});

describe("narrative coverage on a busy day", () => {
  const BUSY = "2026-07-11";
  const at = (h: number, m = 0): number =>
    Date.parse(`${BUSY}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`);
  const msg = (session_id: string, ts: number, role: string, content: string, n: number) => ({
    id: `busy-${session_id}-${n}`,
    session_id,
    ts,
    role,
    seq: 0,
    content,
    repo: "/r/django",
    profile: "work",
    vector: new Array(384).fill(0),
  });

  it("samples the whole day, every real session, no thinking or injected text", async () => {
    const rows = [];
    let n = 0;
    // one long session 08:00-19:40: 4200 chunks (more than the old 4000-row
    // limit), ~250 KB of real text
    for (let i = 0; i < 4200; i++) {
      const t = at(8) + i * 10_000;
      rows.push(msg("aaaa1111-long", t, i % 2 ? "assistant" : "user", `long ${i} `.padEnd(60, "x"), n++));
      if (i % 20 === 0) rows.push(msg("aaaa1111-long", t + 1, "thinking", "THINKING-SENTINEL", n++));
      if (i % 80 === 0) {
        rows.push(msg("aaaa1111-long", t + 2, "user", "<system-reminder>REMINDER-SENTINEL</system-reminder>", n++));
        rows.push(msg("aaaa1111-long", t + 3, "user", "continue", n++));
      }
    }
    // four short sessions spread over the day
    for (const [k, h] of [[1, 9], [2, 12], [3, 15], [4, 18]]) {
      for (let i = 0; i < 3; i++) rows.push(msg(`bbbb000${k}-short`, at(h, i), "user", `short ${k}.${i}`, n++));
    }
    await (await store.table(TABLES.messages)).add(rows);

    const m = await gatherDayMaterial(store, BUSY);
    const prompt = buildDistillPrompt(m);
    expect(prompt).not.toContain("THINKING-SENTINEL");
    expect(prompt).not.toContain("REMINDER-SENTINEL");
    expect(prompt.split("] continue").length - 1).toBeLessThanOrEqual(1);
    for (const id of ["aaaa1111", "bbbb0001", "bbbb0002", "bbbb0003", "bbbb0004"]) {
      expect(prompt).toContain(` ${id} `);
    }
    expect(m.narrative.reduce((c, x) => c + x.content.length, 0)).toBeLessThanOrEqual(60_000);
    expect(m.narrative.some((x) => x.ts < at(9))).toBe(true);
    expect(m.narrative.some((x) => x.ts > at(19))).toBe(true);
  });
});

describe("day doc export", () => {
  it("is redacted even with capture redaction off", async () => {
    const cfg = await loadConfig();
    cfg.settings.redaction.enabled = false;
    await saveConfig(cfg);
    const file = await writeDayDocExport(DAY, {
      title: "T",
      body: "pasted AKIAIOSFODNN7EXAMPLE and ops@corp.example.com",
    });
    expect(file).toBe(path.join(tmp, "exports", `day-${DAY}.md`));
    const text = await readFile(file, "utf8");
    expect(text).toBe("# T\n\npasted [REDACTED:aws-key-id] and [REDACTED:email]\n");
  });
});

describe("distill prompt", () => {
  it("is redacted before it is handed to claude -p", () => {
    const prompt = buildDistillPrompt({
      date: DAY,
      sessions: [],
      eventStats: {},
      filesEdited: [],
      commands: ["export GITHUB_TOKEN=ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456"],
      notes: [{ title: "mail", body: "ask ops@corp.example.com" }],
      narrative: [{ session_id: "s", ts: T0, role: "user", content: "key AKIAIOSFODNN7EXAMPLE" }],
    });
    expect(prompt).not.toContain("ghp_AbCd");
    expect(prompt).not.toContain("ops@corp.example.com");
    expect(prompt).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(prompt).toContain("[REDACTED:aws-key-id]");
  });
});

describe("self-capture on read", () => {
  it("leaves the distiller's own captured session out of the material", async () => {
    const D = "2026-07-13";
    const t = Date.parse(`${D}T23:30:00`);
    const own = distillWorkDir();
    const session = (id: string, repo: string) => ({
      id, started_at: t, ended_at: t + 60_000, repo, workspace: "", branch: "", profile: "work",
      surface: "cli", model: "", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "",
      vector: new Array(384).fill(0),
    });
    const message = (id: string, session_id: string, repo: string, content: string) => ({
      id, session_id, ts: t, role: "user", seq: 0, content, repo, profile: "work",
      vector: new Array(384).fill(0),
    });
    await (await store.table(TABLES.sessions)).add([session("real-1", "/r/django"), session("eod-1", own)]);
    await (await store.table(TABLES.messages)).add([
      message("own-m1", "eod-1", own, "You are the end-of-day memory distiller DISTILLER-SENTINEL"),
      message("real-m1", "real-1", "/r/django", "real work"),
    ]);
    await (await store.table(TABLES.events)).add([
      {
        id: "own-e1", ts: t, session_id: "eod-1", surface: "cli", actor: "user", kind: "prompt",
        repo: own, workspace: "", branch: "", task_id: "", payload: "{}",
        tokens_in: 0, tokens_out: 0, cost_usd: 0,
      },
    ]);
    const m = await gatherDayMaterial(store, D);
    expect(m.sessions.map((s) => s.id)).toEqual(["real-1"]);
    expect(m.narrative.map((n) => n.content)).toEqual(["real work"]);
    expect(m.eventStats).toEqual({});
  });
});
