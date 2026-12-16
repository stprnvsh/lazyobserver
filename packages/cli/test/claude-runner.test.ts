/**
 * Requirements encoded here (what leaves the machine, independent review):
 *  - every `claude -p` lazyobserver runs (eod, curate) has no tools and no
 *    MCP servers (strict empty MCP config), no slash commands and no saved
 *    session, and gets the prompt on stdin;
 *  - a prompt over MAX_PROMPT_CHARS is refused before anything is spawned;
 *  - the prompt builders stay under the cap however big the day is.
 * A stub `claude` (LAZYOBSERVER_CLAUDE_BIN) records its argv; nothing is sent.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildDistillPrompt, claudeRunner, MAX_PROMPT_CHARS, type DayMaterial } from "../src/lib/eod.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-claude-stub-"));
  process.env.LAZYOBSERVER_HOME = path.join(dir, "home");
  const stub = path.join(dir, "claude");
  writeFileSync(
    stub,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\nwc -c > "${dir}/stdin-bytes"\necho '{"result":"{\\"notes\\":[]}"}'\n`,
  );
  chmodSync(stub, 0o755);
  process.env.LAZYOBSERVER_CLAUDE_BIN = stub;
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_CLAUDE_BIN;
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(dir, { recursive: true, force: true });
});

describe("claudeRunner", () => {
  it("runs claude -p with no tools, no MCP, no slash commands and no saved session", async () => {
    expect(await claudeRunner("hello")).toBe('{"notes":[]}');
    const argv = readFileSync(path.join(dir, "argv"), "utf8").split("\n");
    expect(argv).toEqual(expect.arrayContaining(["-p", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands", "--no-session-persistence"]));
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(Number(readFileSync(path.join(dir, "stdin-bytes"), "utf8").trim())).toBe(5);
  });

  it("refuses a prompt over the cap without spawning", async () => {
    rmSync(path.join(dir, "argv"), { force: true });
    await expect(claudeRunner("x".repeat(MAX_PROMPT_CHARS + 1))).rejects.toThrow(/over the .* cap/);
    expect(() => readFileSync(path.join(dir, "argv"))).toThrow();
  });
});

describe("prompt builders", () => {
  it("keep a huge day under the cap", () => {
    const big: DayMaterial = {
      date: "2026-12-10",
      sessions: Array.from({ length: 600 }, (_, i) => ({ id: `s${i}`.padEnd(36, "x"), key: `s${i}`, repo: "/r/".padEnd(80, "r"), workspace: "w", branch: "b".repeat(60), ticket: "", tickets: "", surface: "cli", model: "m", minutes: 5, tokens_in: 1, tokens_out: 1 })),
      refs: {},
      eventStats: { command: 9999 },
      filesEdited: Array.from({ length: 120 }, (_, i) => `/r/${"f".repeat(150)}${i}`),
      commands: Array.from({ length: 60 }, () => "c".repeat(160)),
      notes: Array.from({ length: 200 }, () => ({ title: "t".repeat(100), body: "b".repeat(2000) })),
      narrative: Array.from({ length: 200 }, (_, i) => ({ session_id: `s${i}`, ts: i, role: "user", content: "n".repeat(700) })),
    };
    expect(buildDistillPrompt(big).length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
  });
});
