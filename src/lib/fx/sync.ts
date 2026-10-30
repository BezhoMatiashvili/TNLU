import { cache } from "react";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  FX_RATES_KEY,
  FX_SETTINGS_KEY,
  FX_STATUS_KEY,
  MAX_GEL_PER_UNIT,
  MAX_NBG_STALE_DAYS,
  MIN_GEL_PER_UNIT,
  addDays,
  buildFxBook,
  daysBetween,
  fxCoverage,
  isPlausibleRate,
  normalizeCurrency,
  parseFxRatesDoc,
  parseFxSettingsDoc,
  parseFxStatusDoc,
  planFxFetches,
  rateFor,
  ratesFromAnswer,
  tbilisiDayKey,
  type FxBook,
  type FxCoverage,
  type FxErrorKind,
  type FxFetchTask,
  type FxRunCounts,
  type FxStatusDoc,
  type RateLookup,
} from "./core";
import { NbgError, fetchNbgRates } from "./nbg";

/**
 * The only module that reads and writes the fx_* app_settings, plus the job that fills fx_rates
 * from NBG. Home reads rates through readFxBook() alone: the database only, never the network.
 * The fetch runs on its own timer (scheduler.ts) or from a one-off backfill.
 *
 * Each write is a read-modify-write of one JSON row, serialised with an advisory lock as
 * lib/bot/skills.ts does, so the 6-hourly sync, a backfill and the owner saving a manual rate
 * can't drop each other's changes. The NBG requests happen outside any transaction.
 */

/** Covers the 90-day period's prior window and six months of profit, with room to spare. */
const DEFAULT_BACKFILL_DAYS = 400;
const MAX_BACKFILL_DAYS = 1500;
/** ~30 s at one request a second; a backfill script passes more. */
const DEFAULT_MAX_REQUESTS = 30;
const MAX_REQUESTS_CAP = 2000;
/** NBG is a public service: one request a second. */
const REQUEST_SPACING_MS = 1000;
/** NBG down: stop after this many failures in a row; the next run tries again. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Settings shows how the spend days of this many recent days are converted. */
const COVERAGE_DAYS = 90;

async function readSetting(key: string): Promise<unknown> {
  const row = await prisma.appSetting.findUnique({ where: { key } });
  return row?.value ?? null;
}

/** change() returns the new value, or null to leave the row as it is. */
async function updateSetting(key: string, change: (current: unknown) => object | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    const row = await tx.appSetting.findUnique({ where: { key } });
    const next = change(row?.value ?? null);
    if (next === null) return;
    const value = next as Prisma.InputJsonObject;
    await tx.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  });
}

// --- Reads ----------------------------------------------------------------------------------

/** NBG rates + the owner's manual rates, for rateFor/convertDaily. Cached per request. */
export const readFxBook = cache(async (): Promise<FxBook> => {
  const [rates, settings] = await Promise.all([readSetting(FX_RATES_KEY), readSetting(FX_SETTINGS_KEY)]);
  return buildFxBook(parseFxRatesDoc(rates).rates, parseFxSettingsDoc(settings).manualGelPerUnit);
});

/** When the sync last ran and how it went (e.g. for a "rate is stale" To-do). Cached per request. */
export const readFxStatus = cache(async (): Promise<FxStatusDoc> => parseFxStatusDoc(await readSetting(FX_STATUS_KEY)));

/** The currencies ad accounts bill in, other than GEL. */
async function adAccountCurrencies(): Promise<string[]> {
  const rows = await prisma.adAccount.findMany({ select: { currency: true }, distinct: ["currency"] });
  const codes = rows.map((r) => normalizeCurrency(r.currency)).filter((c): c is string => c != null && c !== "GEL");
  return [...new Set(codes)].sort();
}

