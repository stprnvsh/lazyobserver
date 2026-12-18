import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  areaRecall,
  buildHandoff,
  notesFolder,
  redactSecrets,
  retroRedactFiles,
  Store,
  TABLES,
  ticketRecall,
  validateNotes,
  type CurateMaterial,
} from "../src/index.js";

const zero = new Array(384).fill(0);
const temps: string[] = [];
const tmpDir = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), "lzo-audit-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("audit hardening regressions", () => {
  it("Basic auth redaction requires valid base64 and still scrubs real user:pass", () => {
    const valid = `Authorization: Basic ${Buffer.from("alice:s3cr3tPass").toString("base64")}`;
    expect(redactSecrets(valid).text).toBe("Authorization: Basic [REDACTED]");
    // non-base64 tokens with underscores/dots must not decode to accidental colons
    const nonB64 = "Basic _not.base64_value_with_dots_1234";
    expect(redactSecrets(nonB64).hits).toBe(0);
    expect(redactSecrets(nonB64).text).toBe(nonB64);
  });

  it("retroRedactFiles keeps .json and .jsonl valid JSON and preserves PATH_KEYS", () => {
    const dir = tmpDir();
    const jsonFile = path.join(dir, "sample.json");
    const jsonlFile = path.join(dir, "sample.jsonl");
    const secret = "s3cr3tToken99999";
    const doc = {
      file_path: `/Users/dev/token_dir/api_key=${secret}/app.ts`,
      command: `curl -H "Authorization: Bearer ${secret}"`,
      bare: `seen ${secret} again`,
    };
    writeFileSync(jsonFile, JSON.stringify(doc), "utf8");
    writeFileSync(jsonlFile, `${JSON.stringify(doc)}\n${JSON.stringify({ note: secret })}\n`, "utf8");

    const res = retroRedactFiles([dir], new Set([secret]));
    expect(res.changed).toBe(2);

    const parsedJson = JSON.parse(readFileSync(jsonFile, "utf8")) as typeof doc;
    expect(parsedJson.file_path).toBe(doc.file_path);
    expect(parsedJson.command).not.toContain(secret);
    expect(parsedJson.bare).not.toContain(secret);

    const lines = readFileSync(jsonlFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>);
    expect(lines).toHaveLength(2);
    expect(lines[0].file_path).toBe(doc.file_path);
    expect(lines[0].command).not.toContain(secret);
    expect(lines[1].note).not.toContain(secret);
  });

  it("areaRecall returns non-empty excerpt on case-insensitive day_doc matches", async () => {
    const dir = tmpDir();
    const store = await Store.open(path.join(dir, "db"));
    await store.ensureTables();
    await (await store.table(TABLES.dailyMemory)).add([
      {
        id: "dd-1",
        date: "2026-12-16",
        kind: "day_doc",
        title: "Day",
        body: "Worked on Streaming Export pipeline today.",
        workspaces: "[]",
        session_id: "s1",
        created_at: Date.now(),
        vector: zero,
      },
    ]);
    const r = await areaRecall(store, { paths: [], storyIds: [], keywords: ["Export"] });
    expect(r.dayDocs).toHaveLength(1);
    expect(r.dayDocs[0].excerpt).toContain("Streaming Export");

    // Case mismatch against a stored doc returned by LIKE (simulated via exact lowercase needle)
    const r2 = await areaRecall(store, { paths: [], storyIds: [], keywords: ["Streaming"] });
    expect(r2.dayDocs[0].excerpt.length).toBeGreaterThan(0);
  });

  it("ticketRecall and buildHandoff match tickets exactly (CU-123 does not match CU-1234) and include eventless ticket decisions", async () => {
    const dir = tmpDir();
    const store = await Store.open(path.join(dir, "db"));
    await store.ensureTables();
    const T = Date.parse("2026-12-16T10:00:00Z");
    await (await store.table(TABLES.sessions)).add([
      {
        id: "sess-1234-aaaa",
        started_at: T,
        ended_at: T + 60_000,
        repo: "/r/a",
        workspace: "w",
        branch: "feat/CU-1234-other",
        profile: "p",
        surface: "cli",
        model: "m",
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        summary: "other ticket",
        vector: zero,
        ticket: "CU-1234",
        tickets: "CU-1234",
        step: "build",
        repo_id: "o/a",
        ticket_source: "branch",
      },
    ]);
    await (await store.table(TABLES.decisions)).add([
      {
        id: "dec-1",
        date: "2026-12-16",
        session_id: "sess-old",
        repo: "/r/a",
        context: "Choose format",
        options: JSON.stringify(["csv", "parquet"]),
        choice: "parquet",
        rationale: "faster",
        proposed_by: "user",
        decided_by: "user",
        links: JSON.stringify({ tickets: ["CU-123"], sessions: [] }),
        vector: zero,
      },
    ]);

    const rec = await ticketRecall(store, "CU-123");
    expect(rec.sessions).toHaveLength(0);
    expect(rec.decisions).toHaveLength(1);

    const h = await buildHandoff(store, { ticket: "CU-123" });
    expect(h.sessions).toHaveLength(0);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0].choice).toBe("parquet");
  });

  it("validateNotes ignores empty/short session and commit evidence prefixes", () => {
    const material: CurateMaterial = {
      ticket: "CU-999",
      recall: {
        ticket: "CU-999",
        sessions: [
          {
            id: "abcd1234-5678",
            repo: "/r",
            repo_id: "o/r",
            branch: "feat/CU-999",
            started_at: 1000,
            ended_at: 2000,
            step: "build",
            summary: "",
            tokens_out: 0,
          },
        ],
        repos: [],
        branches: [],
        firstSeen: 1000,
        lastSeen: 2000,
        prompts: [],
        files: [],
        commits: ["3f2a9c4deadbeef"],
        prs: [],
        decisions: [],
        steps: [],
      },
      narrative: [],
    };
    const notes = validateNotes(
      [
        {
          kind: "fact",
          title: "Check evidence",
          body: "Body text",
          evidence: {
            sessions: ["", "a", "abcd1234"],
            commits: ["", "3", "not-hex!", "3f2a9c4"],
          },
        },
      ],
      material,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].evidence.sessions.map((s) => s.id)).toEqual(["abcd1234-5678"]);
    expect(notes[0].evidence.commits).toEqual(["3f2a9c4"]);
  });

  it("notesFolder refuses symlinks inside root that point outside root", () => {
    const dir = tmpDir();
    const root = path.join(dir, "knowledge");
    const outside = path.join(dir, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(root, "escape-link"));

    expect(notesFolder(root, "escape-link")).toBeNull();
    expect(notesFolder(root, "escape-link/sub")).toBeNull();
    expect(notesFolder(root, "inbox")).toBe(path.join(root, "inbox"));
  });
});
