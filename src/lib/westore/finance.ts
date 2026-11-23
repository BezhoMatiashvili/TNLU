import type { DashboardHeader, Parsed, StockLine, WestoreStats } from "@/lib/westore/cabinet/parse";
import type { WestoreFinanceSnapshotData } from "@/lib/westore/feed";
import { readFailure } from "@/lib/westore/readback";

/**
 * Westore's money and shelf numbers for Home (lib/westore/feed.ts reads them back): the cabinet
 * dashboard's header, stats.php per Tbilisi month and storage.php, captured at most hourly by the
 * status sync, which already holds a cabinet session and has just read the header. Parsed numbers
 * only — never pages, invoices or bank details.
 *
 * A snapshot is written only when the parts it presents as current were all read in this capture
 * (this month's stats and the stock), so its capturedAt never vouches for something older. Months
 * read before are carried over by key: October's commission is still there in mid-November.
 */

export const FINANCE_SNAPSHOT_KIND = "finance";
/** Finance moves slowly, and every read is a request on the owner's own cabinet account. */
export const FINANCE_EVERY_MS = 60 * 60_000;
/** Older finance snapshots are deleted when a new one is written. */
export const FINANCE_KEEP_MS = 120 * 86_400_000;
const MONTHS_KEPT = 24;
/** Late deliveries still land in last month on the first days of a month, so it is re-read until then. */
const PREVIOUS_MONTH_UNTIL_DAY = 5;
// Georgia keeps UTC+4 all year (no DST since 2005).
const TBILISI_OFFSET_MS = 4 * 3_600_000;

/** The two cabinet reads a capture makes (cabinet/actions.ts, bound to a session). */
export type FinanceOps = {
  readStats(period?: { from?: string; to?: string }): Promise<WestoreStats>;
  readStorage(): Promise<Parsed<StockLine>>;
};

export type MonthFigures = WestoreFinanceSnapshotData["months"][string];
export type StatsPeriod = { month: string; from: string; to: string };

/** "YYYY-MM-DD" of `at` in Tbilisi. */
export function tbilisiDay(at: Date): string {
  return new Date(at.getTime() + TBILISI_OFFSET_MS).toISOString().slice(0, 10);
}

/** This Tbilisi month so far, and on days 1–5 the whole previous month too. */
export function financePeriods(now: Date): { current: StatsPeriod; previous: StatsPeriod | null } {
  const today = tbilisiDay(now);
  const [year, month, day] = today.split("-").map(Number);
  const current = { month: today.slice(0, 7), from: `${today.slice(0, 7)}-01`, to: today };
  if (day > PREVIOUS_MONTH_UNTIL_DAY) return { current, previous: null };
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const key = `${prevYear}-${String(prevMonth).padStart(2, "0")}`;
  // Day 0 of the next month is the last day of this one.
  const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  return { current, previous: { month: key, from: `${key}-01`, to: `${key}-${String(lastDay).padStart(2, "0")}` } };
}

export function monthFigures(stats: WestoreStats): MonthFigures {
  return {
    codGel: stats.codGel,
    commissionPct: stats.commissionPct,
    commissionGel: stats.commissionGel,
    payoutGel: stats.payoutGel,
    deliveryCostGel: stats.deliveryCostGel,
    completedOrders: stats.completedOrders,
    totalOrders: stats.totalOrders,
  };
}

/**
 * The full sync is hourly too, and its finance step lands a few seconds later or earlier into each
 * run: without the slack, a run 59:50 after the last capture would skip it and finance would be
 * read every other hour.
 */
const FINANCE_SLACK_MS = 5 * 60_000;