/** currency → the days in [fromDay, toDay] (ad account days) with any spend. */
async function spendDaysByCurrency(fromDay: string, toDay: string): Promise<Record<string, string[]>> {
  const rows = await prisma.$queryRaw<{ currency: string; day: string }[]>`
    SELECT DISTINCT upper(trim(aa.currency)) AS currency, to_char(d."date", 'YYYY-MM-DD') AS day
    FROM ad_insight_daily d
    JOIN ad_account aa ON aa."adAccountId" = d."adAccountId"
    WHERE d."date" >= ${fromDay}::date AND d."date" <= ${toDay}::date AND d.spend > 0`;
  const days: Record<string, string[]> = {};
  for (const row of rows) {
    const currency = normalizeCurrency(row.currency);
    if (currency && currency !== "GEL") (days[currency] ??= []).push(row.day);
  }
  return days;
}

export type FxCurrencyOverview = {
  currency: string;
  /** An ad account bills in this currency (otherwise it is listed only for its manual rate). */
  inAdAccounts: boolean;
  latestNbg: { day: string; gelPerUnit: number; ageDays: number } | null;
  /** What today's spend converts with. */
  today: RateLookup;
  manualGelPerUnit: number | null;
  /** The spend days of the last `coverageDays` days, by how each one converts. */
  coverage: FxCoverage;
};

export type FxOverview = {
  today: string;
  /** TNLU_FX_SYNC=1 on this server: NBG rates are fetched every 6 hours. */
  autoSync: boolean;
  coverageDays: number;
  maxStaleDays: number;
  limits: { minGelPerUnit: number; maxGelPerUnit: number };
  manualUpdatedAt: string | null;
  status: Omit<FxStatusDoc, "noRate">;
  currencies: FxCurrencyOverview[];
};

/** Everything the Settings card shows. Database only. */
export async function readFxOverview(now: Date = new Date()): Promise<FxOverview> {
  const today = tbilisiDayKey(now);
  const [ratesJson, settingsJson, statusJson, accountCurrencies, spendDays] = await Promise.all([
    readSetting(FX_RATES_KEY),
    readSetting(FX_SETTINGS_KEY),
    readSetting(FX_STATUS_KEY),
    adAccountCurrencies(),
    spendDaysByCurrency(addDays(today, -(COVERAGE_DAYS - 1)), today),
  ]);
  const settings = parseFxSettingsDoc(settingsJson);
  const book = buildFxBook(parseFxRatesDoc(ratesJson).rates, settings.manualGelPerUnit);
  const status = parseFxStatusDoc(statusJson);

  const codes = new Set([...accountCurrencies, ...Object.keys(settings.manualGelPerUnit)]);
  // Before the first ads sync there is no account to ask; TNLU's account bills in USD, and the
  // owner should still be able to set a fallback rate.
  if (codes.size === 0) codes.add("USD");

  const currencies = [...codes].sort().map((currency): FxCurrencyOverview => {
    const nbg = book.nbg[currency] ?? [];
    const latest = nbg.length > 0 ? nbg[nbg.length - 1] : null;
    return {
      currency,
      inAdAccounts: accountCurrencies.includes(currency),
      latestNbg: latest ? { ...latest, ageDays: daysBetween(latest.day, today) } : null,
      today: rateFor(book, currency, today),
      manualGelPerUnit: book.manual[currency] ?? null,
      coverage: fxCoverage(book, currency, spendDays[currency] ?? []),
    };
  });

  return {
    today,
    autoSync: process.env.TNLU_FX_SYNC === "1",
    coverageDays: COVERAGE_DAYS,
    maxStaleDays: MAX_NBG_STALE_DAYS,
    limits: { minGelPerUnit: MIN_GEL_PER_UNIT, maxGelPerUnit: MAX_GEL_PER_UNIT },
    manualUpdatedAt: settings.updatedAt,
    status: {
      lastAttemptAt: status.lastAttemptAt,
      lastSuccessAt: status.lastSuccessAt,
      lastError: status.lastError,
      lastErrorKind: status.lastErrorKind,
      lastRun: status.lastRun,
    },
    currencies,
  };
}

