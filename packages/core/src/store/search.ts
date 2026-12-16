/**
 * smartSearch — the retrieval primitive every consumer (MCP tools, `lzo ask`,
 * the brief, the web search) uses.
 *
 * Vector and BM25 candidates are fused by weighted reciprocal rank. BM25
 * counts fully for identifiers (snake_case, CamelCase, codes, paths, quoted
 * text), where an exact hit is the answer; for natural-language questions it
 * counts half, because keyword hits on common words pushed the semantically
 * right record off rank 1 (12-16 eval: equal-weight RRF ranked it first for
 * 5-6 of 10 questions, vector-only for 7). Without a full-text index it
 * degrades to vector search; vector search covers unindexed rows by brute
 * force, so new records are always findable.
 */
import type { Store } from "./index.js";
import type { TableName } from "./schemas.js";

export interface SmartSearchOptions {
  query: string;
  vector: number[];
  k?: number;
  where?: string;
}

export interface SmartSearchResult {
  rows: Record<string, unknown>[];
  mode: "hybrid" | "vector";
}

const RRF_K = 60;
/** BM25's weight against the vector ranking for a natural-language query */
export const NL_KEYWORD_WEIGHT = 0.5;

/** Does the query name something exactly (an id, a code, a path)? */
export function looksLikeIdentifier(q: string): boolean {
  return /[_\d]|[a-z][A-Z]|\b[A-Z]{2,}\b|[`"']|\w[-./]\w/.test(q);
}

export async function smartSearch(
  store: Store,
  tableName: TableName,
  opts: SmartSearchOptions,
): Promise<SmartSearchResult> {
  const tbl = await store.table(tableName);
  const k = opts.k ?? 10;
  const pool = Math.max(3 * k, 20);
  let vq = tbl.query().nearestTo(opts.vector).limit(pool);
  if (opts.where) vq = vq.where(opts.where);
  const vec = (await vq.toArray()) as Record<string, unknown>[];
  let fts: Record<string, unknown>[] = [];
  let mode: SmartSearchResult["mode"] = "hybrid";
  try {
    let fq = tbl.query().fullTextSearch(opts.query).limit(pool);
    if (opts.where) fq = fq.where(opts.where);
    fts = (await fq.toArray()) as Record<string, unknown>[];
  } catch {
    mode = "vector"; // no FTS index yet (or an FTS query failure)
  }
  const keywordWeight = looksLikeIdentifier(opts.query) ? 1 : NL_KEYWORD_WEIGHT;
  const score = new Map<string, number>();
  const rows = new Map<string, Record<string, unknown>>();
  const add = (list: Record<string, unknown>[], w: number): void => {
    list.forEach((r, i) => {
      const id = String(r.id);
      score.set(id, (score.get(id) ?? 0) + w / (RRF_K + i + 1));
      if (!rows.has(id)) rows.set(id, r);
    });
  };
  add(vec, 1);
  add(fts, keywordWeight);
  return {
    rows: [...score]
      .sort((a, b) => b[1] - a[1])
      .slice(0, k)
      .map(([id]) => rows.get(id)!),
    mode,
  };
}

/** Local YYYY-MM-DD (the user's timezone, not UTC). */
export function localDate(d: Date = new Date()): string {
  return d.toLocaleDateString("en-CA");
}
