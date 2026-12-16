/**
 * Requirements encoded here (knowledge notes, the curation design):
 *  - the material for a ticket is its recall plus its own conversation
 *    (messages attributed to it, no thinking, injected text stripped),
 *    sampled to a budget and redacted;
 *  - notes are markdown with YAML front matter: ticket, kind (decision |
 *    fact | gotcha | story_status), title, targets, evidence (session ids
 *    with times, commit SHAs, PRs), status: proposed;
 *  - evidence the material does not contain is dropped (no invented SHAs or
 *    sessions); unknown kinds are rejected;
 *  - notes are redacted, and written once per (ticket, kind, title): a
 *    re-run replaces the file instead of adding another.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { curateMaterial, NOTE_KINDS, renderNote, validateNotes, writeNotes } from "../src/knowledge.js";
import { Store, TABLES } from "../src/store/index.js";

let dir: string;
let store: Store;
const T = Date.parse("2026-12-01T09:00:00");
const SECRET = ["Lq", "8w", "Zz", "2m", "Rr", "6t", "Kk", "1p"].join("");

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-knowledge-"));
  store = await Store.open(path.join(dir, "db"));
  await store.ensureTables();
  await (await store.table(TABLES.sessions)).add([
    { id: "aaaaaaaa-1", started_at: T, ended_at: T + 3_600_000, repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", profile: "w", surface: "cli", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, summary: "added streaming export", vector: new Array(384).fill(0), ticket: "CU-86c1abc2d", tickets: "CU-86c1abc2d", step: "build", repo_id: "T/be", ticket_source: "branch" },
  ]);
  await (await store.table(TABLES.events)).add([
    { id: "c1", ts: T + 1000, session_id: "aaaaaaaa-1", surface: "cli", actor: "agent", kind: "command", repo: "/r", workspace: "", branch: "feat/CU-86c1abc2d-x", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0, ticket: "CU-86c1abc2d", step: "build", repo_id: "T/be", refs: "commit:3f2a9c4" },
  ]);
  const msg = (id: string, role: string, content: string, ticket = "CU-86c1abc2d") => ({
    id, session_id: "aaaaaaaa-1", ts: T + Number(id.slice(1)) * 1000, role, seq: 0, content, repo: "/r", profile: "w", vector: new Array(384).fill(0), branch: "x", ticket,
  });
  await (await store.table(TABLES.messages)).add([
    msg("m1", "user", "make the export stream, it times out over 1 GB"),
    msg("m2", "thinking", "private chain of thought"),
    msg("m3", "assistant", `switched to StreamingHttpResponse; password=${SECRET}`),
    msg("m4", "user", "<system-reminder>injected</system-reminder>"),
    msg("m5", "user", "unrelated work", "CU-86c9other1"),
  ]);
});
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("curateMaterial", () => {
  it("is the ticket's recall plus its own redacted conversation", async () => {
    const m = await curateMaterial(store, "CU-86c1abc2d");
    expect(m.recall.commits).toEqual(["3f2a9c4"]);
    expect(m.narrative.map((n) => n.content)).toEqual([
      "make the export stream, it times out over 1 GB",
      "switched to StreamingHttpResponse; password=[REDACTED]",
    ]);
    expect(JSON.stringify(m)).not.toContain(SECRET);
  });
});

describe("validateNotes", () => {
  it("keeps known kinds and real evidence only", async () => {
    const m = await curateMaterial(store, "CU-86c1abc2d");
    const notes = validateNotes(
      [
        { kind: "gotcha", title: "Exports over 1 GB must stream", body: "Use StreamingHttpResponse.", targets: ["plan-backend-endpoints"], evidence: { sessions: ["aaaaaaaa"], commits: ["3f2a9c4", "deadbee"] } },
        { kind: "opinion", title: "x", body: "y" },
      ],
      m,
    );
    expect(NOTE_KINDS).toEqual(["decision", "fact", "gotcha", "story_status"]);
    expect(notes).toHaveLength(1);
    expect(notes[0].evidence).toEqual({
      sessions: [{ id: "aaaaaaaa-1", started: "2026-12-01T09:00", ended: "2026-12-01T10:00" }],
      commits: ["3f2a9c4"],
      prs: [],
    });
  });
});

describe("renderNote / writeNotes", () => {
  it("writes markdown with front matter, redacted, one file per ticket+kind+title", async () => {
    const m = await curateMaterial(store, "CU-86c1abc2d");
    const [note] = validateNotes([{ kind: "fact", title: "Export: stream", body: `token=${SECRET} is not needed`, targets: ["engineering/runbooks/export.md"], evidence: { sessions: ["aaaaaaaa-1"], commits: ["3f2a9c4"] } }], m);
    const md = renderNote(note, "CU-86c1abc2d", "2026-12-16T10:00:00Z");
    expect(md).toMatch(/^---\nticket: CU-86c1abc2d\nkind: fact\ntitle: "Export: stream"\nstatus: proposed\n/);
    expect(md).toContain("targets:\n  - engineering/runbooks/export.md\n");
    expect(md).toContain("evidence:\n  sessions:\n    - id: aaaaaaaa-1\n      started: 2026-12-01T09:00\n      ended: 2026-12-01T10:00\n  commits:\n    - 3f2a9c4\n");
    expect(md).not.toContain(SECRET);
    const out = path.join(dir, "inbox");
    const first = writeNotes([note], "CU-86c1abc2d", out);
    writeNotes([note], "CU-86c1abc2d", out);
    expect(readdirSync(out)).toEqual(["CU-86c1abc2d-fact-export-stream.md"]);
    expect(first).toEqual([path.join(out, "CU-86c1abc2d-fact-export-stream.md")]);
    expect(readFileSync(first[0], "utf8")).toContain("token=[REDACTED] is not needed");
  });
});

describe("buildCuratePrompt", () => {
  it("stays under MAX_PROMPT_CHARS however long the ticket's conversation", async () => {
    const { buildCuratePrompt } = await import("../src/knowledge.js");
    const { MAX_PROMPT_CHARS } = await import("../src/narrative.js");
    const m = await curateMaterial(store, "CU-86c1abc2d");
    const huge = { ...m, narrative: Array.from({ length: 400 }, (_, i) => ({ session_id: "aaaaaaaa-1", ts: T + i, role: "user", content: "w".repeat(700) })) };
    const p = buildCuratePrompt(huge);
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(p).toContain("w".repeat(700));
  });
});
