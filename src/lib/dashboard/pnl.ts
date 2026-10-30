import { cache } from "react";
import type { MonthlyProfitPoint } from "@/components/charts/monthly-profit-chart";
import type { WaterfallRow } from "@/components/charts/waterfall";
import type { FxBook } from "@/lib/fx/core";
import type { DashShipment, WestoreFinanceView } from "@/lib/westore/feed";
import { loadFxBookSafe, loadHomeAds, summarizeAds, windowToDayRange, type AdDaily } from "./ads";
import { loadCatalog } from "./catalog";
import { loadUnitCosts, type UnitCost, type UnitCostRule } from "./costs";
import { cogsOf, expandOrder, type Catalog, type ExpandedUnit } from "./expand";
import { DASH, formatGel, formatPct, formatShortDate, formatSignedGel } from "./format";
import {
  COD_FEE_RATE,
  WESTORE_RATE_CARD_GEL,
  codFeeOf,
  currentShipments,
  deliveryCostOf,
  loadFulfilmentFeed,
  type FulfilmentFeed,
} from "./fulfilment";
import { HOME_LABELS, PNL_LINE_KEYS, type CostBasis, type PnlLineKey } from "./labels";
import { cashIn, loadHomeOrders, sumGel, type DashOrder, type TableVM } from "./orders";
import { monthBuckets, type DayRange, type PeriodKey, type Window } from "./period";
import { addMonthsToKey, monthStartFromKey, tbilisiMonthKey } from "./tbilisi";
import { waterfallGeometry, type WaterfallStep } from "./waterfall";

/**
 * Profit for a window: revenue − goods − delivery − COD fee − storage − ads = profit (estimate).
 *
 * Revenue is cash: delivered orders, dated by deliveredAt (the sync writes Westore's completion
 * time there). Goods cost expands kits into their items and prices each at its unit cost
 * (costs.ts: received batches → the owner's manual cost → latest batch); a unit with no cost is
 * counted, never priced at 0, and profit becomes "≤ X" (incomplete). Ads are TNLU's spend in
 * lari over the window's days; with no exchange rate for some day, profit is unknown (null).
 *
 * Every line carries a basis tag — actual, estimate, missing or not tracked — so the page can say
 * how sure each number is. Storage is "not tracked" outside the month the Westore snapshot covers;
 * that is a known gap, not a missing input, so it doesn't make profit incomplete by itself.
 */

export type PnlLine = { key: PnlLineKey; amountGel: number | null; basis: CostBasis; note: string | null };

export type Pnl = {
  windowGte: string;
  windowLt: string;
  lines: PnlLine[];
  revenueGel: number;
  deliveredOrders: number;
  /** Goods cost of the units whose cost is known. */
  goodsKnownGel: number;
  /** (revenue − goods) ÷ revenue; an upper bound when incomplete; null when no unit's cost is known. */
  grossMarginPct: number | null;
  /** null when the ads line can't be converted to lari (no rate) or TNLU's ads can't be told apart. */
  profitGel: number | null;
  /** Some unit's cost is unknown: the true profit is at most profitGel. */
  incomplete: boolean;
  unknownCostUnits: number;
  missingRate: boolean;
};

export type PnlInput = {
  window: Window;
  /** Delivered orders whose cash date falls in the window (orders.ts cashIn). */
  delivered: readonly DashOrder[];
  catalog: Catalog;
  costs: ReadonlyMap<string, Pick<UnitCost, "gel" | "rule">>;
  /** The current shipment per order id (fulfilment.ts currentShipments). */
  shipments: ReadonlyMap<string, DashShipment>;
  /** TNLU's ad spend over the window's days in lari; null = no rate for some day. */
  ads: { gel: number | null; scopeKnown: boolean };
  /** Westore's own commission when the window is exactly the snapshot's calendar month. */
  codFeeActualGel: number | null;
  /** The window's share of Westore's warehouse debt (westoreMoneyFor); null = not tracked. */
  storage: { gel: number; basis: "actual" | "estimate" } | null;
};

