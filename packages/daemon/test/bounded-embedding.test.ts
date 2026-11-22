/**
 * Requirements encoded here:
 *  - flush() embeds in batches of at most 32 texts. It used to embed the
 *    whole queue in one call; a 64 x 1,200-char batch alone reaches 1.48 GB
 *    RSS and the daemon once died of a heap OOM in tokenizer tensors.
 *  - One flush commits at most 2,000 rows per table; the rest wait for the
 *    next flush. Vectors from batches that succeeded survive a later failure.
 *  - Text is cut to the model's 256-token window before embedding, using the
 *    model's own tokenizer ([CLS] and [SEP] included).
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { truncateToTokens, modelTokenCounter, MAX_EMBED_TOKENS } from "../src/ingest/embed.js";
import { Writer, type EventRow } from "../src/ingest/writer.js";
import { FakeStore } from "./helpers/fake-store.js";

let tmp: string;
let clock = 0;
const now = (): number => clock;

function recordingEmbed(): { calls: number[]; embed: (t: string[]) => Promise<number[][]> } {
  const calls: number[] = [];
  return {
    calls,
    embed: async (texts) => {
      calls.push(texts.length);
      return texts.map(() => new Array(384).fill(0.1));
    },
  };
}

function message(id: string): Parameters<Writer["queueMessage"]>[0] {
  return { id, session_id: "s", ts: 1, role: "user", seq: 0, content: `text ${id}`, repo: "", profile: "" };
}

function event(id: string): EventRow {
  return {
    id, ts: 1, session_id: "s", surface: "", actor: "user", kind: "prompt", repo: "",
    workspace: "", branch: "", task_id: "", payload: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0,
  };
}

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "lazyobs-embed-"));
  process.env.LAZYOBSERVER_HOME = tmp;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  delete process.env.LAZYOBSERVER_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe("bounded embedding", () => {
  it("embeds in batches of at most 32", async () => {
    const fake = new FakeStore(0);
    const { calls, embed } = recordingEmbed();
    const writer = new Writer(fake.asStore(), embed, { now });
    for (let i = 0; i < 70; i++) writer.queueMessage(message(`m${i}`));
    await writer.flush();
    expect(calls).toEqual([32, 32, 6]);
    expect(fake.rows("messages")).toHaveLength(70);
  });

  it("commits at most 2,000 rows per table per flush", async () => {
    const fake = new FakeStore(0);
    const { calls, embed } = recordingEmbed();
    const writer = new Writer(fake.asStore(), embed, { now });
    for (let i = 0; i < 2_500; i++) writer.queueMessage(message(`b${i}`));
    for (let i = 0; i < 2_001; i++) writer.queueEvent(event(`e${i}`));

    await writer.flush();
    expect(fake.rows("messages")).toHaveLength(2_000);
    expect(fake.rows("events")).toHaveLength(2_000);
    expect(writer.pending).toBe(501);
    expect(Math.max(...calls)).toBeLessThanOrEqual(32);

    await writer.flush();
    expect(fake.rows("messages")).toHaveLength(2_500);
    expect(fake.rows("events")).toHaveLength(2_001);
  });

  it("keeps vectors from successful batches when a later batch fails", async () => {
    const fake = new FakeStore(0);
    let embedded = 0;
    let failOnce = true;
    const embed = async (texts: string[]): Promise<number[][]> => {
      if (embedded === 32 && failOnce) {
        failOnce = false;
        throw new Error("OOM");
      }
      embedded += texts.length;
      return texts.map(() => new Array(384).fill(0.1));
    };
    const writer = new Writer(fake.asStore(), embed, { now });
    for (let i = 0; i < 40; i++) writer.queueMessage(message(`k${i}`));
    await writer.flush(); // batch 1 ok, batch 2 throws
    clock += 60_000;
    await writer.flush();
    expect(embedded).toBe(40); // the first 32 were not embedded again
    expect(fake.rows("messages")).toHaveLength(40);
  });
});

describe("truncateToTokens", () => {
  const words = (t: string): number => t.split(/\s+/).filter(Boolean).length + 2;

  it("leaves text within the limit untouched", () => {
    expect(truncateToTokens("a b c", 256, words)).toBe("a b c");
  });

  it("cuts text to at most the limit", () => {
    const long = Array.from({ length: 1_000 }, (_, i) => `w${i}`).join(" ");
    const cut = truncateToTokens(long, 256, words);
    expect(words(cut)).toBeLessThanOrEqual(256);
    expect(words(cut)).toBeGreaterThan(200); // not over-trimmed
    expect(long.startsWith(cut)).toBe(true);
  });

  it("never splits a surrogate pair", () => {
    const perChar = (t: string): number => [...t].length + 2;
    const cut = truncateToTokens("😀".repeat(300), 10, perChar);
    expect(cut).toBe("😀".repeat(8));
  });

  it("uses the model's tokenizer: 256 tokens including [CLS]/[SEP]", async () => {
    const count = await modelTokenCounter();
    expect(count("hello world")).toBe(4);
    const cut = truncateToTokens("lazyobserver ".repeat(400), MAX_EMBED_TOKENS, count);
    expect(count(cut)).toBeLessThanOrEqual(256);
    expect(count(cut)).toBeGreaterThan(240);
  }, 60_000);
});
