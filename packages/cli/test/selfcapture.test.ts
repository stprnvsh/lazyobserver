/**
 * Requirements encoded here (lazyobserver does not capture its own runs):
 *  - The real capture hook, guarded with withSkipGuard, writes no spool event
 *    when LAZYOBSERVER_SKIP=1 and still writes one otherwise.
 *  - The eod distiller runs `claude -p` with LAZYOBSERVER_SKIP=1 and in the
 *    distill work dir, so hooks skip it and the tailer can recognise it.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { distillWorkDir, withSkipGuard } from "@lazyobserver/core";

// the pure script constant only: the daemon's index starts a daemon on "run"
import { HOOK_SCRIPT } from "../../daemon/src/capture/script.js";
import { claudeRunner } from "../src/lib/eod.js";

let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-selfcap-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  await mkdir(path.join(tmp, "spool"), { recursive: true });
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const events = (): string[] =>
  readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("evt-"));

describe("capture hook skip marker", () => {
  it("writes no event under LAZYOBSERVER_SKIP=1, one without it", () => {
    const hook = path.join(tmp, "hook.sh");
    writeFileSync(hook, withSkipGuard(HOOK_SCRIPT));
    const fire = (extra: Record<string, string>): void => {
      execFileSync("sh", [hook], {
        input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s" }),
        env: { PATH: process.env.PATH ?? "", HOME: tmp, LAZYOBSERVER_HOME: tmp, ...extra },
      });
    };
    fire({ LAZYOBSERVER_SKIP: "1" });
    expect(events()).toHaveLength(0);
    fire({});
    expect(events()).toHaveLength(1);
  });
});

describe("eod distiller run", () => {
  it("runs claude -p with the skip marker, in the distill work dir", async () => {
    const bin = path.join(tmp, "fakebin");
    await mkdir(bin, { recursive: true });
    const out = path.join(tmp, "fake-claude.out");
    writeFileSync(
      path.join(bin, "claude"),
      `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n%s\\n' "\${LAZYOBSERVER_SKIP:-}" "$(pwd -P)" > "${out}"\nprintf '{"result":"ok"}'\n`,
    );
    chmodSync(path.join(bin, "claude"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      expect(await claudeRunner("prompt")).toBe("ok");
    } finally {
      process.env.PATH = savedPath;
    }
    const [skip, cwd] = readFileSync(out, "utf8").split("\n");
    expect(skip).toBe("1");
    expect(cwd).toBe(realpathSync(distillWorkDir()));
  });
});