const round2 = (value: number) => Math.round(value * 100) / 100;

function costBasisOf(units: readonly ExpandedUnit[], costs: PnlInput["costs"]): "actual" | "estimate" {
  // A received batch is what the goods cost; the owner's figure or an unreceived batch is an estimate.
  const rules = new Set<UnitCostRule>();
  for (const unit of units) {
    const cost = costs.get(unit.productId);
    if (cost && cost.gel != null) rules.add(cost.rule);
  }
  return [...rules].every((rule) => rule === "received_avg") ? "actual" : "estimate";
}

export function computePnl(input: PnlInput): Pnl {
  const t = HOME_LABELS.pnl;
  const { delivered } = input;
  const revenue = sumGel(delivered);

  const units = delivered.flatMap((order) => expandOrder(order, input.catalog).units);
  const cogs = cogsOf(units, input.costs);
  const goodsBasis: CostBasis = cogs.unknownUnits > 0 ? "missing" : costBasisOf(units, input.costs);
  // Nothing known at all is unknown, not "0 ₾".
  const goodsAmount = cogs.unknownUnits > 0 && cogs.gel === 0 ? null : cogs.gel;

  let deliveryTetri = 0;
  let deliveryEstimated = false;
  let feeTetri = 0;
  let feeOrders = 0;
  for (const order of delivered) {
    const shipment = input.shipments.get(order.id);
    const courier = deliveryCostOf(order, shipment);
    deliveryTetri += Math.round(courier.gel * 100);
    if (courier.basis === "estimate") deliveryEstimated = true;
    const fee = codFeeOf(order, shipment);
    feeTetri += Math.round(fee * 100);
    if (fee > 0) feeOrders += 1;
  }
  const deliveryGel = deliveryTetri / 100;
  const feeActual = input.codFeeActualGel != null && Number.isFinite(input.codFeeActualGel);
  const codFeeGel = feeActual ? (input.codFeeActualGel as number) : feeTetri / 100;

  const storage = input.storage && Number.isFinite(input.storage.gel) ? input.storage : null;
  const adsGel = input.ads.scopeKnown ? input.ads.gel : null;
  const missingRate = input.ads.scopeKnown && input.ads.gel == null;

  const deliveryNote = t.deliveryEstimate(
    formatGel(WESTORE_RATE_CARD_GEL.tbilisi),
    formatGel(WESTORE_RATE_CARD_GEL.region),
    formatGel(WESTORE_RATE_CARD_GEL.village),
  );
  const adsLine: PnlLine = {
    key: "ads",
    amountGel: adsGel,
    basis: adsGel == null ? "missing" : "actual",
    note: !input.ads.scopeKnown ? HOME_LABELS.ads.noPageId : adsGel == null ? HOME_LABELS.kpi.profit.noRate : t.adsInGel,
  };
  const lines: PnlLine[] = [
    { key: "revenue", amountGel: revenue, basis: "actual", note: null },
    {
      key: "goods",
      amountGel: goodsAmount,
      basis: goodsBasis,
      note: cogs.unknownUnits > 0 ? t.unknownCost(cogs.unknownUnits) : null,
    },
    {
      key: "delivery",
      amountGel: deliveryGel,
      basis: deliveryEstimated ? "estimate" : "actual",
      note: deliveryEstimated ? deliveryNote : null,
    },
    {
      key: "cod_fee",
      amountGel: round2(codFeeGel),
      basis: feeActual || feeOrders === 0 ? "actual" : "estimate",
      note: feeActual || feeOrders === 0 ? null : t.codFeeEstimate(formatPct(COD_FEE_RATE)),
    },
    {
      key: "storage",
      amountGel: storage ? round2(storage.gel) : null,
      basis: storage ? storage.basis : "not_tracked",
      note: storage ? t.storageFromSnapshot : null,
    },
    adsLine,
  ];

  const profit =
    adsGel == null ? null : round2(revenue - cogs.gel - deliveryGel - codFeeGel - (storage?.gel ?? 0) - adsGel);
  const incomplete = cogs.unknownUnits > 0;
  lines.push({
    key: "profit",
    amountGel: profit,
    basis: profit == null || incomplete ? "missing" : "estimate",
    note: profit == null ? adsLine.note : incomplete ? t.unknownCost(cogs.unknownUnits) : null,
  });

  return {
    windowGte: input.window.gte.toISOString(),
    windowLt: input.window.lt.toISOString(),
    lines,
    revenueGel: revenue,
    deliveredOrders: delivered.length,
    goodsKnownGel: cogs.gel,
    // With no unit cost known at all the margin would read "≤ 100%": a number made from a 0 cost.
    grossMarginPct: revenue > 0 && goodsAmount != null ? (revenue - cogs.gel) / revenue : null,
    profitGel: profit,
    incomplete,
    unknownCostUnits: cogs.unknownUnits,
    missingRate,
  };
}

