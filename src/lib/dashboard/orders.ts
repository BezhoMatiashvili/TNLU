import { cache } from "react";
import type { SalesTrendPoint } from "@/components/charts/sales-trend-chart";
import { RESTOCK_SETTINGS_KEY, parseRestockSettings } from "@/lib/purchasing/restockPlan";
import { TBILISI_CITY_ID, suggestWestoreCity, type WestoreCityLike } from "@/lib/westore/core/cities";
import { toneDelta, type TileDelta } from "./delta";
import {
  EXCLUDE_ORDER_IDS_SETTING_KEY,
  excludedOrderRefsFromSetting,
  makeIsTest,
  makeIsTestConversation,
  type ExcludedOrderRef,
  type IsTest,
  type IsTestConversation,
} from "./filters";
import { formatCount, formatGel, formatShortDate } from "./format";
import { HOME_LABELS, labelOf } from "./labels";
import { cashDateOf, classifyOrder, isBooked, type ExclusionReason, type OrderOutcome } from "./outcome";
import type { ChartBuckets, PeriodKey, ResolvedPeriod, Window } from "./period";
import { DAY_MS, tbilisiMonthStart } from "./tbilisi";

/**
 * Orders as Home reads them: one narrow, bounded load per request (orders are tiny — tens a
 * week), every row classified ONCE by outcome.ts, then sliced in TypeScript by whichever window
 * a figure needs. One classifier means Home, the verify script and any future MCP read can't
 * disagree about what an order is.
 *
 * DB work happens inside the cache()d loaders through dynamic imports (the costs.ts pattern), so
 * everything else here is pure and unit-tested without Prisma.
 */

export type MissingDetail = "name" | "phone" | "address";
/** Where an order's address points, for the delivery-cost estimate. The address itself never leaves this module. */
export type DeliveryZone = "tbilisi" | "region" | "unknown";

export type DashOrderLine = { productId: string; quantity: number; unitPriceGel: number; bundleContents: unknown };

export type DashOrder = {
  id: string;
  orderNumber: number;
  status: string;
  source: string;
  channel: string;
  conversationId: string | null;
  outcome: OrderOutcome;
  reason: ExclusionReason;
  dismissedLost: boolean;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  totalGel: number;
  missing: MissingDetail[];
  zone: DeliveryZone;
  lines: DashOrderLine[];
};

/** The row the loader selects. Decimals arrive as Prisma Decimals; Number() reads them. */
export type OrderRow = {
  id: string;
  orderNumber: number;
  conversationId: string | null;
  channel: string;
  source: string;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  totalGel: unknown;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  items: { productId: string; quantity: number; unitPriceGel: unknown; bundleContents: unknown }[];
};

/** Walk-in sales are handed over in person: no courier, no delivery fee, no COD commission. */
export const WALK_IN_CHANNEL = "walk-in";

const round2 = (value: number) => Math.round(value * 100) / 100;
const blank = (value: string | null | undefined) => !value || !value.trim();

/**
 * Tbilisi or not, from the free-text address, using the Westore city matcher with a one-city list:
 * "თბილისი"/"Tbilisi", its declined forms and the district names (ვაკე, ლისი, …) all land on city
 * 25, while "თბილისის ქ. 5, ბათუმი" (a street) does not. Anything else is "region" — the rate card
 * can't tell a village from a town, so the estimate stays at the regional rate.
 */
const TBILISI_ONLY: WestoreCityLike[] = [{ id: TBILISI_CITY_ID, name: "თბილისი", nameEn: "Tbilisi" }];

export function deliveryZoneOf(address: string | null | undefined): DeliveryZone {
  if (blank(address)) return "unknown";
  return suggestWestoreCity(address, TBILISI_ONLY).cityId === TBILISI_CITY_ID ? "tbilisi" : "region";
}

export function missingDetailsOf(row: Pick<OrderRow, "customerName" | "customerPhone" | "deliveryAddress">): MissingDetail[] {
  const missing: MissingDetail[] = [];
  if (blank(row.customerName)) missing.push("name");
  if (blank(row.customerPhone)) missing.push("phone");
  if (blank(row.deliveryAddress)) missing.push("address");
  return missing;
}

