/**
 * Requirements encoded here:
 *  - Temp files a hook or queueMemWrite abandoned in the spool (a killed
 *    hook leaves `.tmp.XXXXXXXXXX`; queueMemWrite writes `.<name>.tmp`) are
 *    deleted once they are over 1 h old; the live spool has some from
 *    September. Younger temp files may still be renamed into place, and
 *    real spool files are never touched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { readdir, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanStaleSpoolTmp } from "../src/spool.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "lazyobs-spooltmp-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cleanStaleSpoolTmp", () => {
  it("deletes abandoned temp files older than 1 h and nothing else", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const files: Record<string, Date | null> = {
      ".tmp.XE6VZ0vo90": twoHoursAgo, // hook script, abandoned
      ".tmp.fresh12345": null, // hook script, being written
      ".mem-1-abcd.json.tmp": twoHoursAgo, // queueMemWrite, abandoned
      "evt-old.json": twoHoursAgo, // real event, waiting for the daemon
      "mem-old.json": twoHoursAgo,
    };
    for (const [name, mtime] of Object.entries(files)) {
      await writeFile(path.join(dir, name), "x");
      if (mtime) await utimes(path.join(dir, name), mtime, mtime);
    }

    expect(await cleanStaleSpoolTmp(dir)).toBe(2);
    expect((await readdir(dir)).sort()).toEqual([
      ".tmp.fresh12345",
      "evt-old.json",
      "mem-old.json",
    ]);
  });
});
