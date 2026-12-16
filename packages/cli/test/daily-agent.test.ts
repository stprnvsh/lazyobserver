/**
 * Requirements encoded here (the daily job, so the task list and the
 * memory import stop going stale; both were last run 12-01 and 11-23):
 *  - the launchd agent runs `lzo daily --catch-up` every day at 07:10 with
 *    the node binary and CLI pinned at install time and a PATH that finds
 *    `claude` (launchd's default PATH does not);
 *  - its output goes to the lazyobserver logs folder;
 *  - `lzo workspace add --github-orgs` records the orgs whose repos belong
 *    to the workspace without listing them.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { dailyPlist } from "../src/commands/daemon.js";

const run = promisify(execFile);
const cliDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");

describe("daily agent plist", () => {
  it("runs lzo daily --catch-up at 07:10 with a PATH that finds claude", () => {
    const xml = dailyPlist({ node: "/n/bin/node", cli: "/c/dist/index.js", pathEnv: "/c/bin:/usr/bin:/bin", logs: "/h/logs" });
    expect(xml).toContain("<string>com.lazyobserver.daily</string>");
    expect(xml).toMatch(/<string>\/n\/bin\/node<\/string>\s*<string>\/c\/dist\/index.js<\/string>\s*<string>daily<\/string>\s*<string>--catch-up<\/string>/);
    expect(xml).toMatch(/<key>Hour<\/key><integer>7<\/integer>\s*<key>Minute<\/key><integer>10<\/integer>/);
    expect(xml).toContain("<key>PATH</key><string>/c/bin:/usr/bin:/bin</string>");
    expect(xml).toContain("<string>/h/logs/daily.log</string>");
    expect(xml).not.toContain("--distill"); // nothing goes to Claude by default
    expect(dailyPlist({ node: "/n", cli: "/c", pathEnv: "/b", logs: "/l", distill: true })).toMatch(/<string>--catch-up<\/string>\s*<string>--distill<\/string>/);
  });
});

describe("workspace add --github-orgs", () => {
  it("stores the orgs", { timeout: 60_000 }, async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "lzo-ws-orgs-"));
    try {
      await run("node", [cliDist, "workspace", "add", "transcality", "--github-orgs", "Transcality,transcality-labs"], { env: { ...process.env, LAZYOBSERVER_HOME: home } });
      const cfg = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
      expect(cfg.workspaces[0].githubOrgs).toEqual(["Transcality", "transcality-labs"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
