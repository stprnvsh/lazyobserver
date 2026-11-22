/**
 * Requirements encoded here:
 *  - The write lane runs jobs one at a time, in submission order.
 *  - A failing job rejects its own caller only; later jobs still run.
 *  - drain() waits for every queued job, including ones queued meanwhile.
 *  - After close(), new jobs are refused (shutdown stops new writes).
 */
import { describe, expect, it } from "vitest";

import { WriteLane } from "../src/ingest/lane.js";

const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("WriteLane", () => {
  it("runs jobs one at a time, in order", async () => {
    const lane = new WriteLane();
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    const job = (n: number, ms: number) => async (): Promise<number> => {
      active++;
      maxActive = Math.max(maxActive, active);
      await tick(ms);
      order.push(n);
      active--;
      return n;
    };
    const results = await Promise.all([
      lane.run(job(1, 20)),
      lane.run(job(2, 1)),
      lane.run(job(3, 5)),
    ]);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
  });

  it("a failing job does not block the next one", async () => {
    const lane = new WriteLane();
    const failed = lane.run(async () => {
      throw new Error("boom");
    });
    const next = lane.run(async () => "ran");
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ran");
  });

  it("drain waits for queued jobs, including ones queued while draining", async () => {
    const lane = new WriteLane();
    const done: string[] = [];
    void lane.run(async () => {
      await tick(10);
      done.push("a");
      void lane.run(async () => {
        await tick(10);
        done.push("b");
      });
    });
    await lane.drain();
    expect(done).toEqual(["a", "b"]);
    expect(lane.size).toBe(0);
  });

  it("refuses new jobs after close, once queued work has drained", async () => {
    const lane = new WriteLane();
    let ran = false;
    void lane.run(async () => {
      await tick(5);
      ran = true;
    });
    await lane.close();
    expect(ran).toBe(true);
    await expect(lane.run(async () => 1)).rejects.toThrow(/closed/);
  });
});