export function lineOf(pnl: Pnl, key: PnlLineKey): PnlLine {
  return pnl.lines.find((line) => line.key === key) ?? { key, amountGel: null, basis: "missing", note: null };
}

/** "≤ 340 ₾" for an upper bound, "—" for unknown. */
export function profitText(pnl: Pick<Pnl, "profitGel" | "incomplete">): string {
  if (pnl.profitGel == null) return DASH;
  return pnl.incomplete ? HOME_LABELS.pnl.atMost(formatGel(pnl.profitGel)) : formatGel(pnl.profitGel);
}

/** The waterfall's rows: geometry from waterfall.ts plus the words, amounts and basis tags. */
export function pnlWaterfall(pnl: Pnl): { rows: WaterfallRow[]; zeroPct: number } {
  const steps: WaterfallStep[] = PNL_LINE_KEYS.map((key) => ({
    key,
    kind: key === "revenue" ? "start" : key === "profit" ? "total" : "subtract",
    amountGel: lineOf(pnl, key).amountGel,
  }));
  const geometry = waterfallGeometry(steps);
  const rows = geometry.bars.map((bar): WaterfallRow => {
    const line = lineOf(pnl, bar.key as PnlLineKey);
    const amountText =
      bar.kind === "total"
        ? profitText(pnl)
        : bar.kind === "subtract"
          ? line.amountGel == null
            ? DASH
            : formatSignedGel(-line.amountGel)
          : formatGel(line.amountGel);
    return {
      key: bar.key,
      kind: bar.kind,
      leftPct: bar.leftPct,
      widthPct: bar.widthPct,
      negative: bar.negative,
      missing: bar.missing,
      label: HOME_LABELS.pnl.lines[line.key],
      amountText,
      basisText: HOME_LABELS.tags[line.basis],
      ...(line.note ? { note: line.note } : {}),
    };
  });
  return { rows, zeroPct: geometry.zeroPct };
}

// --- Inputs, windows and loaders ----------------------------------------------------------

export type PnlInputs = {
  orders: readonly DashOrder[];
  catalog: Catalog;
  costs: ReadonlyMap<string, UnitCost>;
  feed: FulfilmentFeed;
  ads: AdDaily;
  book: FxBook;
};

/**
 * The calendar month a window is exactly — from the month's own first day to its end, or to
 * `now` for the running month — else null. Only then is Westore's monthly commission the
 * window's own. A month clipped by the tracking start doesn't qualify: Westore's figure for it
 * includes orders from before tracking.
 */
export function calendarMonthOf(window: Window, now: Date): string | null {
  const key = tbilisiMonthKey(window.gte);
  if (window.gte.getTime() !== monthStartFromKey(key).getTime()) return null;
  const next = monthStartFromKey(addMonthsToKey(key, 1)).getTime();
  const lt = window.lt.getTime();
  return lt === next || (lt === now.getTime() && lt < next) ? key : null;
}

