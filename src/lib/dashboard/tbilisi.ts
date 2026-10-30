/**
 * Tbilisi calendar arithmetic for the Home dashboard.
 *
 * Georgia has been on UTC+4 all year since March 2005 (no daylight saving), so a fixed
 * offset is exact for every date this business has — the test cross-checks it against the
 * platform's own tz database. Fixed-offset arithmetic, rather than Intl, keeps these
 * helpers fast, allocation-light and independent of the server's own TZ: every function
 * reads only UTC fields, so the laptop (on Tbilisi time) and the droplet (on UTC) agree.
 *
 * Keys are plain strings so they work as Map keys, React cache arguments and SQL params:
 * a day is "YYYY-MM-DD", a month "YYYY-MM", and an ISO week is named by its Monday's day key.
 */

export const TBILISI_TZ = "Asia/Tbilisi";
export const TBILISI_OFFSET_MS = 4 * 3_600_000;
export const DAY_MS = 86_400_000;

const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_KEY_RE = /^(\d{4})-(\d{2})$/;

/** A Date whose UTC fields read as Tbilisi wall-clock time. Internal: never leaks out. */
function wallClock(at: Date): Date {
  return new Date(at.getTime() + TBILISI_OFFSET_MS);
}

function utcMsOfKey(key: string): number {
  const m = DAY_KEY_RE.exec(key);
  if (!m) throw new Error(`Not a day key (YYYY-MM-DD): ${JSON.stringify(key)}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Date.UTC rolls 2026-02-30 over into March; a key that doesn't round-trip is a typo.
  if (new Date(ms).toISOString().slice(0, 10) !== key) {
    throw new Error(`Not a calendar day: ${JSON.stringify(key)}`);
  }
  return ms;
}

export function isDayKey(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_KEY_RE.test(value)) return false;
  try {
    utcMsOfKey(value);
    return true;
  } catch {
    return false;
  }
}

/** The Tbilisi calendar day an instant falls on: 2026-10-29T20:00:00Z is "2026-10-30". */
export function tbilisiDayKey(at: Date): string {
  return wallClock(at).toISOString().slice(0, 10);
}

/** The UTC instant of Tbilisi midnight opening `key` ("2026-10-30" -> 2026-10-29T20:00:00Z). */
export function dayStartFromKey(key: string): Date {
  return new Date(utcMsOfKey(key) - TBILISI_OFFSET_MS);
}

/** Tbilisi midnight that opens the day `at` falls on. */
export function tbilisiDayStart(at: Date): Date {
  return dayStartFromKey(tbilisiDayKey(at));
}

export function addDaysToKey(key: string, days: number): string {
  return new Date(utcMsOfKey(key) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetweenKeys(from: string, to: string): number {
  return Math.round((utcMsOfKey(to) - utcMsOfKey(from)) / DAY_MS);
}

/** Every day key in [from, toExclusive). Empty when the range is empty or inverted. */
export function dayKeysInRange(from: string, toExclusive: string): string[] {
  const keys: string[] = [];
  for (let key = from; key < toExclusive; key = addDaysToKey(key, 1)) keys.push(key);
  return keys;
}

/** Day of the month, 1-31, of a day key. */
export function dayOfMonth(key: string): number {
  return new Date(utcMsOfKey(key)).getUTCDate();
}

/** "YYYY-MM" of the Tbilisi month `at` falls in. */
export function tbilisiMonthKey(at: Date): string {
  return tbilisiDayKey(at).slice(0, 7);
}

/** Tbilisi midnight on the 1st of the month `at` falls in, or of `monthsBack` months before it. */
export function tbilisiMonthStart(at: Date, monthsBack = 0): Date {
  const local = wallClock(at);
  // Date.UTC normalises a negative or >11 month index across year boundaries.
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - monthsBack, 1) - TBILISI_OFFSET_MS);
}

export function monthStartFromKey(monthKey: string): Date {
  const m = MONTH_KEY_RE.exec(monthKey);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) {
    throw new Error(`Not a month key (YYYY-MM): ${JSON.stringify(monthKey)}`);
  }
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1) - TBILISI_OFFSET_MS);
}

export function addMonthsToKey(monthKey: string, months: number): string {
  const start = wallClock(monthStartFromKey(monthKey));
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, 1)).toISOString().slice(0, 7);
}

/**
 * The ISO week (Monday start) a day belongs to, named by its Monday's day key. A Monday
 * names itself; Sunday 2026-11-01 belongs to "2026-10-26"; weeks cross year boundaries
 * freely (Thursday 2026-01-01 -> "2025-12-29").
 */
export function isoWeekKey(dayKey: string): string {
  const weekday = new Date(utcMsOfKey(dayKey)).getUTCDay(); // 0 = Sunday
  return addDaysToKey(dayKey, -((weekday + 6) % 7));
}
