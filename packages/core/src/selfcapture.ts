/**
 * lazyobserver must not capture its own `claude -p` runs (the eod distiller):
 * the next day's eod would distill yesterday's distillation.
 *
 * Two signals, because the capture paths see different things:
 *  - hooks inherit the session's environment: LAZYOBSERVER_SKIP=1 makes the
 *    hook script exit before writing an event (withSkipGuard);
 *  - the transcript tailer only sees files and their cwd: the distiller runs
 *    in distillWorkDir(), which isSelfCaptureSession recognises.
 */
import path from "node:path";

import { normalizeRepoPath } from "./config.js";
import { lazyHome } from "./paths.js";
import { repoToSlug } from "./projection.js";

export const SKIP_CAPTURE_ENV = "LAZYOBSERVER_SKIP";

/** True when the marker is set to anything but "" or "0". */
export function captureSkipped(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const v = env[SKIP_CAPTURE_ENV];
  return v !== undefined && v !== "" && v !== "0";
}

/** Shell line: exit 0 when the marker is set (same rule as captureSkipped). */
const GUARD = `case "\${${SKIP_CAPTURE_ENV}:-}" in ""|0) ;; *) exit 0 ;; esac`;

/** Insert the guard after a hook script's leading shebang/comment lines. */
export function withSkipGuard(script: string): string {
  const lines = script.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].startsWith("#")) i++;
  return [...lines.slice(0, i), GUARD, ...lines.slice(i)].join("\n");
}

/** Where lazyobserver's own `claude -p` runs execute. */
export function distillWorkDir(): string {
  return path.join(lazyHome(), "distill");
}

/** Is this one of lazyobserver's own sessions? By cwd or transcript path. */
export function isSelfCaptureSession(s: {
  cwd?: string;
  transcriptPath?: string;
}): boolean {
  if (s.cwd) {
    const home = normalizeRepoPath(lazyHome());
    const cwd = normalizeRepoPath(s.cwd);
    if (cwd === home || cwd.startsWith(home + "/")) return true;
  }
  if (s.transcriptPath) {
    // <configDir>/projects/<slug>/<session>.jsonl, or deeper for subagents
    const slug = repoToSlug(distillWorkDir());
    if (s.transcriptPath.split(path.sep).includes(slug)) return true;
  }
  return false;
}