/**
 * Westore money that belongs to this window: the month's own commission (calendarMonthOf), and
 * the window's share of the warehouse debt. The header's debt has built up from the 1st of the
 * snapshot's month to the moment it was read, so only while that month is still the current one
 * does it say anything, and a window gets the part of that span it overlaps (a "today" window
 * isn't charged the whole month). Covering the whole span is the actual figure; a share is an
 * estimate. Windows outside it: not tracked.
 */
export function westoreMoneyFor(
  window: Window,
  finance: WestoreFinanceView | null,
  now: Date,
): { codFeeActualGel: number | null; storage: { gel: number; basis: "actual" | "estimate" } | null } {
  if (!finance?.capturedAt) return { codFeeActualGel: null, storage: null };
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const month = calendarMonthOf(window, now);
  const codFeeActualGel = month ? num(finance.months?.[month]?.commissionGel) : null;

  const captured = new Date(finance.capturedAt).getTime();
  const debt = num(finance.header?.warehouseDebtGel);
  const snapshotMonth = Number.isNaN(captured) ? null : tbilisiMonthKey(new Date(captured));
  if (debt == null || snapshotMonth !== tbilisiMonthKey(now)) return { codFeeActualGel, storage: null };
  const spanStart = monthStartFromKey(snapshotMonth).getTime();
  const overlap = Math.min(window.lt.getTime(), captured) - Math.max(window.gte.getTime(), spanStart);
  const span = captured - spanStart;
  if (overlap <= 0 || span <= 0) return { codFeeActualGel, storage: null };
  const whole = overlap >= span;
  return {
    codFeeActualGel,
    storage: { gel: whole ? debt : round2((debt * overlap) / span), basis: whole ? "actual" : "estimate" },
  };
}

/** P&L over a window and its ad days, from loaded inputs. Pure. */
export function pnlForWindow(window: Window, adDays: DayRange, inputs: PnlInputs, now: Date): Pnl {
  const scopeKnown = !inputs.ads.pageIdMissing;
  const ads = summarizeAds(inputs.ads.rows, adDays, inputs.book, scopeKnown);
  const money = westoreMoneyFor(window, inputs.feed.finance, now);
  return computePnl({
    window,
    delivered: cashIn(inputs.orders, window),
    catalog: inputs.catalog,
    costs: inputs.costs,
    shipments: currentShipments(inputs.feed.shipments),
    ads: { gel: ads.tnlu.gel, scopeKnown },
    codFeeActualGel: money.codFeeActualGel,
    storage: money.storage,
  });
}

/** Everything a P&L needs, loaded once per request. */
export const loadPnlInputs = cache(async (): Promise<PnlInputs> => {
  const [orders, catalog, costs, feed, ads, fx] = await Promise.all([
    loadHomeOrders(),
    loadCatalog(),
    loadUnitCosts(),
    loadFulfilmentFeed(),
    loadHomeAds(),
    loadFxBookSafe(),
  ]);
  return { orders, catalog: catalog.expand, costs, feed, ads, book: fx.book };
});

/**
 * The period's P&L (day family, clipped to the tracking start: profit touches orders, so its ads
 * line uses the same clipped days as its revenue). "prior" is the comparison window.
 */
export const loadPnl = cache(async (periodKey: PeriodKey, which: "current" | "prior"): Promise<Pnl> => {
  const { getPeriod } = await import("./request");
  const [period, inputs] = await Promise.all([getPeriod(periodKey), loadPnlInputs()]);
  const window = which === "current" ? period.day.current : period.day.prior;
  const adDays = which === "current" ? period.day.adDays.current : period.day.adDays.prior;
  return pnlForWindow(window, adDays, inputs, period.now);
});

export type MonthlyPnl = Pnl & { month: { key: string; label: string; longLabel: string; partial: boolean } };

/** The order and ad loads reach six months back (ordersHorizon, adHorizon); more would undercount. */
export const MAX_PNL_MONTHS = 6;

