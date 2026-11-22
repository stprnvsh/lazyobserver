/**
 * The day's conversation as the eod distiller should see it: real user and
 * assistant text only.
 */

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
