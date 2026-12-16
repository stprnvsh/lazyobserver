/**
 * An instrumented stand-in for the LanceDB-backed Store: every write
 * operation takes a little time and records how many writes were in flight
 * at once, so tests can prove the daemon never overlaps writes. Failures can
 * be injected per operation label ("mergeInsert:events", "optimize:events").
 */
import type { Store } from "@lazyobserver/core";

type Row = Record<string, unknown>;

export class FakeStore {
  active = 0;
  maxActive = 0;
  readonly ops: string[] = [];
  readonly tables = new Map<string, Map<string, Row>>();
  private readonly failures = new Map<string, number>();

  constructor(private readonly delayMs = 10) {}

  /** make the next `times` calls of `label` throw */
  failNext(label: string, times = 1): void {
    this.failures.set(label, (this.failures.get(label) ?? 0) + times);
  }

  rows(table: string): Row[] {
    return [...(this.tables.get(table)?.values() ?? [])];
  }

  asStore(): Store {
    return this as unknown as Store;
  }

  private async op<T>(label: string, fn: () => T): Promise<T> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.ops.push(label);
    try {
      await new Promise((r) => setTimeout(r, this.delayMs));
      const left = this.failures.get(label) ?? 0;
      if (left > 0) {
        this.failures.set(label, left - 1);
        throw new Error(`injected failure: ${label}`);
      }
      return fn();
    } finally {
      this.active--;
    }
  }

  async table(name: string): Promise<unknown> {
    const data = this.tables.get(name) ?? new Map<string, Row>();
    this.tables.set(name, data);
    const merge = (rows: Row[]): Promise<void> =>
      this.op(`mergeInsert:${name}`, () => {
        for (const r of rows) data.set(String(r.id), { ...r });
      });
    const builder = {
      whenMatchedUpdateAll: () => builder,
      whenNotMatchedInsertAll: () => builder,
      execute: merge,
    };
    return {
      mergeInsert: () => builder,
      update: (opts: { where: string; values: Row }) =>
        this.op(`update:${name}`, () => {
          const id = /id = '([^']*)'/.exec(opts.where)?.[1] ?? "";
          const row = data.get(id);
          if (row) Object.assign(row, opts.values);
        }),
      optimize: () => this.op(`optimize:${name}`, () => ({})),
    };
  }

  async tableNames(): Promise<string[]> {
    return [...this.tables.keys()];
  }

  /** versions optimizeChanged() reports; `seen` arguments are recorded */
  versions: Record<string, number> = {};
  readonly optimizeCalls: Record<string, number>[] = [];
  /** keepVersionsMs of each optimizeChanged call (undefined = the default) */
  readonly optimizeKeep: (number | undefined)[] = [];

  async optimizeChanged(
    seen: Record<string, number>,
    keepVersionsMs?: number,
  ): Promise<{ versions: Record<string, number>; optimized: string[] }> {
    return this.op("optimizeChanged", () => {
      this.optimizeCalls.push({ ...seen });
      this.optimizeKeep.push(keepVersionsMs);
      return { versions: { ...this.versions }, optimized: [] };
    });
  }

  async ensureFtsIndexes(): Promise<string[]> {
    return this.op("ensureFtsIndexes", () => []);
  }
}
