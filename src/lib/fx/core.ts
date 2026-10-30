/**
 * Exchange rates that turn ad spend (billed in the ad account's currency — USD for TNLU) into
 * lari, so Home can set ads against sales. Pure: no database, no network. sync.ts reads and
 * writes the three app_setting rows below; nbg.ts talks to the National Bank of Georgia.
 *
 * Storage (app_setting, so no migration):
 *  - fx_rates    { v: 1, rates: { USD: { "2026-10-29": 2.5957, … } } }: GEL per ONE unit, keyed
 *                by the day the rate was in force. Only the sync writes it.
 *  - fx_settings { manualGelPerUnit: { USD: 2.7 }, updatedAt }: the owner's fallback rate.
 *  - fx_status   when the sync last ran, its last error, and days NBG answered without a rate.
 *
 * Which rate a spend day uses (rateFor):
 *  1. GEL → 1.
 *  2. The newest NBG rate dated on or before that day, so weekends and holidays carry the last
 *     rate. Never a rate dated after the day: it didn't exist when the money was spent.
 *  3. That rate is more than MAX_NBG_STALE_DAYS older than the day and the owner set a manual
 *     rate → the manual rate.
 *  4. No NBG rate on or before the day → the manual rate.
 *  5. Neither → missing: the GEL figure is unknown (null), never 0.
 *  A stale NBG rate with no manual rate is still used, flagged by staleDays: an old official
 *  rate is a better estimate than none, and the caption says how old it is.
 *
 * Amounts in different currencies are never added together; only their GEL conversions are.
 */

export const FX_RATES_KEY = "fx_rates";
export const FX_SETTINGS_KEY = "fx_settings";
export const FX_STATUS_KEY = "fx_status";

/** An NBG rate older than this (in days, relative to the spend day) gives way to a manual rate. */
export const MAX_NBG_STALE_DAYS = 7;
/**
 * Plausible GEL per one unit. It bounds the owner's manual rate and catches a misread NBG reply
 * (a rate quoted per 100 units, or the quantity ignored) before it reaches a money figure.
 */
export const MIN_GEL_PER_UNIT = 0.1;
export const MAX_GEL_PER_UNIT = 100;
/** A past day NBG answered without a rate is asked again only after this long. */
export const NO_RATE_RECHECK_DAYS = 7;

const DAY_MS = 86_400_000;
/** Georgia has been UTC+4 all year since 2005 (no DST). */
const TBILISI_OFFSET_MS = 4 * 3_600_000;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;

// --- Day keys ("YYYY-MM-DD"), all arithmetic in UTC so no local timezone leaks in -----------

function dayNumber(key: string): number {
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10))) / DAY_MS;
}

export function isDayKey(value: unknown): value is string {
  if (typeof value !== "string" || !DAY_KEY.test(value)) return false;
  return new Date(dayNumber(value) * DAY_MS).toISOString().slice(0, 10) === value;
}

