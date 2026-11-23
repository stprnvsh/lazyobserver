/**
 * Requirements encoded here:
 *  - Hook events from lazyobserver's own runs (the eod distiller's
 *    `claude -p`: cwd inside the lazyobserver home, or a transcript filed
 *    under the distill dir's project slug) are not stored and touch no
 *    session. Hook scripts installed before the LAZYOBSERVER_SKIP guard
 *    still fire for those runs.
 *  - Their spool files are deleted like any other, never read again.
 *  - Everyone else's events are stored as before.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { distillWorkDir, repoToSlug, TABLES } from "@lazyobserver/core";

import { Writer } from "../src/ingest/writer.js";
import { processSpoolOnce } from "../src/spool.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let spool: string;

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map(() => new Array(384).fill(0.1));

async function hookEvent(name: string, payload: Record<string, unknown>): Promise<void> {
  await writeFile(
    path.join(spool, name),
    `${JSON.stringify(payload)}\n${JSON.stringify({ _lzo: { ts: 1000 } })}\n`,
  );
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lazyobs-spool-self-")));
  process.env.LAZYOBSERVER_HOME = tmp;
  spool = path.join(tmp, "spool");
  mkdirSync(spool);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("spool skips lazyobserver's own runs", () => {
  it("stores no event or session for the distiller and deletes its files", async () => {
    await hookEvent("evt-own-cwd.json", {
      hook_event_name: "UserPromptSubmit",
      session_id: "s-own",
      cwd: distillWorkDir(),
      prompt: "distill this day",
    });
    await hookEvent("evt-own-transcript.json", {
      hook_event_name: "Stop",
      session_id: "s-own-t",
      cwd: "/Users/x/elsewhere",
      transcript_path: path.join("/Users/x/.claude/projects", repoToSlug(distillWorkDir()), "s-own-t.jsonl"),
    });
    await hookEvent("evt-user.json", {
      hook_event_name: "Stop",
      session_id: "s-user",
      cwd: "/Users/x/django_base_login",
      transcript_path: "/Users/x/.claude/projects/-Users-x-django-base-login/s-user.jsonl",
    });
    const store = new FakeStore();
    const writer = new Writer(store.asStore(), fakeEmbed);

    expect(await processSpoolOnce(writer)).toBe(3);

    expect(store.rows(TABLES.events).map((r) => r.id)).toEqual(["user"]);
    expect(store.rows(TABLES.sessions).map((r) => r.id)).toEqual(["s-user"]);
    expect(await readdir(spool)).toEqual([]);
  });
});
