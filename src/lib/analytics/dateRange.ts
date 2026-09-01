/**
 * Single source of truth for "what day is it" in this app — always UTC
 * midnight, so window boundaries line up with `@db.Date` columns
 * (AdInsightDaily.date, PageSnapshot.date) regardless of server wall-clock
 * time. Every trend/delta query in src/lib/analytics should derive its
 * window from these, not compute `Date` arithmetic inline.
 */
export function utcMidnight(d: Date = new Date()): Date {
  const copy = new Date(d);
  copy.setUTCHours(0, 0, 0, 0);
  return copy;
}

/** UTC midnight `n` days before `from` (UTC midnight by default). */
export function daysAgo(n: number, from: Date = utcMidnight()): Date {
  const copy = new Date(from);
  copy.setUTCDate(copy.getUTCDate() - n);
  return copy;
}

export type DateWindow = { gte: Date; lt: Date };

/**
 * Two adjacent `days`-long windows: `current` runs from `days - 1` days ago
 * through the end of today (inclusive of today), `prior` is the equal-length
 * window immediately before that. Used for every week-over-week (or
 * N-days-over-N-days) delta tile.
 */
export function currentAndPriorWindow(
  days: number,
  today: Date = utcMidnight(),
): { current: DateWindow; prior: DateWindow } {
  const tomorrow = daysAgo(-1, today);
  const currentStart = daysAgo(days - 1, today);
  const priorStart = daysAgo(days * 2 - 1, today);
  return {
    current: { gte: currentStart, lt: tomorrow },
    prior: { gte: priorStart, lt: currentStart },
  };
}

/**
 * Parse a `?range=N` search param against an allowed set, falling back to `fallback`.
 * Deliberately not in date-range-picker.tsx: that file is "use client", which makes
 * every one of its exports a client reference — a server component page can't call
 * a plain function from a "use client" file, even a pure one with no browser API use.
 */
export function parseRangeParam(
  value: string | string[] | undefined,
  allowed: number[],
  fallback: number,
): number {
  const parsed = Array.isArray(value) ? Number(value[0]) : Number(value);
  return allowed.includes(parsed) ? parsed : fallback;
}

/**
 * Same as `parseRangeParam`, but also accepts the literal `"all"` value (no lower bound
 * on the date filter at all) — for views like /conversations where the real archive
 * predates any fixed-day range option by years.
 */
export function parseRangeOrAllParam(
  value: string | string[] | undefined,
  allowed: number[],
  fallback: number,
): number | "all" {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === "all") return "all";
  return parseRangeParam(raw, allowed, fallback);
}

/** Inclusive list of `n` day strings (YYYY-MM-DD) ending today, for building trend series. */
export function lastNDayStrings(n: number, today: Date = utcMidnight()): string[] {
  const days: string[] = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    days.push(daysAgo(i, today).toISOString().slice(0, 10));
  }
  return days;
}