// --- The owner's manual rate ------------------------------------------------------------------

/** A rejected manual rate. The message is Georgian: Settings shows it as is. */
export class FxSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FxSettingsError";
  }
}

/** Sets (or, with null, removes) the fallback rate: GEL per one unit of `currency`, to 4 places. */
export async function saveManualFxRate(currency: string, gelPerUnit: number | null): Promise<void> {
  const code = normalizeCurrency(currency);
  if (!code || code === "GEL") {
    throw new FxSettingsError("ვალუტის კოდი უნდა იყოს სამი ლათინური ასო, მაგ. USD (ლარის გარდა).");
  }
  const rate = gelPerUnit == null ? null : Math.round(gelPerUnit * 10_000) / 10_000;
  if (rate != null && !isPlausibleRate(rate)) {
    throw new FxSettingsError(`კურსი უნდა იყოს ${MIN_GEL_PER_UNIT}-დან ${MAX_GEL_PER_UNIT}-მდე ლარი 1 ${code}-ზე.`);
  }
  await updateSetting(FX_SETTINGS_KEY, (current) => {
    const { manualGelPerUnit } = parseFxSettingsDoc(current);
    if (rate == null) delete manualGelPerUnit[code];
    else manualGelPerUnit[code] = rate;
    return { manualGelPerUnit, updatedAt: new Date().toISOString() };
  });
}

// --- The NBG sync -----------------------------------------------------------------------------

export type FxSyncResult = {
  /** false when another run in this process was still going. */
  ran: boolean;
  currencies: string[];
  requested: number;
  /** Rate entries added or changed in fx_rates. */
  stored: number;
  /** Past days NBG answered without a rate (asked again in a week). */
  noRate: number;
  failed: number;
  /** Days still without a rate after this run, left for the next ones. */
  remaining: number;
  error: string | null;
};

type RateEntry = { currency: string; day: string; gelPerUnit: number };