export function isFinanceDue(lastCapturedAt: Date | null, now: Date): boolean {
  return !lastCapturedAt || now.getTime() - lastCapturedAt.getTime() >= FINANCE_EVERY_MS - FINANCE_SLACK_MS;
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_FIELDS = ["codGel", "commissionPct", "commissionGel", "payoutGel", "deliveryCostGel", "completedOrders", "totalOrders"] as const;

const numberOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * A stored snapshot's data, read defensively (it is JSON from the database): only well-formed
 * months and stock lines survive, so a bad row can't poison the next capture's carry-over.
 */
export function readFinanceSnapshotData(value: unknown): WestoreFinanceSnapshotData | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const months: WestoreFinanceSnapshotData["months"] = {};
  if (v.months && typeof v.months === "object" && !Array.isArray(v.months)) {
    for (const [key, raw] of Object.entries(v.months as Record<string, unknown>)) {
      if (!MONTH_KEY.test(key) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const m = raw as Record<string, unknown>;
      months[key] = Object.fromEntries(MONTH_FIELDS.map((f) => [f, numberOrNull(m[f])])) as MonthFigures;
    }
  }
  const header = v.header && typeof v.header === "object" && !Array.isArray(v.header) ? (v.header as Record<string, unknown>) : null;
  const stock = Array.isArray(v.stock)
    ? v.stock.flatMap((s) => {
        if (!s || typeof s !== "object") return [];
        const line = s as Record<string, unknown>;
        return typeof line.number === "string" && typeof line.name === "string" && typeof line.qty === "number"
          ? [{ number: line.number, name: line.name, qty: line.qty }]
          : [];
      })
    : [];
  return {
    header: header
      ? {
          warehouseDebtGel: numberOrNull(header.warehouseDebtGel),
          transportDebtGel: numberOrNull(header.transportDebtGel),
          monthCodGel: numberOrNull(header.monthCodGel),
          monthNetGel: numberOrNull(header.monthNetGel),
        }
      : null,
    months,
    stock,
  };
}

/** Exactly feed.ts's WestoreFinanceSnapshotData: fresh months over carried ones, the latest 24 kept. */
export function buildFinanceSnapshot(
  header: DashboardHeader | null,
  freshMonths: Record<string, MonthFigures>,
  stock: { number: string; name: string; qty: number }[],
  previous: WestoreFinanceSnapshotData | null,
): WestoreFinanceSnapshotData {
  const merged = { ...(previous?.months ?? {}), ...freshMonths };
  const keys = Object.keys(merged).sort().reverse().slice(0, MONTHS_KEPT).sort();
  return {
    header: header
      ? {
          warehouseDebtGel: header.warehouseDebtGel,
          transportDebtGel: header.transportDebtGel,
          monthCodGel: header.monthCodGel,
          monthNetGel: header.monthNetGel,
        }
      : null,
    months: Object.fromEntries(keys.map((k) => [k, merged[k]])),
    stock: stock.map(({ number, name, qty }) => ({ number, name, qty })),
  };
}

/**
 * This month's stats. The page's default period is this month so far (2026-10-30 fixture); if it
 * shows anything else, the month is asked for explicitly, and readStats refuses a page that
 * reports another period than the one asked.
 */
async function readCurrentMonth(ops: FinanceOps, period: StatsPeriod): Promise<WestoreStats> {
  const shown = await ops.readStats();
  if (shown.from === period.from && shown.to.slice(0, 7) === period.month) return shown;
  return ops.readStats({ from: period.from, to: period.to });
}

export type FinanceCapture =
  | { kind: "captured"; data: WestoreFinanceSnapshotData; warnings: string[] }
  | { kind: "failed"; reason: string; warnings: string[] };

/**
 * Reads what a snapshot needs. `header` comes from the orders list the sync just read (the same
 * page carries it), `previous` is the last snapshot's data for the months carried over. Never
 * throws: a failure is a reason code for the sync's warnings, and nothing is written.
 */
export async function readWestoreFinance(
  ops: FinanceOps,
  header: DashboardHeader | null,
  previous: WestoreFinanceSnapshotData | null,
  now: Date,
): Promise<FinanceCapture> {
  const warnings: string[] = [];
  const periods = financePeriods(now);

  const fresh: Record<string, MonthFigures> = {};
  try {
    fresh[periods.current.month] = monthFigures(await readCurrentMonth(ops, periods.current));
  } catch (err) {
    return { kind: "failed", reason: `finance_stats_${readFailure(err)}`, warnings };
  }
  if (periods.previous) {
    try {
      fresh[periods.previous.month] = monthFigures(await ops.readStats({ from: periods.previous.from, to: periods.previous.to }));
    } catch (err) {
      // Last month's figures from an earlier capture are carried over instead.
      warnings.push(`finance_previous_month_${readFailure(err)}`);
    }
  }

  let stock: { number: string; name: string; qty: number }[];
  try {
    const storage = await ops.readStorage();
    stock = storage.kind === "rows" ? storage.rows.map(({ number, name, qty }) => ({ number, name, qty })) : [];
  } catch (err) {
    return { kind: "failed", reason: `finance_storage_${readFailure(err)}`, warnings };
  }

  return { kind: "captured", data: buildFinanceSnapshot(header, fresh, stock, previous), warnings };
}
