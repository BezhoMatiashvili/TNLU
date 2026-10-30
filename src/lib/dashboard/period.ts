import { formatMonthLong, formatMonthShort, formatShortDate } from "./format";
import {
  DAY_MS,
  addDaysToKey,
  addMonthsToKey,
  dayKeysInRange,
  dayStartFromKey,
  daysBetweenKeys,
  isDayKey,
  isoWeekKey,
  monthStartFromKey,
  tbilisiDayKey,
  tbilisiDayStart,
  tbilisiMonthKey,
  tbilisiMonthStart,
} from "./tbilisi";

/**
 * The Home period (?p=) and every time window a section needs, resolved once per request
 * from one "now" so all sections agree.
 *
 * Families (design §2.2):
 * - event: things that happen at an instant (orders, revenue, chats). Current = [start, now),
 *   prior = the same span one period earlier, so "today" compares with yesterday up to the
 *   same hour and every period compares like with like.
 * - day: day-granular figures (ad spend is stored per ad-account day). Current = Tbilisi days
 *   from day(start) through today (partial); prior = the same number of whole days before.
 *   Its delta is hidden on "today": a partial day against a whole one isn't a comparison.
 *
 * Tracking start (critique M7): orders only exist from the 24 Oct 2026 cutover — earlier
 * rows are history inferred from chats and excluded. A window reaching further back would
 * divide 30 days of spend by 6 days of orders and compare against zero. So the top-level
 * windows here are CLIPPED to the tracking start (use them for anything that touches orders,
 * including both sides of a mixed figure like cost per sale), `priorClipped` says the prior
 * window reaches before tracking (hide every order-based delta), and `unclipped` keeps the
 * raw windows for figures that don't depend on orders at all (ad spend alone, new chats, bot).
 */

export const PERIOD_KEYS = ["today", "7d", "30d", "90d", "mtd"] as const;
export type PeriodKey = (typeof PERIOD_KEYS)[number];
export const DEFAULT_PERIOD: PeriodKey = "30d";

/** AppSetting holding the tracking start as a Tbilisi day key (owner-editable). */
export const TRACKING_START_SETTING_KEY = "orders_tracking_start";
/** The first real (non-backfill, non-test) order on prod: the 24 Oct 2026 cutover. */
export const DEFAULT_TRACKING_START_KEY = "2026-10-24";

/** The old Home took ?range=7|14|30|90 (days); the three that still exist map across. */
const LEGACY_RANGE = new Map<string, PeriodKey>([
  ["7", "7d"],
  ["30", "30d"],
  ["90", "90d"],
]);

const FIXED_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
/** Short periods still chart two weeks of days, so "today" has context around it. */
const MIN_CHART_DAYS = 14;

export type Window = { gte: Date; lt: Date };
/** Ad-account days as DATE keys: [from, toExclusive), `days` long. */
export type DayRange = { from: string; toExclusive: string; days: number };

export type ChartBucket = {
  /** Day key, or the Monday's day key for a week (group rows with tbilisiDayKey / isoWeekKey). */
  key: string;
  /** "30 ოქტ" — the day, or the first day the week bucket covers. */
  label: string;
  gte: Date;
  lt: Date;
  /** Shorter than a whole day/week: today's, this week's, or a week cut by the period start. */
  partial: boolean;
  /** Inside the selected period; the rest is context, drawn dimmed. */
  inPeriod: boolean;
  /** Ends at or before the tracking start: no order can exist here (the UI hides or greys it). */
  beforeTracking: boolean;
};
export type ChartBuckets = { unit: "day" | "week"; gte: Date; lt: Date; buckets: ChartBucket[] };

export type PeriodWindows = {
  event: { current: Window; prior: Window };
  day: { current: Window; prior: Window; adDays: { current: DayRange; prior: DayRange } };
};

export type ResolvedPeriod = PeriodWindows & {
  key: PeriodKey;
  now: Date;
  todayKey: string;
  /** Tbilisi midnight opening the period, before any clipping. */
  start: Date;
  startKey: string;
  /** Tbilisi days in the period, today (partial) included. */
  days: number;
  /** False on "today": a partial day against a whole one hides day-family deltas. */
  showDayDelta: boolean;
  /** Tbilisi midnight orders are tracked from (never later than today), or null for no clipping. */
  trackingStart: Date | null;
  trackingStartKey: string | null;
  /** The current window was shortened to begin at the tracking start (caption it). */
  clipped: boolean;
  /** The prior window reaches before the tracking start: hide every order-based delta. */
  priorClipped: boolean;
  /** The same windows without the tracking clip — only for figures that never touch orders. */
  unclipped: PeriodWindows;
  /** Chart buckets over max(period, 14 days); ISO weeks for 90d. Not clipped: see `beforeTracking`. */
  chart: ChartBuckets;
};

export type MonthBucket = {
  /** "YYYY-MM". */
  key: string;
  /** "ოქტ". */
  label: string;
  /** "ოქტომბერი 2026". */
  longLabel: string;
  gte: Date;
  lt: Date;
  /** The current month (cut at now) or the tracking month (cut at the tracking start). */
  partial: boolean;
};

