/**
 * Requirements encoded here (lazyobserver must not capture its own runs):
 *  - LAZYOBSERVER_SKIP set (and not "0") marks a process as not-to-capture.
 *  - The hook guard makes a hook script exit before doing anything when the
 *    marker is set, and leaves it working when it is not.
 *  - isSelfCaptureSession recognises the distiller's sessions by cwd (inside
 *    the lazyobserver home) or by transcript path (the distill dir's project
 *    folder, subagent transcripts included). Other sessions are not matched.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { repoToSlug } from "../src/projection.js";
import {
  captureSkipped,
  distillWorkDir,
  isSelfCaptureSession,
  withSkipGuard,
} from "../src/selfcapture.js";

let tmp: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-self-"));
  process.env.LAZYOBSERVER_HOME = tmp;
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("captureSkipped", () => {
  it("is on for any non-empty value except 0", () => {
    expect(captureSkipped({ LAZYOBSERVER_SKIP: "1" })).toBe(true);
    expect(captureSkipped({ LAZYOBSERVER_SKIP: "0" })).toBe(false);
    expect(captureSkipped({ LAZYOBSERVER_SKIP: "" })).toBe(false);
    expect(captureSkipped({})).toBe(false);
  });
});

describe("withSkipGuard", () => {
  it("exits before the script body when the marker is set", () => {
    const marker = path.join(tmp, "ran");
    const script = path.join(tmp, "hook.sh");
    const guarded = withSkipGuard(`#!/bin/sh\n# a hook\ntouch "${marker}"\n`);
    expect(guarded.startsWith("#!/bin/sh\n# a hook\n")).toBe(true); // shebang stays first
    writeFileSync(script, guarded);
    execFileSync("sh", [script], { env: { ...process.env, LAZYOBSERVER_SKIP: "1" } });
    expect(existsSync(marker)).toBe(false);
    execFileSync("sh", [script], { env: { ...process.env, LAZYOBSERVER_SKIP: "0" } });
    expect(existsSync(marker)).toBe(true);
  });
});

describe("isSelfCaptureSession", () => {
  const projects = "/Users/x/.claude/projects";
  it("matches the distiller by cwd or transcript path", () => {
    expect(isSelfCaptureSession({ cwd: distillWorkDir() })).toBe(true);
    const slug = repoToSlug(distillWorkDir());
    expect(isSelfCaptureSession({ transcriptPath: `${projects}/${slug}/abc.jsonl` })).toBe(true);
    expect(
      isSelfCaptureSession({ transcriptPath: `${projects}/${slug}/abc/subagents/agent-1.jsonl` }),
    ).toBe(true);
  });

  it("does not match ordinary sessions", () => {
    expect(isSelfCaptureSession({ cwd: "/Users/x/django_base_login" })).toBe(false);
    expect(isSelfCaptureSession({ cwd: `${tmp}-other` })).toBe(false);
    expect(
      isSelfCaptureSession({ transcriptPath: `${projects}/-Users-x-django-base-login/abc.jsonl` }),
    ).toBe(false);
    expect(isSelfCaptureSession({})).toBe(false);
  });
});