/** A selected row, classified. Pure: the test predicate comes in from the loader. */
export function toDashOrder(row: OrderRow, isTest: IsTest): DashOrder {
  const cls = classifyOrder(
    { id: row.id, orderNumber: row.orderNumber, conversationId: row.conversationId, status: row.status, source: row.source },
    isTest,
  );
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    source: row.source,
    channel: row.channel,
    conversationId: row.conversationId,
    outcome: cls.outcome,
    reason: cls.reason,
    dismissedLost: cls.dismissedLost,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deliveredAt: row.deliveredAt,
    cancelledAt: row.cancelledAt,
    totalGel: round2(Number(row.totalGel) || 0),
    missing: missingDetailsOf(row),
    zone: deliveryZoneOf(row.deliveryAddress),
    lines: row.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      unitPriceGel: Number(item.unitPriceGel) || 0,
      bundleContents: item.bundleContents,
    })),
  };
}

/**
 * How far back the request's order load reaches: six Tbilisi months (the monthly P&L) or 181 days
 * (the 90-day period's prior window), whichever is earlier. Pending and lost orders load whatever
 * their age — they are To-do items until someone closes them.
 */
export function ordersHorizon(now: Date): Date {
  return new Date(Math.min(tbilisiMonthStart(now, 5).getTime(), now.getTime() - 181 * DAY_MS));
}

// --- Test exclusions -----------------------------------------------------------------------

export type Exclusions = { conversationIds: string[]; orderRefs: ExcludedOrderRef[] };

/**
 * The owner's test chats (restock_settings.excludeConversationIds) and test orders
 * (exclude_order_ids, e.g. #148), read in one query. Cached per request. A missing
 * exclude_order_ids row falls back to #148 (filters.ts), so an unseeded deploy can't count it.
 */
export const loadExclusions = cache(async (): Promise<Exclusions> => {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.appSetting.findMany({
    where: { key: { in: [RESTOCK_SETTINGS_KEY, EXCLUDE_ORDER_IDS_SETTING_KEY] } },
  });
  const rowOf = (key: string) => rows.find((r) => r.key === key);
  return {
    conversationIds: parseRestockSettings(rowOf(RESTOCK_SETTINGS_KEY)?.value).excludeConversationIds,
    orderRefs: excludedOrderRefsFromSetting(rowOf(EXCLUDE_ORDER_IDS_SETTING_KEY)),
  };
});

export function isTestFrom(exclusions: Exclusions): IsTest {
  return makeIsTest(exclusions.conversationIds, exclusions.orderRefs);
}

export function isTestConversationFrom(exclusions: Exclusions): IsTestConversation {
  return makeIsTestConversation(exclusions.conversationIds);
}

// --- Loading -------------------------------------------------------------------------------

/**
 * Orders created or delivered since `sinceIso`, plus every pending and lost order, classified.
 * Prisma select only — no customer text leaves this function except as flags (missing, zone).
 */
export const loadDashOrders = cache(async (sinceIso: string): Promise<DashOrder[]> => {
  const since = new Date(sinceIso);
  if (Number.isNaN(since.getTime())) throw new Error(`loadDashOrders: not an ISO time ${JSON.stringify(sinceIso)}`);
  const { prisma } = await import("@/lib/db");
  const [rows, exclusions] = await Promise.all([
    prisma.order.findMany({
      where: {
        OR: [{ createdAt: { gte: since } }, { deliveredAt: { gte: since } }, { status: { in: ["pending", "lost"] } }],
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        orderNumber: true,
        conversationId: true,
        channel: true,
        source: true,
        status: true,
        customerName: true,
        customerPhone: true,
        deliveryAddress: true,
        totalGel: true,
        createdAt: true,
        updatedAt: true,
        deliveredAt: true,
        cancelledAt: true,
        items: { select: { productId: true, quantity: true, unitPriceGel: true, bundleContents: true } },
      },
    }),
    loadExclusions(),
  ]);
  const isTest = isTestFrom(exclusions);
  return rows.map((row) => toDashOrder(row, isTest));
});

/** This request's orders: everything back to ordersHorizon(now). */
export const loadHomeOrders = cache(async (): Promise<DashOrder[]> => {
  const { requestNow } = await import("./request");
  return loadDashOrders(ordersHorizon(requestNow()).toISOString());
});

// --- Slicing (pure) ------------------------------------------------------------------------

export function inWindow(at: Date | null | undefined, window: Window): boolean {
  if (!at) return false;
  const t = at.getTime();
  return t >= window.gte.getTime() && t < window.lt.getTime();
}

/** Booked (pending or delivered) orders created in the window: the "orders" figure. */
export function bookedIn(orders: readonly DashOrder[], window: Window): DashOrder[] {
  return orders.filter((o) => isBooked(o.outcome) && inWindow(o.createdAt, window));
}

/** Delivered orders whose cash date (deliveredAt, else updatedAt) falls in the window: revenue. */
export function cashIn(orders: readonly DashOrder[], window: Window): DashOrder[] {
  return orders.filter((o) => o.outcome === "delivered" && inWindow(cashDateOf(o).at, window));
}

