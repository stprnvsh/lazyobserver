/**
 * Requirements encoded here: re-running scripts/install.sh where it already
 * ran (daemon up, profile and workspace present) succeeds; it aborted at
 * `lzo migrate`, which refuses while the daemon runs. The daily job gets
 * --distill only when asked. LZO_CLI and LZO_NPM point at stubs, so nothing
 * real is installed, built or registered.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = process.env.LZO_INSTALL_SCRIPT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../scripts/install.sh");
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-install-rerun-"));
  writeFileSync(
    path.join(dir, "lzo"),
    `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1" in
  profile) [ -e "${dir}/profile" ] && exit 1; touch "${dir}/profile" ;;
  workspace) [ "$2" = add ] && { [ -e "${dir}/ws" ] && exit 1; touch "${dir}/ws"; } ;;
  migrate) [ -e "${dir}/running" ] && { echo "the daemon is running" >&2; exit 1; } ;;
  daemon) [ "$2" = install-launchd ] || [ "$2" = start ] && touch "${dir}/running" ;;
esac
exit 0
`,
  );
  writeFileSync(path.join(dir, "npm"), `#!/bin/sh\necho "npm $*" >> "${dir}/calls"\nexit 0\n`);
  chmodSync(path.join(dir, "lzo"), 0o755);
  chmodSync(path.join(dir, "npm"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("install.sh twice", () => {
  it("succeeds on the second run; the daily job gets --distill only when asked", { timeout: 60_000 }, async () => {
    const env = { ...process.env, LZO_CLI: path.join(dir, "lzo"), LZO_NPM: path.join(dir, "npm") };
    await run("sh", [script], { env });
    await run("sh", [script], { env });
    const calls = readFileSync(path.join(dir, "calls"), "utf8");
    expect(calls).toMatch(/npm install -g/);
    expect(calls).not.toMatch(/--distill/);
    await run("sh", [script, "--distill"], { env });
    const daily = process.platform === "darwin" ? /daemon install-daily --distill/ : /daemon start/;
    expect(readFileSync(path.join(dir, "calls"), "utf8")).toMatch(daily);
  });
});