export function isPeriodKey(value: unknown): value is PeriodKey {
  return typeof value === "string" && (PERIOD_KEYS as readonly string[]).includes(value);
}

function firstOf(value: string | string[] | null | undefined): string | undefined {
  return (Array.isArray(value) ? value[0] : value)?.trim().toLowerCase();
}

/**
 * ?p= wins; otherwise the legacy ?range= maps 7/30/90 across; anything else (including the
 * retired 14, junk, or a repeated param's later values) falls back to 30 days.
 */
export function parsePeriodParam(
  p?: string | string[] | null,
  legacyRange?: string | string[] | null,
): PeriodKey {
  const key = firstOf(p);
  if (isPeriodKey(key)) return key;
  const legacy = firstOf(legacyRange);
  return (legacy !== undefined && LEGACY_RANGE.get(legacy)) || DEFAULT_PERIOD;
}

/**
 * The tracking-start AppSetting as a day key: "2026-10-24", an ISO instant (placed on the
 * Tbilisi calendar), or an object carrying either under start/date/since. Null when unusable.
 */
export function parseTrackingStartSetting(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (isDayKey(text)) return text;
    const at = new Date(text);
    return /^\d{4}-\d{2}-\d{2}T/.test(text) && !Number.isNaN(at.getTime()) ? tbilisiDayKey(at) : null;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const field of ["start", "date", "since"]) {
      const parsed = parseTrackingStartSetting(record[field]);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** The tracking start a stored setting means, falling back to the 24 Oct cutover. */
export function trackingStartFromSetting(value: unknown): Date {
  return dayStartFromKey(parseTrackingStartSetting(value) ?? DEFAULT_TRACKING_START_KEY);
}

const ms = (d: Date) => d.getTime();
/** A window that is never inverted: an impossible range collapses to empty at `gte`. */
function windowOf(gte: Date, lt: Date): Window {
  return { gte, lt: ms(lt) < ms(gte) ? gte : lt };
}
function laterOf(a: Date, b: Date): Date {
  return ms(a) >= ms(b) ? a : b;
}
function earlierOf(a: Date, b: Date): Date {
  return ms(a) <= ms(b) ? a : b;
}
/** Day keys of a midnight-aligned window: its `lt` midnight names the first day NOT in it. */
function rangeOf(window: Window): DayRange {
  const from = tbilisiDayKey(window.gte);
  const toExclusive = ms(window.lt) > ms(window.gte) ? tbilisiDayKey(window.lt) : from;
  return { from, toExclusive, days: Math.max(0, daysBetweenKeys(from, toExclusive)) };
}

function clipWindow(window: Window, start: Date | null): Window {
  if (!start || ms(window.gte) >= ms(start)) return window;
  return windowOf(start, laterOf(window.lt, start));
}
function clipRange(range: DayRange, startKey: string | null): DayRange {
  if (!startKey || range.from >= startKey) return range;
  const toExclusive = range.toExclusive > startKey ? range.toExclusive : startKey;
  return { from: startKey, toExclusive, days: daysBetweenKeys(startKey, toExclusive) };
}
function clipWindows(w: PeriodWindows, start: Date | null, startKey: string | null): PeriodWindows {
  return {
    event: { current: clipWindow(w.event.current, start), prior: clipWindow(w.event.prior, start) },
    day: {
      current: clipWindow(w.day.current, start),
      prior: clipWindow(w.day.prior, start),
      adDays: { current: clipRange(w.day.adDays.current, startKey), prior: clipRange(w.day.adDays.prior, startKey) },
    },
  };
}

/**
 * Floor the tracking start to its Tbilisi midnight (an order at 01:00 on the 24th is in), and
 * never past today's — a mistyped future date must not empty every window.
 */
function normalizeTrackingStart(trackingStart: Date | null, today0: Date): Date | null {
  if (!trackingStart || Number.isNaN(ms(trackingStart))) return null;
  return earlierOf(tbilisiDayStart(trackingStart), today0);
}

function buildChart(
  key: PeriodKey,
  start: Date,
  startKey: string,
  todayKey: string,
  days: number,
  now: Date,
  trackingStart: Date | null,
): ChartBuckets {
  const beforeTracking = (lt: Date) => trackingStart !== null && ms(lt) <= ms(trackingStart);
  const buckets: ChartBucket[] = [];

  if (key === "90d") {
    // ~3px per daily bar on a phone is unreadable, so 90 days roll up into ISO weeks.
    const lastWeek = isoWeekKey(todayKey);
    for (let week = isoWeekKey(startKey); week <= lastWeek; week = addDaysToKey(week, 7)) {
      const naturalGte = dayStartFromKey(week);
      const naturalLt = dayStartFromKey(addDaysToKey(week, 7));
      const gte = laterOf(naturalGte, start);
      const lt = earlierOf(naturalLt, now);
      buckets.push({
        key: week,
        label: formatShortDate(tbilisiDayKey(gte)),
        gte,
        lt: laterOf(lt, gte),
        partial: ms(gte) > ms(naturalGte) || ms(lt) < ms(naturalLt),
        inPeriod: true,
        beforeTracking: beforeTracking(lt),
      });
    }
    return { unit: "week", gte: buckets[0].gte, lt: now, buckets };
  }

  const chartDays = Math.max(days, MIN_CHART_DAYS);
  for (const day of dayKeysInRange(addDaysToKey(todayKey, -(chartDays - 1)), addDaysToKey(todayKey, 1))) {
    const gte = dayStartFromKey(day);
    const naturalLt = new Date(ms(gte) + DAY_MS);
    const lt = laterOf(earlierOf(naturalLt, now), gte);
    buckets.push({
      key: day,
      label: formatShortDate(day),
      gte,
      lt,
      partial: day === todayKey,
      inPeriod: day >= startKey,
      beforeTracking: beforeTracking(naturalLt),
    });
  }
  return { unit: "day", gte: buckets[0].gte, lt: now, buckets };
}

/**
 * Every window for `key` at `now`. `trackingStart` (any instant on the first tracked day)
 * clips the top-level windows; null leaves them raw.
 */
export function resolvePeriod(key: PeriodKey, now: Date, trackingStart: Date | null = null): ResolvedPeriod {
  const todayKey = tbilisiDayKey(now);
  const today0 = dayStartFromKey(todayKey);
  const tomorrowKey = addDaysToKey(todayKey, 1);

  const startKey =
    key === "today" ? todayKey : key === "mtd" ? `${todayKey.slice(0, 8)}01` : addDaysToKey(todayKey, -(FIXED_DAYS[key] - 1));
  const start = dayStartFromKey(startKey);
  const days = daysBetweenKeys(startKey, tomorrowKey);

  let eventPrior: Window;
  let dayPrior: Window;
  if (key === "mtd") {
    // Last month up to the same point, never spilling into this month (Mar 31 -> all of Feb).
    const prevMonth0 = tbilisiMonthStart(now, 1);
    const elapsed = ms(now) - ms(start);
    eventPrior = windowOf(prevMonth0, new Date(Math.min(ms(prevMonth0) + elapsed, ms(start))));
    dayPrior = windowOf(prevMonth0, new Date(Math.min(ms(prevMonth0) + days * DAY_MS, ms(start))));
  } else {
    const span = days * DAY_MS;
    eventPrior = windowOf(new Date(ms(start) - span), new Date(ms(now) - span));
    dayPrior = windowOf(new Date(ms(start) - span), start);
  }

  const raw: PeriodWindows = {
    event: { current: windowOf(start, now), prior: eventPrior },
    day: {
      current: windowOf(start, now),
      prior: dayPrior,
      adDays: { current: { from: startKey, toExclusive: tomorrowKey, days }, prior: rangeOf(dayPrior) },
    },
  };

  const tracked = normalizeTrackingStart(trackingStart, today0);
  const trackedKey = tracked ? tbilisiDayKey(tracked) : null;
  const priorStart = earlierOf(eventPrior.gte, dayPrior.gte);

  return {
    ...clipWindows(raw, tracked, trackedKey),
    key,
    now,
    todayKey,
    start,
    startKey,
    days,
    showDayDelta: key !== "today",
    trackingStart: tracked,
    trackingStartKey: trackedKey,
    clipped: tracked !== null && ms(start) < ms(tracked),
    priorClipped: tracked !== null && ms(priorStart) < ms(tracked),
    unclipped: raw,
    chart: buildChart(key, start, startKey, todayKey, days, now, tracked),
  };
}

/**
 * The last `count` Tbilisi months ending with the current one, for the monthly P&L. Months
 * wholly before the tracking start are dropped and the tracking month starts at the tracking
 * day (M7: "start the P&L in the tracking month"), so no month shows spend against no orders.
 */
export function monthBuckets(now: Date, count: number, trackingStart: Date | null = null): MonthBucket[] {
  const tracked = normalizeTrackingStart(trackingStart, tbilisiDayStart(now));
  const currentKey = tbilisiMonthKey(now);
  const buckets: MonthBucket[] = [];
  for (let back = Math.max(0, count - 1); back >= 0; back--) {
    const key = addMonthsToKey(currentKey, -back);
    const naturalGte = monthStartFromKey(key);
    const naturalLt = monthStartFromKey(addMonthsToKey(key, 1));
    if (tracked && ms(naturalLt) <= ms(tracked)) continue;
    const gte = tracked ? laterOf(naturalGte, tracked) : naturalGte;
    const lt = laterOf(earlierOf(naturalLt, now), gte);
    buckets.push({
      key,
      label: formatMonthShort(key),
      longLabel: formatMonthLong(key),
      gte,
      lt,
      partial: ms(gte) > ms(naturalGte) || ms(lt) < ms(naturalLt),
    });
  }
  return buckets;
}
