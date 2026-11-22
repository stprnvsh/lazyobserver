/**
 * Requirements encoded here (the eod distiller's view of a day):
 *  - Injected/system text is not conversation: system-reminder blocks, task
 *    notifications and IDE selection/open-file injections are stripped, also
 *    when chunking split a block across two chunks. Real prose survives.
 *  - cleanNarrative drops thinking chunks, chunks that were only injected
 *    text, and exact repeats; output is in time order.
 */
import { describe, expect, it } from "vitest";

import {
  cleanNarrative,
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