const g = globalThis as unknown as { __tnluFxSyncRunning?: boolean };

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function describe(err: unknown): { message: string; kind: FxErrorKind } {
  if (err instanceof NbgError) return { message: err.message, kind: err.kind };
  return { message: (err instanceof Error ? err.message : String(err)).slice(0, 300), kind: "unexpected" };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function mergeRates(entries: RateEntry[]): Promise<number> {
  let changed = 0;
  await updateSetting(FX_RATES_KEY, (current) => {
    const doc = parseFxRatesDoc(current);
    changed = 0;
    for (const { currency, day, gelPerUnit } of entries) {
      const days = (doc.rates[currency] ??= {});
      if (days[day] !== gelPerUnit) {
        days[day] = gelPerUnit;
        changed += 1;
      }
    }
    if (changed === 0) return null;
    // Days in order, so the row reads naturally when someone inspects app_setting.
    for (const [currency, days] of Object.entries(doc.rates)) {
      doc.rates[currency] = Object.fromEntries(Object.entries(days).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return doc;
  });
  return changed;
}

async function writeStatus(run: {
  fromDay: string;
  today: string;
  result: FxSyncResult;
  errorKind: FxErrorKind | null;
  covered: FxFetchTask[];
  noRate: FxFetchTask[];
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await updateSetting(FX_STATUS_KEY, (current) => {
    const previous = parseFxStatusDoc(current);
    const covered = new Set(run.covered.map((t) => `${t.currency}|${t.day}`));
    const noRate: FxStatusDoc["noRate"] = {};
    for (const [currency, days] of Object.entries(previous.noRate)) {
      for (const [day, at] of Object.entries(days)) {
        if (day >= run.fromDay && day <= run.today && !covered.has(`${currency}|${day}`)) (noRate[currency] ??= {})[day] = at;
      }
    }
    for (const t of run.noRate) (noRate[t.currency] ??= {})[t.day] = nowIso;

    const ok = run.result.failed === 0 && run.result.error == null;
    const lastRun: FxRunCounts = {
      requested: run.result.requested,
      stored: run.result.stored,
      noRate: run.result.noRate,
      failed: run.result.failed,
    };
    const next: FxStatusDoc = {
      lastAttemptAt: nowIso,
      lastSuccessAt: ok ? nowIso : previous.lastSuccessAt,
      lastError: ok ? null : run.result.error,
      lastErrorKind: ok ? null : run.errorKind,
      lastRun,
      noRate,
    };
    return next;
  });
}

/**
 * Fetches the NBG rate for every day in the last `backfillDays` days (Tbilisi) that had ad spend
 * and has no rate yet, plus today, for every currency the ad accounts bill in except GEL. Newest
 * first, at most `maxRequests` requests, one a second. NBG failures are counted and recorded in
 * fx_status, never thrown; a database failure is recorded and rethrown.
 */
export async function syncFxRates(opts: { backfillDays?: number; maxRequests?: number } = {}): Promise<FxSyncResult> {
  const result: FxSyncResult = {
    ran: false,
    currencies: [],
    requested: 0,
    stored: 0,
    noRate: 0,
    failed: 0,
    remaining: 0,
    error: null,
  };
  const backfillDays = clampInt(opts.backfillDays, DEFAULT_BACKFILL_DAYS, 1, MAX_BACKFILL_DAYS);
  const maxRequests = clampInt(opts.maxRequests, DEFAULT_MAX_REQUESTS, 1, MAX_REQUESTS_CAP);
  const today = tbilisiDayKey(new Date());
  const fromDay = addDays(today, -(backfillDays - 1));
  let errorKind: FxErrorKind | null = null;
  const covered: FxFetchTask[] = [];
  const noRate: FxFetchTask[] = [];

  if (g.__tnluFxSyncRunning) return result;
  // Taken right before the try, so the finally below always releases it.
  g.__tnluFxSyncRunning = true;
  result.ran = true;
  try {
    result.currencies = await adAccountCurrencies();
    if (result.currencies.length > 0) {
      const [ratesJson, statusJson, spendDays] = await Promise.all([
        readSetting(FX_RATES_KEY),
        readSetting(FX_STATUS_KEY),
        spendDaysByCurrency(fromDay, today),
      ]);
      const planned = planFxFetches({
        currencies: result.currencies,
        spendDays,
        rates: parseFxRatesDoc(ratesJson).rates,
        noRate: parseFxStatusDoc(statusJson).noRate,
        fromDay,
        today,
        now: new Date(),
      });

      const entries: RateEntry[] = [];
      let failuresInARow = 0;
      let lastRequestAt = 0;
      for (const task of planned.slice(0, maxRequests)) {
        const wait = lastRequestAt + REQUEST_SPACING_MS - Date.now();
        if (wait > 0) await sleep(wait);
        lastRequestAt = Date.now();
        result.requested += 1;
        try {
          const answer = ratesFromAnswer(task, await fetchNbgRates(task.day, task.currency), today);
          entries.push(...answer.entries);
          if (answer.covered) covered.push(task);
          else if (task.day < today) noRate.push(task);
          failuresInARow = 0;
        } catch (err) {
          result.failed += 1;
          ({ message: result.error, kind: errorKind } = describe(err));
          failuresInARow += 1;
          if (failuresInARow >= MAX_CONSECUTIVE_FAILURES) break;
        }
      }

      result.noRate = noRate.length;
      result.remaining = planned.length - covered.length - noRate.length;
      if (entries.length > 0) result.stored = await mergeRates(entries);
    }
  } catch (err) {
    ({ message: result.error, kind: errorKind } = describe(err));
    throw err;
  } finally {
    try {
      await writeStatus({ fromDay, today, result, errorKind, covered, noRate });
    } catch (err) {
      console.error("[fx] couldn't record the sync status:", err instanceof Error ? err.message : err);
    }
    g.__tnluFxSyncRunning = false;
  }
  return result;
}
