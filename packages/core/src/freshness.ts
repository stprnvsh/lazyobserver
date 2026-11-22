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