/** Up to `months` (at most six) Tbilisi months ending with the current one, from the tracking month on. */
export const loadMonthlyPnl = cache(async (months: number): Promise<MonthlyPnl[]> => {
  const { requestNow, loadTrackingStart } = await import("./request");
  const [inputs, trackingStart] = await Promise.all([loadPnlInputs(), loadTrackingStart()]);
  const now = requestNow();
  return monthlyPnl(inputs, now, Math.min(MAX_PNL_MONTHS, Math.max(1, Math.trunc(months) || 1)), trackingStart);
});

export function monthlyPnl(inputs: PnlInputs, now: Date, months: number, trackingStart: Date | null): MonthlyPnl[] {
  return monthBuckets(now, months, trackingStart).map((bucket) => {
    const window = { gte: bucket.gte, lt: bucket.lt };
    return {
      ...pnlForWindow(window, windowToDayRange(window), inputs, now),
      month: { key: bucket.key, label: bucket.label, longLabel: bucket.longLabel, partial: bucket.partial },
    };
  });
}

// --- The Profit section -------------------------------------------------------------------

export type ProfitViewVM = {
  pnl: Pnl;
  waterfall: { rows: WaterfallRow[]; zeroPct: number; summary: string };
  grossMargin: { pct: number | null; text: string };
  profit: { gel: number | null; text: string; incomplete: boolean; missingRate: boolean };
  monthly: { points: MonthlyProfitPoint[]; table: TableVM; summary: string };
  notes: string[];
};

export function buildProfitView(input: {
  pnl: Pnl;
  months: readonly MonthlyPnl[];
  trackingStartKey: string | null;
  clipped: boolean;
}): ProfitViewVM {
  const t = HOME_LABELS.pnl;
  const { pnl } = input;
  const waterfall = pnlWaterfall(pnl);
  const points: MonthlyProfitPoint[] = input.months.map((m) => ({
    key: m.month.key,
    label: m.month.label,
    title: m.month.partial ? `${m.month.longLabel} · ${t.soFar}` : m.month.longLabel,
    partial: m.month.partial,
    revenueGel: m.revenueGel,
    profitGel: m.profitGel,
    incomplete: m.incomplete,
  }));
  const notes: string[] = [];
  if (input.clipped && input.trackingStartKey) {
    notes.push(HOME_LABELS.notes.trackingSince(formatShortDate(input.trackingStartKey)));
  }
  const latest = input.months[input.months.length - 1];
  return {
    pnl,
    waterfall: { ...waterfall, summary: t.summary(formatGel(pnl.revenueGel), profitText(pnl)) },
    grossMargin: { pct: pnl.grossMarginPct, text: formatPct(pnl.grossMarginPct) },
    profit: { gel: pnl.profitGel, text: profitText(pnl), incomplete: pnl.incomplete, missingRate: pnl.missingRate },
    monthly: {
      points,
      table: {
        columns: [
          { key: "month", label: HOME_LABELS.sales.table.month },
          { key: "revenue", label: t.series.revenue, numeric: true },
          { key: "profit", label: t.series.profit, numeric: true },
        ],
        rows: input.months.map((m) => ({
          key: m.month.key,
          cells: [m.month.partial ? `${m.month.longLabel} (${t.soFar})` : m.month.longLabel, formatGel(m.revenueGel), profitText(m)],
        })),
      },
      summary: latest ? t.summary(formatGel(latest.revenueGel), profitText(latest)) : HOME_LABELS.common.empty,
    },
    notes,
  };
}

/** Profit section view model for a period: the waterfall plus six months. Serializable. */
export const loadProfitView = cache(async (periodKey: PeriodKey): Promise<ProfitViewVM> => {
  const { getPeriod } = await import("./request");
  const [period, pnl, months] = await Promise.all([
    getPeriod(periodKey),
    loadPnl(periodKey, "current"),
    loadMonthlyPnl(MAX_PNL_MONTHS),
  ]);
  return buildProfitView({ pnl, months, trackingStartKey: period.trackingStartKey, clipped: period.clipped });
});
