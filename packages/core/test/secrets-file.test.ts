/**
 * Requirements encoded here: the file backend of the secret store is
 * written 0600 from the first byte (it was written with the default 0644
 * and chmodded after, so the token was readable by other users for a
 * moment), atomically, and a pre-existing wider file ends up 0600.
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getSecret, setSecret } from "../src/secrets.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lzo-secrets-"));
  process.env.LAZYOBSERVER_SECRETS_FILE = path.join(dir, "secrets.json");
});
afterAll(() => {
  delete process.env.LAZYOBSERVER_SECRETS_FILE;
  rmSync(dir, { recursive: true, force: true });
});

describe("file secret store", () => {
  it("writes 0600 atomically and tightens an existing file", async () => {
    writeFileSync(path.join(dir, "secrets.json"), "{}", { mode: 0o644 });
    await setSecret("clickup", "synthetic-value");
    expect(statSync(path.join(dir, "secrets.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["secrets.json"]);
    expect(await getSecret("clickup")).toBe("synthetic-value");
  });
});