/** Lost sales (open or dismissed) created in the window: demand that walked away. */
export function lostIn(orders: readonly DashOrder[], window: Window): DashOrder[] {
  return orders.filter((o) => o.outcome === "lost" && inWindow(o.createdAt, window));
}

export function sumGel(orders: readonly { totalGel: number }[]): number {
  // Whole tetri while summing, so 3 × 83.33 doesn't drift.
  return orders.reduce((tetri, o) => tetri + Math.round(o.totalGel * 100), 0) / 100;
}

export function ordersByConversation(orders: readonly DashOrder[]): Map<string, DashOrder[]> {
  const map = new Map<string, DashOrder[]>();
  for (const order of orders) {
    if (!order.conversationId || order.outcome === "excluded" || order.outcome === "recovered") continue;
    const list = map.get(order.conversationId) ?? [];
    list.push(order);
    map.set(order.conversationId, list);
  }
  return map;
}

// --- Sales section (pure builders + loader) -------------------------------------------------

type TrendOutcome = "delivered" | "pending" | "cancelled" | "lost";
const TREND_OUTCOMES: readonly TrendOutcome[] = ["delivered", "pending", "cancelled", "lost"];
const isTrendOutcome = (outcome: OrderOutcome): outcome is TrendOutcome =>
  (TREND_OUTCOMES as readonly string[]).includes(outcome);

/**
 * Orders per chart bucket (Tbilisi day, or ISO week for 90 days) by outcome, counted on createdAt.
 * Excluded and recovered rows are left out: a recovered row is a superseded duplicate of a booked one.
 * Rows outside the chart's span are dropped before bucketing.
 */
export function salesTrendPoints(orders: readonly DashOrder[], chart: ChartBuckets): SalesTrendPoint[] {
  const points: SalesTrendPoint[] = chart.buckets.map((b) => ({
    key: b.key,
    label: b.label,
    title: chart.unit === "week" ? HOME_LABELS.sales.weekOf(b.label) : formatShortDate(b.key, { withYear: true }),
    partial: b.partial,
    inPeriod: b.inPeriod,
    tracked: !b.beforeTracking,
    delivered: 0,
    pending: 0,
    cancelled: 0,
    lost: 0,
    deliveredGel: 0,
    pendingGel: 0,
    cancelledGel: 0,
    lostGel: 0,
  }));
  const lo = chart.gte.getTime();
  const hi = chart.lt.getTime();
  for (const order of orders) {
    if (!isTrendOutcome(order.outcome)) continue;
    const t = order.createdAt.getTime();
    if (t < lo || t >= hi) continue;
    const i = chart.buckets.findIndex((b) => t >= b.gte.getTime() && t < b.lt.getTime());
    if (i < 0) continue;
    const point = points[i];
    point[order.outcome] += 1;
    point[`${order.outcome}Gel`] = round2(point[`${order.outcome}Gel`] + order.totalGel);
  }
  return points;
}

export type MixRow = { key: string; label: string; value: number; valueText: string };

function mixBy(orders: readonly DashOrder[], keyOf: (o: DashOrder) => string, labels: Record<string, string>): MixRow[] {
  const groups = new Map<string, DashOrder[]>();
  for (const order of orders) {
    const key = keyOf(order);
    groups.set(key, [...(groups.get(key) ?? []), order]);
  }
  return [...groups]
    .map(([key, list]) => ({
      key,
      label: labelOf(labels, key, HOME_LABELS.common.other),
      value: list.length,
      valueText: `${formatCount(list.length)} · ${formatGel(sumGel(list))}`,
    }))
    .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
}

/** Where booked orders came from: by Order.source and by Order.channel. */
export function salesMix(booked: readonly DashOrder[]): { bySource: MixRow[]; byChannel: MixRow[]; total: number } {
  return {
    bySource: mixBy(booked, (o) => o.source, HOME_LABELS.sales.source),
    byChannel: mixBy(booked, (o) => o.channel, HOME_LABELS.sales.channel),
    total: booked.length,
  };
}

/** A small table a chart's "Numbers" disclosure renders; cells are display strings (serializable). */
export type TableVM = { columns: { key: string; label: string; numeric?: boolean }[]; rows: { key: string; cells: string[] }[] };

