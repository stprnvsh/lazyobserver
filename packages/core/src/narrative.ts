/**
 * The day's conversation as the eod distiller should see it: real user and
 * assistant text only, sampled evenly across the whole day to a budget.
 */

/** Sessions with at least this many chunks always keep one in the sample. */
export const NARRATIVE_MIN_SESSION_CHUNKS = 3;

export interface NarrativeItem {
  session_id: string;
  ts: number;
  role: string;
  content: string;
}

/** Tags the harness injects into user turns; their content is not a prompt. */
const INJECTED = [
  "system-reminder",
  "task-notification",
  "ide_[a-z_]+",
  "local-command-(?:stdout|stderr)",
  "command-(?:name|message|args)",
].join("|");
const BLOCK = new RegExp(`<(${INJECTED})\\b[^>]*>[\\s\\S]*?</\\1>`, "g");
// chunking (1200 chars) can split a block: drop an unclosed opening to the
// end, and an unopened closing from the start
const OPEN_TAIL = new RegExp(`<(?:${INJECTED})\\b[^>]*>[\\s\\S]*$`);
const CLOSE_HEAD = new RegExp(`^[\\s\\S]*?</(?:${INJECTED})>`);

export function stripInjected(content: string): string {
  return content
    .replace(BLOCK, "")
    .replace(OPEN_TAIL, "")
    .replace(CLOSE_HEAD, "")
    .trim();
}

/** Drop thinking, injected-only chunks and exact repeats; sort by time. */
export function cleanNarrative(items: NarrativeItem[]): NarrativeItem[] {
  const seen = new Set<string>();
  const out: NarrativeItem[] = [];
  for (const it of [...items].sort((a, b) => a.ts - b.ts)) {
    if (it.role === "thinking") continue;
    const content = stripInjected(it.content);
    if (!content || seen.has(content)) continue;
    seen.add(content);
    out.push({ ...it, content });
  }
  return out;
}

/** `q` evenly spaced items from a time-ordered list. */
function evenPick<T>(list: T[], q: number): T[] {
  const out: T[] = [];
  for (let i = 0; i < q; i++) {
    out.push(list[Math.floor(((i + 0.5) * list.length) / q)]);
  }
  return out;
}

const chars = (list: NarrativeItem[]): number =>
  list.reduce((n, it) => n + it.content.length, 0);

/**
 * Fit time-ordered items (cleanNarrative output) into `budget` characters. Each session gets a share
 * of the budget proportional to its size, sampled evenly over its time span;
 * sessions with NARRATIVE_MIN_SESSION_CHUNKS or more chunks keep at least one
 * (reserved first, so the sum stays within budget unless there are more such
 * sessions than the budget can hold).
 */
export function sampleNarrative(
  items: NarrativeItem[],
  budget: number,
): NarrativeItem[] {
  const total = chars(items);
  if (total <= budget) return items;

  const sessions = new Map<string, NarrativeItem[]>();
  for (const it of items) {
    const list = sessions.get(it.session_id) ?? [];
    list.push(it);
    sessions.set(it.session_id, list);
  }
  const floors = new Map<string, number>();
  for (const [id, list] of sessions) {
    if (list.length >= NARRATIVE_MIN_SESSION_CHUNKS) {
      floors.set(id, chars(evenPick(list, 1)));
    }
  }
  const spare = Math.max(0, budget - [...floors.values()].reduce((a, b) => a + b, 0));

  const picked: NarrativeItem[] = [];
  for (const [id, list] of sessions) {
    const size = chars(list);
    const allowance = (floors.get(id) ?? 0) + (spare * size) / total;
    let q = Math.min(list.length, Math.floor(allowance / (size / list.length)));
    while (q > 0 && chars(evenPick(list, q)) > allowance) q--;
    if (q === 0 && floors.has(id)) q = 1;
    picked.push(...evenPick(list, q));
  }
  return picked.sort((a, b) => a.ts - b.ts);
}

/** The most any `claude -p` lazyobserver runs is sent, prompt and material together. */
export const MAX_PROMPT_CHARS = 100_000;

/** Lines evenly sampled so that, joined by newlines, they fit in `budget` chars. */
export function fitLines(lines: string[], budget: number): string[] {
  let out = lines;
  const size = (l: string[]): number => l.reduce((n, x) => n + x.length + 1, 0);
  while (out.length > 0 && size(out) > budget) {
    const k = Math.max(0, Math.min(out.length - 1, Math.floor((out.length * budget) / size(out))));
    out = evenPick(out, k);
  }
  return out;
}
