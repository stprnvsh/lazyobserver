/**
 * Table maintenance, on the write lane like every other write.
 *
 *  - every tick: create the FTS indexes that are missing (reads only,
 *    unless one has to be created)
 *  - nightly: the first tick at or after 03:00 local compacts the tables
 *    whose version moved since their last compaction and prunes every
 *    older version (a reader still on one at 03:00 retries). The old hourly optimize rewrote events (~569 MB) and
 *    messages (~187 MB) whole each time, about 18 GB of writes a day, and
 *    gave untouched tables a new version every hour.
 *
 * The versions left by the last compaction and its date persist in
 * maintenance-state.json, so a restart neither re-runs tonight's pass nor
 * forgets which tables are dirty.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { localDate, paths, type Store } from "@lazyobserver/core";

import type { WriteLane } from "./ingest/lane.js";

interface MaintenanceState {
  /** local date of the nightly slot last compacted */
  lastCompaction: string;
  /** table versions right after that compaction */
  versions: Record<string, number>;
}

export class Maintenance {
  private state: MaintenanceState = { lastCompaction: "", versions: {} };
  private readonly file = path.join(paths.home(), "maintenance-state.json");
  private readonly now: () => Date;
  private readonly hour: number;

  constructor(
    private readonly store: Store,
    private readonly lane: WriteLane,
    opts: { now?: () => Date; hour?: number } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.hour = opts.hour ?? 3;
  }

  /** Restore saved state; tables never seen before start clean at their current version. */
  async load(): Promise<void> {
    let saved: Partial<MaintenanceState> = {};
    try {
      saved = JSON.parse(await readFile(this.file, "utf8")) as MaintenanceState;
    } catch {
      /* first start */
    }
    const { versions } = await this.lane.run(() => this.store.optimizeChanged({}));
    this.state = {
      lastCompaction: saved.lastCompaction ?? this.slot(),
      versions: { ...versions, ...saved.versions },
    };
    await this.save();
  }

  async tick(): Promise<{ created: string[]; optimized: string[] }> {
    return this.lane.run(async () => {
      const created = await this.store.ensureFtsIndexes();
      if (this.slot() === this.state.lastCompaction) return { created, optimized: [] };
      // keep no older version: the last pre-compaction one is seconds old, and
      // keeping it kept a whole second copy of every compacted table a day
      const { versions, optimized } = await this.store.optimizeChanged(this.state.versions, 0);
      this.state = { lastCompaction: this.slot(), versions };
      await this.save();
      return { created, optimized };
    });
  }

  /** local date of the last nightly compaction */
  get lastCompaction(): string {
    return this.state.lastCompaction;
  }

  /** local date of the most recent nightly slot at or before now */
  private slot(): string {
    const d = this.now();
    if (d.getHours() < this.hour) d.setDate(d.getDate() - 1);
    return localDate(d);
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), "utf8");
    await rename(tmp, this.file);
  }
}