export function salesTable(points: readonly SalesTrendPoint[], unit: "day" | "week"): TableVM {
  const t = HOME_LABELS.sales;
  return {
    columns: [
      { key: "date", label: unit === "week" ? t.table.week : t.table.date },
      ...TREND_OUTCOMES.map((key) => ({ key, label: t.series[key], numeric: true })),
      { key: "total", label: t.table.total, numeric: true },
    ],
    rows: points
      .filter((p) => p.inPeriod && p.tracked !== false)
      .map((p) => ({
        key: p.key,
        cells: [
          p.title ?? p.label,
          ...TREND_OUTCOMES.map((key) => formatCount(p[key])),
          formatGel(round2(p.deliveredGel + p.pendingGel)),
        ],
      })),
  };
}

/**
 * Footnotes every order section shares: the tracking start (when the period reaches before it)
 * and how many rows the exclusion rules removed from the period.
 */
export function orderNotes(orders: readonly DashOrder[], period: ResolvedPeriod): string[] {
  const n = HOME_LABELS.notes;
  const notes: string[] = [];
  if (period.clipped && period.trackingStartKey) notes.push(n.trackingSince(formatShortDate(period.trackingStartKey)));
  const window = period.unclipped.event.current;
  const counts = { backfill: 0, test: 0, unknown_status: 0 };
  for (const o of orders) {
    if (!o.reason) continue;
    if (inWindow(o.createdAt, window) || inWindow(o.deliveredAt, window)) counts[o.reason] += 1;
  }
  if (counts.backfill > 0) notes.push(n.backfillExcluded(counts.backfill));
  if (counts.test > 0) notes.push(n.testExcluded(counts.test));
  if (counts.unknown_status > 0) notes.push(n.unknownStatus(counts.unknown_status));
  const undated = cashIn(orders, period.event.current).filter((o) => cashDateOf(o).fromUpdatedAt).length;
  if (undated > 0) notes.push(n.deliveredWithoutDate(undated));
  return notes;
}

export type SalesTotals = {
  booked: number;
  bookedGel: number;
  delivered: number;
  pending: number;
  cancelled: number;
  lost: number;
  lostGel: number;
};

export type SalesViewVM = {
  unit: "day" | "week";
  title: string;
  points: SalesTrendPoint[];
  /** One sentence for screen readers and the figure caption. */
  summary: string;
  table: TableVM;
  totals: SalesTotals;
  aov: { gel: number | null; text: string; delta: TileDelta | null };
  mix: { bySource: MixRow[]; byChannel: MixRow[]; total: number };
  empty: boolean;
  notes: string[];
};

/** The Sales section from already-loaded orders and a resolved period. Pure. */
export function buildSalesView(orders: readonly DashOrder[], period: ResolvedPeriod): SalesViewVM {
  const t = HOME_LABELS.sales;
  // Orders exist only from the tracking start, so every order figure uses the clipped window.
  const w = period.event.current;
  const inPeriod = orders.filter((o) => inWindow(o.createdAt, w));
  const booked = bookedIn(orders, w);
  const lost = lostIn(orders, w);
  const totals: SalesTotals = {
    booked: booked.length,
    bookedGel: sumGel(booked),
    delivered: inPeriod.filter((o) => o.outcome === "delivered").length,
    pending: inPeriod.filter((o) => o.outcome === "pending").length,
    cancelled: inPeriod.filter((o) => o.outcome === "cancelled").length,
    lost: lost.length,
    lostGel: sumGel(lost),
  };
  const aovOf = (list: DashOrder[]) => (list.length > 0 ? round2(sumGel(list) / list.length) : null);
  const aov = aovOf(booked);
  const priorAov = aovOf(bookedIn(orders, period.event.prior));
  const points = salesTrendPoints(orders, period.chart);
  return {
    unit: period.chart.unit,
    title: period.chart.unit === "week" ? t.chartTitleWeekly : t.chartTitleDaily,
    points,
    summary: t.summary(HOME_LABELS.periodCaption[period.key], totals.booked, formatGel(totals.bookedGel)),
    table: salesTable(points, period.chart.unit),
    totals,
    aov: {
      gel: aov,
      text: formatGel(aov),
      delta: toneDelta(aov, priorAov, "up-good", HOME_LABELS.vs[period.key], period.priorClipped),
    },
    mix: salesMix(booked),
    empty: inPeriod.filter((o) => isTrendOutcome(o.outcome)).length === 0,
    notes: orderNotes(orders, period),
  };
}

/** Sales section view model for a period. Serializable. */
export const loadSalesView = cache(async (periodKey: PeriodKey): Promise<SalesViewVM> => {
  const { getPeriod } = await import("./request");
  const [period, orders] = await Promise.all([getPeriod(periodKey), loadHomeOrders()]);
  return buildSalesView(orders, period);
});
