/**
 * Freshness rules for context handed back to sessions. Stale context is
 * worse than none: a months-old day doc presented as "last day" misleads.
 */

/** A day doc older than this many days is not injected into the brief. */
export const DAY_DOC_MAX_AGE_DAYS = 3;

/** Whole calendar days from `date` to `today` (both YYYY-MM-DD). */
export function daysBetween(date: string, today: string): number {
  return Math.round((Date.parse(today) - Date.parse(date)) / 86_400_000);
}

export function isRecentDayDoc(
  date: string,
  today: string,
  maxAgeDays: number = DAY_DOC_MAX_AGE_DAYS,
): boolean {
  const age = daysBetween(date, today);
  return age >= 0 && age <= maxAgeDays;
}

/** A task list whose newest sync is older than this is stale. */
export const TASK_SYNC_STALE_HOURS = 24;

export interface TaskSyncStatus {
  lastSyncedAt: number | null;
  stale: boolean;
  /** one human line: when the list was synced, plus a warning if stale */
  line: string;
}

/** When was the task list last synced (newest `synced_at`), and is it stale? */
export function taskSyncStatus(
  rows: { synced_at?: unknown }[],
  now: number = Date.now(),
): TaskSyncStatus {
  const times = rows.map((r) => Number(r.synced_at)).filter((n) => n > 0);
  if (times.length === 0) {
    return {
      lastSyncedAt: null,
      stale: true,
      line: "Tasks never synced. Run `lzo tasks sync`.",
    };
  }
  const last = Math.max(...times);
  const hours = Math.floor((now - last) / 3_600_000);
  const stale = hours >= TASK_SYNC_STALE_HOURS;
  const when = new Date(last).toLocaleString("sv-SE").slice(0, 16);
  const ago = hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`;
  return {
    lastSyncedAt: last,
    stale,
    line:
      `Tasks last synced ${when} (${ago}).` +
      (stale
        ? ` Stale: older than ${TASK_SYNC_STALE_HOURS} h. Run \`lzo tasks sync\`.`
        : ""),
  };
}