/** The Tbilisi calendar day of an instant. */
export function tbilisiDayKey(at: Date): string {
  return new Date(at.getTime() + TBILISI_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(key: string, days: number): string {
  return new Date((dayNumber(key) + days) * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** "usd " → "USD"; null for anything that isn't a three-letter code. */
export function normalizeCurrency(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return CURRENCY.test(code) ? code : null;
}

export function isPlausibleRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_GEL_PER_UNIT && value <= MAX_GEL_PER_UNIT;
}

// --- Stored documents: parsed entry by entry, so one bad value can't blank the rest ----------

/** currency → day → GEL per one unit. */
export type RateTable = Record<string, Record<string, number>>;
export type FxRatesDoc = { v: 1; rates: RateTable };
export type FxSettingsDoc = { manualGelPerUnit: Record<string, number>; updatedAt: string | null };
export type FxErrorKind = "network" | "http" | "unreadable" | "format" | "unexpected";
export type FxRunCounts = { requested: number; stored: number; noRate: number; failed: number };
export type FxStatusDoc = {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorKind: FxErrorKind | null;
  lastRun: FxRunCounts | null;
  /** Past days NBG answered without a usable rate: currency → day → when we asked (ISO). */
  noRate: Record<string, Record<string, string>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function parseFxRatesDoc(json: unknown): FxRatesDoc {
  const rates: RateTable = {};
  const stored = isRecord(json) && isRecord(json.rates) ? json.rates : {};
  for (const [rawCurrency, days] of Object.entries(stored)) {
    const currency = normalizeCurrency(rawCurrency);
    if (!currency || !isRecord(days)) continue;
    const clean = (rates[currency] ??= {});
    for (const [day, rate] of Object.entries(days)) {
      if (isDayKey(day) && isPlausibleRate(rate)) clean[day] = rate;
    }
  }
  return { v: 1, rates };
}

export function parseFxSettingsDoc(json: unknown): FxSettingsDoc {
  const manualGelPerUnit: Record<string, number> = {};
  const stored = isRecord(json) && isRecord(json.manualGelPerUnit) ? json.manualGelPerUnit : {};
  for (const [rawCurrency, rate] of Object.entries(stored)) {
    const currency = normalizeCurrency(rawCurrency);
    if (currency && currency !== "GEL" && isPlausibleRate(rate)) manualGelPerUnit[currency] = rate;
  }
  return { manualGelPerUnit, updatedAt: isRecord(json) ? stringOrNull(json.updatedAt) : null };
}

const ERROR_KINDS: readonly FxErrorKind[] = ["network", "http", "unreadable", "format", "unexpected"];

export function parseFxStatusDoc(json: unknown): FxStatusDoc {
  const doc = isRecord(json) ? json : {};
  const run = isRecord(doc.lastRun) ? doc.lastRun : null;
  const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0);
  const noRate: FxStatusDoc["noRate"] = {};
  if (isRecord(doc.noRate)) {
    for (const [rawCurrency, days] of Object.entries(doc.noRate)) {
      const currency = normalizeCurrency(rawCurrency);
      if (!currency || !isRecord(days)) continue;
      const clean = (noRate[currency] ??= {});
      for (const [day, at] of Object.entries(days)) {
        if (isDayKey(day) && typeof at === "string" && Number.isFinite(Date.parse(at))) clean[day] = at;
      }
    }
  }
  return {
    lastAttemptAt: stringOrNull(doc.lastAttemptAt),
    lastSuccessAt: stringOrNull(doc.lastSuccessAt),
    lastError: stringOrNull(doc.lastError),
    lastErrorKind: ERROR_KINDS.find((kind) => kind === doc.lastErrorKind) ?? null,
    lastRun: run
      ? { requested: count(run.requested), stored: count(run.stored), noRate: count(run.noRate), failed: count(run.failed) }
      : null,
    noRate,
  };
}

// --- The book and the per-day rate --------------------------------------------------------

export type FxBook = {
  /** NBG rates per currency, sorted by day ascending. */
  nbg: Record<string, { day: string; gelPerUnit: number }[]>;
  /** The owner's fallback rate per currency. */
  manual: Record<string, number>;
};

/** Accepts raw tables (e.g. straight from the parsers); drops anything malformed. */
export function buildFxBook(rates: RateTable, manual: Record<string, number>): FxBook {
  const nbg: FxBook["nbg"] = {};
  for (const [rawCurrency, days] of Object.entries(rates)) {
    const currency = normalizeCurrency(rawCurrency);
    if (!currency || !isRecord(days)) continue;
    const list = (nbg[currency] ??= []);
    for (const [day, gelPerUnit] of Object.entries(days)) {
      if (isDayKey(day) && isPlausibleRate(gelPerUnit)) list.push({ day, gelPerUnit });
    }
    list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  }
  const cleanManual: Record<string, number> = {};
  for (const [rawCurrency, rate] of Object.entries(manual)) {
    const currency = normalizeCurrency(rawCurrency);
    if (currency && currency !== "GEL" && isPlausibleRate(rate)) cleanManual[currency] = rate;
  }
  return { nbg, manual: cleanManual };
}

export type RateSource = "identity" | "nbg" | "manual";
export type RateLookup = {
  gelPerUnit: number | null;
  source: RateSource | null;
  /** The day the NBG rate is dated; null for identity, manual and missing. */
  rateDay: string | null;
  /** Days between rateDay and the day asked about (0 = that day's own rate); null unless NBG. */
  staleDays: number | null;
};

const MISSING: RateLookup = { gelPerUnit: null, source: null, rateDay: null, staleDays: null };

/** The newest entry dated on or before `day`, by binary search over the sorted list. */
function latestOnOrBefore(list: readonly { day: string; gelPerUnit: number }[] | undefined, day: string) {
  if (!list || list.length === 0) return null;
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].day <= day) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found >= 0 ? list[found] : null;
}

export function rateFor(book: FxBook, currency: string, day: string): RateLookup {
  const code = normalizeCurrency(currency);
  if (code === "GEL") return { gelPerUnit: 1, source: "identity", rateDay: null, staleDays: null };
  if (!code || !isDayKey(day)) return MISSING;
  const manual = book.manual[code];
  const nbg = latestOnOrBefore(book.nbg[code], day);
  if (nbg) {
    const staleDays = daysBetween(nbg.day, day);
    if (staleDays <= MAX_NBG_STALE_DAYS || manual == null) {
      return { gelPerUnit: nbg.gelPerUnit, source: "nbg", rateDay: nbg.day, staleDays };
    }
  }
  if (manual != null) return { gelPerUnit: manual, source: "manual", rateDay: null, staleDays: null };
  return MISSING;
}

// --- Converting daily amounts --------------------------------------------------------------

/** An amount spent in `currency` on `day` (the ad account's own calendar day). */
export type NativeDayAmount = { day: string; currency: string; amount: number };

export type ConvertedDay = {
  day: string;
  currency: string;
  amount: number;
  /** null when the day has spend but no rate. */
  gel: number | null;
  source: RateSource | null;
  rateDay: string | null;
  staleDays: number | null;
};

export type FxQuality = {
  /** (day, currency) pairs with spend but no rate at all. Any of them makes the GEL total null. */
  missing: { day: string; currency: string }[];
  /** Days converted with the owner's manual rate. */
  manualDays: number;
  /** Days converted with an NBG rate older than MAX_NBG_STALE_DAYS (no manual rate was set). */
  staleNbgDays: number;
  /** The oldest NBG rate used, in days behind its spend day (0 = every day had its own rate). */
  maxStaleDays: number;
  /** The rate behind the latest day with spend: the "1$ = 2.60₾ (NBG, 29 Oct)" caption. */
  latestRate: { day: string; currency: string; gelPerUnit: number; source: RateSource; rateDay: string | null } | null;
};

export type ConvertedTotal = {
  /** Sum in GEL, rounded to tetri; null when any day with spend has no rate. */
  gel: number | null;
  /** Totals per native currency, never added across currencies. */
  native: Record<string, number>;
  /** One entry per (day, currency), sorted by day then currency. */
  days: ConvertedDay[];
  quality: FxQuality;
};

const round = (value: number, places: number) => {
  const f = 10 ** places;
  return Math.round(value * f) / f;
};

/**
 * Converts each (day, currency) at that day's rate, then adds up the lari. Rows may repeat a
 * (day, currency) pair (e.g. one per campaign); they are summed first. A day whose amount is 0
 * needs no rate, so a quiet day can't make the total unknown.
 */
export function convertDaily(rows: readonly NativeDayAmount[], book: FxBook): ConvertedTotal {
  const groups = new Map<string, { day: string; currency: string; amount: number; valid: boolean }>();
  for (const row of rows) {
    const currency = normalizeCurrency(row.currency) ?? String(row.currency);
    const key = `${row.day}|${currency}`;
    const group = groups.get(key) ?? { day: row.day, currency, amount: 0, valid: true };
    if (Number.isFinite(row.amount)) group.amount += row.amount;
    else group.valid = false;
    groups.set(key, group);
  }

  const native: Record<string, number> = {};
  const days: ConvertedDay[] = [];
  const quality: FxQuality = { missing: [], manualDays: 0, staleNbgDays: 0, maxStaleDays: 0, latestRate: null };
  let gelSum = 0;
  let latest: { day: string; amount: number } | null = null;

  const sorted = [...groups.values()].sort((a, b) =>
    a.day < b.day ? -1 : a.day > b.day ? 1 : a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0,
  );
  for (const g of sorted) {
    // A non-finite row makes its day unknown in GEL; the native total keeps what is known.
    native[g.currency] = round((native[g.currency] ?? 0) + g.amount, 2);
    if (g.valid && g.amount === 0) {
      days.push({ day: g.day, currency: g.currency, amount: 0, gel: 0, source: null, rateDay: null, staleDays: null });
      continue;
    }
    const rate = g.valid ? rateFor(book, g.currency, g.day) : MISSING;
    if (rate.gelPerUnit == null || rate.source == null) {
      quality.missing.push({ day: g.day, currency: g.currency });
      days.push({ day: g.day, currency: g.currency, amount: g.amount, gel: null, source: null, rateDay: null, staleDays: null });
      continue;
    }
    const gel = g.amount * rate.gelPerUnit;
    gelSum += gel;
    if (rate.source === "manual") quality.manualDays += 1;
    if (rate.source === "nbg" && rate.staleDays != null) {
      quality.maxStaleDays = Math.max(quality.maxStaleDays, rate.staleDays);
      if (rate.staleDays > MAX_NBG_STALE_DAYS) quality.staleNbgDays += 1;
    }
    // The caption is about conversion, so GEL (identity) never becomes "the latest rate".
    const newer = !latest || g.day > latest.day || (g.day === latest.day && Math.abs(g.amount) > Math.abs(latest.amount));
    if (rate.source !== "identity" && newer) {
      latest = { day: g.day, amount: g.amount };
      quality.latestRate = {
        day: g.day,
        currency: g.currency,
        gelPerUnit: rate.gelPerUnit,
        source: rate.source,
        rateDay: rate.rateDay,
      };
    }
    days.push({
      day: g.day,
      currency: g.currency,
      amount: g.amount,
      gel: round(gel, 2),
      source: rate.source,
      rateDay: rate.rateDay,
      staleDays: rate.staleDays,
    });
  }

  return { gel: quality.missing.length > 0 ? null : round(gelSum, 2), native, days, quality };
}

/** How the spend days of one currency are covered, for Settings and the To-do check. */
export type FxCoverage = { spendDays: number; nbg: number; staleNbg: number; manual: number; missing: number };

export function fxCoverage(book: FxBook, currency: string, spendDays: readonly string[]): FxCoverage {
  const coverage: FxCoverage = { spendDays: 0, nbg: 0, staleNbg: 0, manual: 0, missing: 0 };
  for (const day of new Set(spendDays)) {
    coverage.spendDays += 1;
    const rate = rateFor(book, currency, day);
    if (rate.source === "nbg") {
      if ((rate.staleDays ?? 0) > MAX_NBG_STALE_DAYS) coverage.staleNbg += 1;
      else coverage.nbg += 1;
    } else if (rate.source === "manual") coverage.manual += 1;
    else if (rate.source == null) coverage.missing += 1;
    else coverage.nbg += 1; // identity: GEL needs no rate
  }
  return coverage;
}

// --- What the sync fetches, and what an NBG answer adds to the table ------------------------

export type FxFetchTask = { currency: string; day: string };

/**
 * The (currency, day) pairs still without a rate, newest first: every day in the window with
 * spend, plus today. A past day NBG already answered without a rate waits NO_RATE_RECHECK_DAYS
 * before it is asked again, so a holiday can't eat every run's request budget; today is always
 * asked again (its rate may simply not be published yet).
 */
export function planFxFetches(input: {
  currencies: readonly string[];
  /** Days with spend per currency; days outside [fromDay, today] are ignored. */
  spendDays: Readonly<Record<string, readonly string[]>>;
  rates: RateTable;
  noRate: FxStatusDoc["noRate"];
  fromDay: string;
  today: string;
  now: Date;
}): FxFetchTask[] {
  const tasks: FxFetchTask[] = [];
  const recheckBefore = input.now.getTime() - NO_RATE_RECHECK_DAYS * DAY_MS;
  const currencies = new Set(input.currencies.map(normalizeCurrency));
  for (const currency of currencies) {
    if (!currency || currency === "GEL") continue;
    const have = input.rates[currency] ?? {};
    const askedEmpty = input.noRate[currency] ?? {};
    const days = new Set([...(input.spendDays[currency] ?? []), input.today]);
    for (const day of days) {
      if (!isDayKey(day) || day < input.fromDay || day > input.today) continue;
      if (have[day] != null) continue;
      const askedAt = askedEmpty[day] ? Date.parse(askedEmpty[day]) : NaN;
      if (day !== input.today && Number.isFinite(askedAt) && askedAt > recheckBefore) continue;
      tasks.push({ currency, day });
    }
  }
  return tasks.sort((a, b) =>
    a.day > b.day ? -1 : a.day < b.day ? 1 : a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0,
  );
}

/** One rate as nbg.ts parses it: GEL per ONE unit, and the day it became valid. */
export type ParsedRate = { currency: string; gelPerUnit: number; validFrom: string };

/**
 * What one NBG answer adds to the table:
 *  - every returned rate under its own validFrom day (it was in force that day), never a day
 *    after today;
 *  - the requested day itself, holding the newest rate valid on or before it. For a past day
 *    that rate is final, which is what stops weekends and holidays being fetched again and
 *    again. For today it is stored only if it is today's own rate: before NBG publishes it,
 *    the answer may still be yesterday's, and storing that would freeze it in.
 * `covered` says whether the requested day now has its rate.
 */
export function ratesFromAnswer(
  task: FxFetchTask,
  answer: readonly ParsedRate[],
  today: string,
): { entries: { currency: string; day: string; gelPerUnit: number }[]; covered: boolean } {
  const usable = answer.filter(
    (r) => r.currency === task.currency && isDayKey(r.validFrom) && r.validFrom <= today && isPlausibleRate(r.gelPerUnit),
  );
  const entries = new Map<string, number>();
  for (const r of usable) entries.set(r.validFrom, r.gelPerUnit);

  let inForce: ParsedRate | null = null;
  for (const r of usable) {
    if (r.validFrom <= task.day && (!inForce || r.validFrom > inForce.validFrom)) inForce = r;
  }
  const covered = inForce != null && (task.day < today || inForce.validFrom === task.day);
  if (covered && inForce) entries.set(task.day, inForce.gelPerUnit);

  return {
    entries: [...entries].map(([day, gelPerUnit]) => ({ currency: task.currency, day, gelPerUnit })),
    covered,
  };
}
