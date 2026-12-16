/**
 * Requirements encoded here (`lzo tag`, the workflow plugin's entry point):
 *  - writes a tag-*.json spool request with the session, the normalised
 *    ticket (CU-<lowercase id>) and step; the daemon applies it;
 *  - --hook reads the session (and cwd) from the hook JSON on stdin, takes
 *    the ticket from the branch at that cwd when --ticket is absent, and
 *    never fails (exit 0, nothing written on bad input);
 *  - a bad step or ticket is refused outside hook mode.
 */
import { execFile, spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const cliDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
let tmp: string;
let repo: string;
const env = () => ({ ...process.env, LAZYOBSERVER_HOME: tmp, NO_COLOR: "1" });
const lzo = (args: string[]) => run("node", [cliDist, ...args], { env: env() });
function lzoStdin(args: string[], input: string): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn("node", [cliDist, ...args], { env: env(), stdio: ["pipe", "ignore", "ignore"] });
    c.on("exit", (code) => resolve(code ?? -1));
    c.stdin.end(input);
  });
}
const tags = () =>
  readdirSync(path.join(tmp, "spool")).filter((f) => f.startsWith("tag-")).map((f) => JSON.parse(readFileSync(path.join(tmp, "spool", f), "utf8")));

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "lzo-cli-tag-")));
  repo = path.join(tmp, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "fix/CU-86c1abc2d-thing"]);
});
beforeEach(() => {
  rmSync(path.join(tmp, "spool"), { recursive: true, force: true });
  mkdirSync(path.join(tmp, "spool"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("lzo tag", () => {
  it("queues a tag request with the normalised ticket and step", { timeout: 60_000 }, async () => {
    const { stdout } = await lzo(["tag", "--session", "s1", "--ticket", "cu-86C1ABC2D", "--step", "in development"]);
    expect(stdout).toMatch(/s1.*CU-86c1abc2d.*build/);
    expect(tags()).toEqual([expect.objectContaining({ session_id: "s1", ticket: "CU-86c1abc2d", step: "build" })]);
  });

  it("refuses a bad step or ticket", { timeout: 60_000 }, async () => {
    for (const args of [["--step", "deploy"], ["--ticket", "86c1abc2d"]]) {
      const err = await lzo(["tag", "--session", "s1", ...args]).then(() => null, (e: Error) => e);
      expect(err).not.toBeNull();
    }
    expect(tags()).toEqual([]);
  });

  it("--hook takes the session from stdin and the ticket from the branch", { timeout: 60_000 }, async () => {
    expect(await lzoStdin(["tag", "--hook", "--step", "build"], JSON.stringify({ session_id: "s9", cwd: repo }))).toBe(0);
    expect(tags()).toEqual([expect.objectContaining({ session_id: "s9", ticket: "CU-86c1abc2d", step: "build" })]);
  });

  it("--hook never fails and writes nothing on bad input", { timeout: 60_000 }, async () => {
    expect(await lzoStdin(["tag", "--hook", "--step", "nonsense"], "not json")).toBe(0);
    expect(tags()).toEqual([]);
  });
});
