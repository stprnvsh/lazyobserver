/**
 * Embedding input bounds. all-MiniLM-L6-v2 was trained on short inputs and
 * sentence-transformers caps it at 256 tokens, but its tokenizer config says
 * 512, so transformers.js would pad a batch to 512 tokens. Cutting text to
 * 256 tokens first bounds both recall drift and tensor memory.
 */
import { EMBEDDING_MODEL, paths } from "@lazyobserver/core";

export const MAX_EMBED_TOKENS = 256;

/** tokens the model sees for `text`, [CLS] and [SEP] included */
export type CountTokens = (text: string) => number;

/** Longest prefix of `text` within `maxTokens`; never splits a surrogate pair. */
export function truncateToTokens(
  text: string,
  maxTokens: number,
  count: CountTokens,
): string {
  // a BERT token covers at least one UTF-16 unit: short text always fits
  if (text.length + 2 <= maxTokens) return text;
  let n = count(text);
  let end = text.length;
  while (n > maxTokens && end > 0) {
    end = Math.floor(end * (maxTokens / n) * 0.98);
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--; // lone high surrogate
    n = count(text.slice(0, end));
  }
  return text.slice(0, end);
}

/**
 * The embedding model's own tokenizer as a token counter. Loads from the
 * model cache the Embedder already filled. `@huggingface/transformers` is
 * @lazyobserver/core's dependency (the daemon always installs with it).
 */
export async function modelTokenCounter(): Promise<CountTokens> {
  const { AutoTokenizer, env } = await import("@huggingface/transformers");
  env.cacheDir = paths.models();
  const tokenizer = await AutoTokenizer.from_pretrained(EMBEDDING_MODEL);
  return (text) => tokenizer.encode(text).length;
}
