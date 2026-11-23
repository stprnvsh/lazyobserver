/**
 * Requirements encoded here:
 *  - The task list reports when it was last synced (newest synced_at).
 *  - It is stale when the last sync is older than 24 h, or never happened;
 *    stale output tells the reader to run `lzo tasks sync`.
 */
import { describe, expect, it } from "vitest";

import { taskSyncStatus } from "../src/freshness.js";

const NOW = Date.parse("2026-11-22T12:00:00");
const HOUR = 3_600_000;

describe("taskSyncStatus", () => {
  it("is fresh within 24 h and names the last sync time", () => {
    const s = taskSyncStatus(
      [{ synced_at: NOW - 30 * HOUR }, { synced_at: NOW - 2 * HOUR }],
      NOW,
    );
    expect(s.lastSyncedAt).toBe(NOW - 2 * HOUR);
    expect(s.stale).toBe(false);
    expect(s.line).toContain("2026-11-22 10:00");
    expect(s.line).not.toMatch(/stale/i);
  });

  it("is stale after 24 h and says how to fix it", () => {
    const s = taskSyncStatus([{ synced_at: NOW - 25 * HOUR }], NOW);
    expect(s.stale).toBe(true);
    expect(s.line).toMatch(/stale/i);
    expect(s.line).toContain("lzo tasks sync");
  });

  it("treats months-old and never-synced lists as stale", () => {
    const old = taskSyncStatus(
      [{ synced_at: Date.parse("2026-07-10T09:00:00") }],
      NOW,
    );
    expect(old.stale).toBe(true);
    expect(old.line).toContain("2026-07-10");
    expect(old.line).toContain("135 days ago");

    const never = taskSyncStatus([], NOW);
    expect(never.lastSyncedAt).toBeNull();
    expect(never.stale).toBe(true);
    expect(never.line).toContain("lzo tasks sync");
  });
});
