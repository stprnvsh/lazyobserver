/**
 * Requirements encoded here:
 *  - The capture hook that install writes carries the self-capture guard:
 *    under LAZYOBSERVER_SKIP=1 (set by the eod distiller for its
 *    `claude -p`) it writes no spool event; without it, it writes one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addProfile } from "@lazyobserver/core";

import { installCapture } from "../src/capture/install.js";

let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-install-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  mkdirSync(path.join(tmp, "spool"));
  await addProfile("work", path.join(tmp, "claude"));
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const events = (): string[] =>
  readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("evt-"));

describe("installCapture", () => {
  it("installs a hook that writes nothing under LAZYOBSERVER_SKIP=1", async () => {
    const { hookScript } = await installCapture();
    const fire = (extra: Record<string, string>): void => {
      execFileSync("sh", [hookScript], {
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
