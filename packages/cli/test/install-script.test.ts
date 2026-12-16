/**
 * Requirements encoded here (scripts/install.sh, the team install):
 *  - one command sets up, in order: build, the global CLI, init with
 *    redaction on, a profile, a workspace attributed by GitHub org,
 *    capture hooks, MCP, the daemon and the daily job, then verify (the
 *    daemon migrates the schema itself);
 *  - --dry-run prints every step and changes nothing;
 *  - unknown options are refused.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/install.sh");

describe("install.sh", () => {
  it("--dry-run lists the steps in order and runs none", { timeout: 30_000 }, async () => {
    const { stdout } = await run("sh", [script, "--dry-run", "--github-org", "Acme", "--workspace", "acme"]);
    const order = [
      "npm ci",
      "npm install -g",
      " init",
      "redaction on",
      "profile add work",
      "workspace add 'acme' --github-orgs 'Acme' --profile work",
      "capture install",
      "mcp install",
      "daemon",
      "doctor --no-model",
      " health",
    ];
    let at = -1;
    for (const s of order) {
      const i = stdout.indexOf(s, at + 1);
      expect(i, s).toBeGreaterThan(at);
      at = i;
    }
  });

  it("refuses an unknown option", async () => {
    await expect(run("sh", [script, "--bogus"])).rejects.toThrow();
  });
});
