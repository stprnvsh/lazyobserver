/**
 * Requirements encoded here (the eod distiller's view of a day):
 *  - Injected/system text is not conversation: system-reminder blocks, task
 *    notifications and IDE selection/open-file injections are stripped, also
 *    when chunking split a block across two chunks. Real prose survives.
 *  - cleanNarrative drops thinking chunks, chunks that were only injected
 *    text, and exact repeats; output is in time order.
 *  - sampleNarrative fits the budget by sampling the WHOLE day evenly, and
 *    every session with at least NARRATIVE_MIN_SESSION_CHUNKS chunks keeps at
 *    least one chunk.
 */
import { describe, expect, it } from "vitest";

import {
  cleanNarrative,
  NARRATIVE_MIN_SESSION_CHUNKS,
  sampleNarrative,
  stripInjected,
  type NarrativeItem,
} from "../src/narrative.js";

describe("stripInjected", () => {
  it("removes injected blocks and keeps the user's words", () => {
    expect(
      stripInjected(
        "fix the webhook\n<system-reminder>\nmemory index...\n</system-reminder>",
      ),
    ).toBe("fix the webhook");
    expect(
      stripInjected("<task-notification><task-id>a1</task-id> done</task-notification>"),
    ).toBe("");
    expect(stripInjected("<ide_selection>The user selected lines 1-9</ide_selection>")).toBe("");
    expect(stripInjected("<ide_opened_file>opened x.ts</ide_opened_file> why is this slow?")).toBe(
      "why is this slow?",
    );
  });

  it("removes blocks that chunking split in two", () => {
    expect(stripInjected("look at this\n<system-reminder>\nAs you answer the")).toBe(
      "look at this",
    );
    expect(stripInjected("user's questions ...\n</system-reminder>\nthanks")).toBe("thanks");
  });

  it("leaves ordinary text, code and markup alone", () => {
    const prose = "render <div class='x'>ok</div> and compare a < b > c";
    expect(stripInjected(prose)).toBe(prose);
  });
});

const item = (
  session_id: string,
  ts: number,
  role: string,
  content: string,
): NarrativeItem => ({ session_id, ts, role, content });

describe("cleanNarrative", () => {
  it("drops thinking, injected-only and repeated chunks, in time order", () => {
    const out = cleanNarrative([
      item("s1", 3, "assistant", "the fix is in the webhook"),
      item("s1", 1, "user", "why does the db not update?"),
      item("s1", 2, "thinking", "let me reason about RLS"),
      item("s1", 4, "user", "<system-reminder>todo list empty</system-reminder>"),
      item("s2", 5, "user", "why does the db not update?"),
    ]);
    expect(out.map((o) => o.content)).toEqual([
      "why does the db not update?",
      "the fix is in the webhook",
    ]);
  });
});

describe("sampleNarrative", () => {
  // a busy day: one long session 08:00-20:00 and a short one at 13:00
  const H = 3_600_000;
  const day: NarrativeItem[] = [];
  for (let i = 0; i < 600; i++) {
    day.push(item("big", 8 * H + i * 72_000, "user", `big ${i} `.padEnd(200, "x")));
  }
  for (let i = 0; i < NARRATIVE_MIN_SESSION_CHUNKS; i++) {
    day.push(item("small", 13 * H + i * 1000, "user", `small ${i} `.padEnd(200, "y")));
  }

  it("keeps everything when it fits", () => {
    expect(sampleNarrative(day.slice(0, 10), 60_000)).toHaveLength(10);
  });

  it("fits the budget and spans the whole day", () => {
    const out = sampleNarrative(day, 10_000);
    const chars = out.reduce((n, o) => n + o.content.length, 0);
    expect(chars).toBeLessThanOrEqual(10_000);
    expect(out.length).toBeGreaterThan(20);
    expect(out[0].ts).toBeLessThan(9 * H); // morning is covered
    expect(out[out.length - 1].ts).toBeGreaterThan(19 * H); // so is the evening
    const ts = out.map((o) => o.ts);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
  });

  it("represents every session with enough chunks", () => {
    const out = sampleNarrative(day, 10_000);
    expect(out.some((o) => o.session_id === "small")).toBe(true);
  });

  it("reserves a chunk for each such session without overshooting", () => {
    // short sessions whose middle chunk is long (A) or short (B)
    const many = [...Array(100)].map((_, i) => item("big", i * 1000, "user", "b".repeat(200)));
    const shapes = [[100, 600, 100], [100, 600, 100], [100, 600, 100], [100, 600, 100], [600, 100, 600]];
    shapes.forEach((lens, s) =>
      lens.forEach((len, i) => many.push(item(`s${s}`, 50_000 + s * 10 + i, "user", `${s}${i}`.padEnd(len, "z")))),
    );
    many.sort((a, b) => a.ts - b.ts);
    const out = sampleNarrative(many, 5_000);
    expect(out.reduce((n, o) => n + o.content.length, 0)).toBeLessThanOrEqual(5_000);
    shapes.forEach((_, s) => expect(out.some((o) => o.session_id === `s${s}`)).toBe(true));
  });

  it("stays within budget when the evenly picked chunks are longer than average", () => {
    const uneven = [...Array(10)].map((_, i) =>
      item("s", i, "user", `${i}`.padEnd(i % 2 ? 1000 : 10, "w")),
    );
    const out = sampleNarrative(uneven, 3_000);
    expect(out.reduce((n, o) => n + o.content.length, 0)).toBeLessThanOrEqual(3_000);
    expect(out.length).toBeGreaterThan(0);
  });
});
