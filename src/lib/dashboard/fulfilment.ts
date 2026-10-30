import { cache } from "react";
import type { StageRow } from "@/components/charts/stage-list";
import { TBILISI_CITY_ID } from "@/lib/westore/core/cities";
import type { ProductLink } from "@/lib/westore/core/payload";
import type { DashShipment, WestoreFinanceView } from "@/lib/westore/feed";
import { DASH, formatAgeShort, formatAgo, formatCount, formatDateTime, formatDays, formatGel, formatPct } from "./format";
import { HOME_LABELS, stageLabel, type DashStage } from "./labels";
import { WALK_IN_CHANNEL, cashIn, inWindow, loadHomeOrders, ordersHorizon, sumGel, type DashOrder } from "./orders";
import type { PeriodKey, ResolvedPeriod, Window } from "./period";
import { DAY_MS, tbilisiMonthKey } from "./tbilisi";

/**
 * Where each order is on its way to the customer, and what Westore costs — read only through
 * lib/westore/feed.ts (database rows the Westore sync writes; never live HTTP from a page render).
 * The status → stage map is Westore's own (lib/westore/core/statusMap.ts, via the feed's `stage`);
 * no Westore status id appears in this file.
 *
 * The shipment table arrives with Part A's migration. Until it exists in a database, every read
 * here fails softly: `available: false`, and Home says statuses arrive with the Westore sync
 * rather than showing every pending order as "not sent" (critique S18).
 *
 * Delivery cost (critique M8): EVERY delivered order that isn't a walk-in sale pays a courier —
 * all deliveries have gone through Westore since 27 Sep, including orders typed into the cabinet
 * by hand — so it is charged even without a shipment row: the shipment's tariff when Westore
 * priced it, otherwise the rate card by Westore city (25 = Tbilisi), otherwise by what the address
 * says. A village costs more (13 ₾) but the address can't tell, so unknown places use the regional
 * rate and the line is tagged an estimate.
 */

/** Westore's standard rates up to 2.5 kg (Westore-Rates All.pdf), GEL per parcel. */
export const WESTORE_RATE_CARD_GEL = { tbilisi: 5.5, region: 8.5, village: 13 } as const;
/** Westore's commission on cash collected at the door. */
export const COD_FEE_RATE = 0.03;

const round2 = (value: number) => Math.round(value * 100) / 100;

// --- Shipments ------------------------------------------------------------------------------

/** Live first (it is what the order is doing now), then delivered, then closed, then failed. */
const STATE_RANK: Record<string, number> = { sending: 0, unknown: 0, sent: 0, delivered: 1, closed: 2, failed: 3 };
const rankOf = (state: string) => STATE_RANK[state] ?? 4;

/**
 * One shipment per order. The feed lists rows newest first, so on a tie the first one seen (the
 * newest) wins; a retry after a failed attempt therefore shows the retry, not the failure.
 */
export function currentShipments(shipments: readonly DashShipment[]): Map<string, DashShipment> {
  const best = new Map<string, DashShipment>();
  for (const shipment of shipments) {
    const seen = best.get(shipment.orderId);
    if (!seen || rankOf(shipment.state) < rankOf(seen.state)) best.set(shipment.orderId, shipment);
  }
  return best;
}

/** The stage a shipment puts its order in; null when nothing reached Westore (a failed attempt). */
export function shipmentStage(shipment: Pick<DashShipment, "state" | "stage" | "returning">): DashStage | null {
  switch (shipment.state) {
    case "sending":
      return "sending";
    case "unknown":
      return "unknown";
    case "sent":
      // Registered but not yet seen by the status sync: Westore has it, nothing more is known.
      if (shipment.returning) return "returning";
      return shipment.stage ?? "registered";
    case "delivered":
      return "delivered";
    case "closed":
      return shipment.stage === "cancelled" ? "cancelled" : "returned";
    case "failed":
      return null;
    default:
      return shipment.stage ?? "other";
  }
}

/** Where a pending order is: its shipment's stage, else missing details or waiting to be sent. */
export function orderStage(order: Pick<DashOrder, "missing">, shipment: DashShipment | undefined): DashStage {
  const fromShipment = shipment ? shipmentStage(shipment) : null;
  if (fromShipment) return fromShipment;
  return order.missing.length > 0 ? "needs_details" : "not_sent";
}

// --- Costs per order (pure) -----------------------------------------------------------------

export type DeliveryCostRule = "walk_in" | "tariff" | "tbilisi" | "region";
export type DeliveryCost = {
  gel: number;
  basis: "actual" | "estimate";
  rule: DeliveryCostRule;
  /** No Westore city known: Tbilisi-or-not was read from the address. */
  fromAddress: boolean;
};

export function deliveryCostOf(
  order: Pick<DashOrder, "channel" | "zone">,
  shipment?: Pick<DashShipment, "tariffGel" | "cityId"> | null,
): DeliveryCost {
  if (order.channel === WALK_IN_CHANNEL) return { gel: 0, basis: "actual", rule: "walk_in", fromAddress: false };
  const tariff = shipment?.tariffGel;
  if (typeof tariff === "number" && Number.isFinite(tariff) && tariff >= 0) {
    return { gel: tariff, basis: "actual", rule: "tariff", fromAddress: false };
  }
  const tbilisi = shipment?.cityId ? shipment.cityId === TBILISI_CITY_ID : order.zone === "tbilisi";
  return {
    gel: tbilisi ? WESTORE_RATE_CARD_GEL.tbilisi : WESTORE_RATE_CARD_GEL.region,
    basis: "estimate",
    rule: tbilisi ? "tbilisi" : "region",
    fromAddress: !shipment?.cityId,
  };
}

/** Cash the courier collects: what Westore was told to collect, else the order total. */
export function codAmountOf(order: Pick<DashOrder, "totalGel">, shipment?: Pick<DashShipment, "codGel"> | null): number {
  const cod = shipment?.codGel;
  return typeof cod === "number" && Number.isFinite(cod) ? cod : order.totalGel;
}

/** Westore's 3% on the cash it collects; a walk-in sale pays none. */
export function codFeeOf(order: Pick<DashOrder, "channel" | "totalGel">, shipment?: Pick<DashShipment, "codGel"> | null): number {
  if (order.channel === WALK_IN_CHANNEL) return 0;
  return round2(codAmountOf(order, shipment) * COD_FEE_RATE);
}

// --- Loading ------------------------------------------------------------------------------

export type FulfilmentFeed = {
  /** The shipment table could be read. False before Part A's migration reaches this database. */
  available: boolean;
  error: string | null;
  shipments: DashShipment[];
  finance: WestoreFinanceView | null;
  /** When the Westore sync last finished successfully (ISO), or null if it never has. */
  lastSyncAt: string | null;
};

const messageOf = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** Shipments since the order horizon, the latest finance snapshot and the sync's last run. Database only. */
export const loadFulfilmentFeed = cache(async (): Promise<FulfilmentFeed> => {
  const [{ requestNow }, feed, { prisma }] = await Promise.all([
    import("./request"),
    import("@/lib/westore/feed"),
    import("@/lib/db"),
  ]);
  const since = ordersHorizon(requestNow());
  const [shipments, finance, lastRun] = await Promise.allSettled([
    feed.listShipmentsForDashboard(since),
    feed.readWestoreFinanceSnapshot(),
    prisma.syncRun.findFirst({
      where: { syncType: "westore", status: "success" },
      orderBy: { startedAt: "desc" },
      select: { finishedAt: true, startedAt: true },
    }),
  ]);
  if (shipments.status === "rejected") console.error("[dashboard] Westore shipments unavailable:", messageOf(shipments.reason));
  return {
    available: shipments.status === "fulfilled",
    error: shipments.status === "rejected" ? messageOf(shipments.reason) : null,
    shipments: shipments.status === "fulfilled" ? shipments.value : [],
    finance: finance.status === "fulfilled" ? finance.value : null,
    lastSyncAt:
      lastRun.status === "fulfilled" && lastRun.value
        ? (lastRun.value.finishedAt ?? lastRun.value.startedAt).toISOString()
        : null,
  };
});

/** productId → how it ships at Westore (westore_product_links). Empty when unreadable. */
export const loadWestoreLinks = cache(async (): Promise<Record<string, ProductLink>> => {
  try {
    const [{ prisma }, { readProductLink }] = await Promise.all([import("@/lib/db"), import("@/lib/westore/core/payload")]);
    const row = await prisma.appSetting.findUnique({ where: { key: "westore_product_links" } });
    const links: Record<string, ProductLink> = {};
    const stored = row?.value;
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [productId, raw] of Object.entries(stored as Record<string, unknown>)) {
        const link = readProductLink(raw);
        if (link) links[productId] = link;
      }
    }
    return links;
  } catch (err) {
    console.error("[dashboard] Westore product links unavailable:", messageOf(err));
    return {};
  }
});

/** Westore's own shelf count per TNLU item; items that ride inside another box have none. */
export function westoreStockByProduct(
  finance: WestoreFinanceView | null,
  links: Readonly<Record<string, ProductLink>>,
): Map<string, number> {
  const stock = new Map<string, number>();
  const rows = Array.isArray(finance?.stock) ? finance.stock : null;
  if (!rows) return stock;
  for (const [productId, link] of Object.entries(links)) {
    if (link.mode !== "product") continue;
    const matches = rows.filter((r) => r && typeof r.qty === "number" && String(r.number).trim() === link.number);
    if (matches.length > 0) stock.set(productId, matches.reduce((sum, r) => sum + r.qty, 0));
  }
  return stock;
}

// --- The Delivery section (pure builders) ---------------------------------------------------

export type PipelineStageVM = StageRow & { stage: DashStage | "pending"; gel: number; oldestAgeMs: number | null };

export type InTransit = { parcels: number; gel: number; oldestDays: number | null };

export type Pipeline = { stages: PipelineStageVM[]; inTransit: InTransit; pending: number; pendingGel: number };

/** The stages always listed (an empty stage is information); the rest appear only when used. */
const CORE_STAGES: readonly DashStage[] = ["needs_details", "not_sent", "sending", "unknown", "registered", "in_delivery", "returning"];
const EXTRA_STAGES: readonly DashStage[] = ["delivered", "returned", "cancelled", "other"];
/** Money the courier is carrying: registered or on the way. A returning parcel won't pay. */
const IN_TRANSIT: ReadonlySet<DashStage> = new Set(["registered", "in_delivery"]);

/**
 * Pending orders by stage, with their cash and oldest age. Only counted orders (not tests, not
 * history) that are still pending here — Westore's "delivered" for an order still pending here is
 * listed too (it is a To-do until someone confirms the cash).
 */
export function buildPipeline(
  orders: readonly DashOrder[],
  shipments: ReadonlyMap<string, DashShipment>,
  now: Date,
  feedAvailable: boolean,
): Pipeline {
  const t = HOME_LABELS;
  const groups = new Map<DashStage | "pending", { count: number; gel: number; oldest: number | null }>();
  const inTransit: InTransit = { parcels: 0, gel: 0, oldestDays: null };
  let pending = 0;
  let pendingGel = 0;

  for (const order of orders) {
    if (order.outcome !== "pending") continue;
    pending += 1;
    pendingGel += order.totalGel;
    const shipment = shipments.get(order.id);
    const stage: DashStage | "pending" = feedAvailable
      ? orderStage(order, shipment)
      : order.missing.length > 0
        ? "needs_details"
        : "pending";
    const cod = codAmountOf(order, shipment);
    const since = shipment?.sentAt ? new Date(shipment.sentAt).getTime() : order.createdAt.getTime();
    const age = Math.max(0, now.getTime() - since);
    const group = groups.get(stage) ?? { count: 0, gel: 0, oldest: null };
    group.count += 1;
    group.gel += cod;
    group.oldest = group.oldest == null ? age : Math.max(group.oldest, age);
    groups.set(stage, group);
    if (stage !== "pending" && IN_TRANSIT.has(stage)) {
      inTransit.parcels += 1;
      inTransit.gel += cod;
      const days = Math.floor(age / DAY_MS);
      inTransit.oldestDays = inTransit.oldestDays == null ? days : Math.max(inTransit.oldestDays, days);
    }
  }

  const listed: (DashStage | "pending")[] = feedAvailable
    ? [...CORE_STAGES, ...EXTRA_STAGES.filter((s) => (groups.get(s)?.count ?? 0) > 0)]
    : ["needs_details", "pending"];
  const stages = listed.map((stage): PipelineStageVM => {
    const group = groups.get(stage) ?? { count: 0, gel: 0, oldest: null };
    // Optional fields are left out rather than set to undefined, so the row survives JSON as is.
    return {
      key: stage,
      stage,
      label: stage === "pending" ? t.outcomes.pending : stageLabel(stage),
      count: group.count,
      countText: formatCount(group.count),
      gel: round2(group.gel),
      oldestAgeMs: group.oldest,
      href: "/orders",
      ...(group.count > 0 ? { amountText: formatGel(round2(group.gel)) } : {}),
      ...(group.count > 0 && group.oldest != null ? { note: t.todo.oldest(formatAgeShort(group.oldest)) } : {}),
    };
  });
  return { stages, inTransit: { ...inTransit, gel: round2(inTransit.gel) }, pending, pendingGel: round2(pendingGel) };
}

/** Linear-interpolated percentile (as percentile_cont); null for no values. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

export type DeliveryNumbers = {
  delivered: number;
  medianDays: number | null;
  p90Days: number | null;
  returned: number;
  /** Returned or returning ÷ (those + delivered), parcels whose last status falls in the window. */
  returnRate: number | null;
  codCollectedGel: number;
  /**
   * Courier tariffs + COD commission on the parcels delivered in the window. Always an estimate:
   * the commission is the 3% rate here (only a calendar month's snapshot knows the real one).
   */
  westoreCostsGel: number;
};

/**
 * Parcels whose last Westore status falls in the window, per order (one shipment each). Only
 * shipments of counted orders: a test order's parcel is not the business's delivery time.
 */
export function deliveryNumbers(
  shipments: ReadonlyMap<string, DashShipment>,
  ordersById: ReadonlyMap<string, DashOrder>,
  window: Window,
): DeliveryNumbers {
  const days: number[] = [];
  let delivered = 0;
  let returned = 0;
  let cod = 0;
  let costs = 0;
  for (const shipment of shipments.values()) {
    const order = ordersById.get(shipment.orderId);
    if (!order || order.outcome === "excluded" || order.outcome === "recovered") continue;
    const at = shipment.lastStatusAt ? new Date(shipment.lastStatusAt) : null;
    if (!inWindow(at, window)) continue;
    const stage = shipmentStage(shipment);
    if (stage === "returned" || stage === "returning") returned += 1;
    if (stage !== "delivered") continue;
    delivered += 1;
    const collected = codAmountOf(order, shipment);
    cod += collected;
    costs += deliveryCostOf(order, shipment).gel + codFeeOf(order, shipment);
    if (shipment.sentAt && at) days.push(Math.max(0, (at.getTime() - new Date(shipment.sentAt).getTime()) / DAY_MS));
  }
  const median = percentile(days, 0.5);
  const p90 = percentile(days, 0.9);
  return {
    delivered,
    medianDays: median == null ? null : Math.round(median * 10) / 10,
    p90Days: p90 == null ? null : Math.round(p90 * 10) / 10,
    returned,
    returnRate: delivered + returned > 0 ? returned / (delivered + returned) : null,
    codCollectedGel: round2(cod),
    westoreCostsGel: round2(costs),
  };
}

export type KeyValueRowVM = { key: string; label: string; value: number | null; valueText: string };

export type WestoreMoneyVM = {
  capturedAt: string;
  /** "30 ოქტ, 14:05". */
  asOfText: string;
  /** Older than a day: the sync may have stopped. */
  stale: boolean;
  month: string;
  rows: KeyValueRowVM[];
};

/** The cabinet's money figures as of the latest snapshot. Read defensively: the snapshot JSON is a cast. */
export function westoreMoney(finance: WestoreFinanceView | null, now: Date): WestoreMoneyVM | null {
  if (!finance?.capturedAt) return null;
  const captured = new Date(finance.capturedAt);
  if (Number.isNaN(captured.getTime())) return null;
  const m = HOME_LABELS.delivery.money;
  const month = tbilisiMonthKey(captured);
  const stats = finance.months?.[month] ?? null;
  const header = finance.header ?? null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const row = (key: string, label: string, value: unknown): KeyValueRowVM => {
    const n = num(value);
    return { key, label, value: n, valueText: formatGel(n) };
  };
  return {
    capturedAt: finance.capturedAt,
    asOfText: formatDateTime(captured),
    stale: now.getTime() - captured.getTime() > DAY_MS,
    month,
    rows: [
      row("monthCod", m.monthCod, stats?.codGel ?? header?.monthCodGel),
      row("commission", m.commission, stats?.commissionGel),
      row("payout", m.payout, stats?.payoutGel),
      row("deliveryCost", m.deliveryCost, stats?.deliveryCostGel),
      row("warehouseDebt", m.warehouseDebt, header?.warehouseDebtGel),
      row("transportDebt", m.transportDebt, header?.transportDebtGel),
      row("monthNet", m.monthNet, header?.monthNetGel),
    ],
  };
}

export type DeliveryViewVM = {
  feedAvailable: boolean;
  pipeline: { stages: PipelineStageVM[]; summary: string };
  inTransit: InTransit & { text: string };
  numbers: KeyValueRowVM[];
  money: WestoreMoneyVM | null;
  /** "as of" for the statuses: the sync's last successful run. */
  lastSyncText: string | null;
  notes: string[];
};

export function buildDeliveryView(input: {
  period: ResolvedPeriod;
  orders: readonly DashOrder[];
  feed: FulfilmentFeed;
}): DeliveryViewVM {
  const { period, orders, feed } = input;
  const t = HOME_LABELS.delivery;
  const current = currentShipments(feed.shipments);
  const pipeline = buildPipeline(orders, current, period.now, feed.available);
  // Delivery numbers touch orders: clipped window.
  const numbers = deliveryNumbers(current, new Map(orders.map((o) => [o.id, o])), period.event.current);
  const deliveredOrders = cashIn(orders, period.event.current);
  const notes: string[] = [];
  if (!feed.available) notes.push(t.noFeed);
  if (!feed.finance) notes.push(t.noSnapshot);

  const rows: KeyValueRowVM[] = [
    {
      key: "deliveredInPeriod",
      label: t.deliveredInPeriod,
      value: deliveredOrders.length,
      valueText: `${formatCount(deliveredOrders.length)} · ${formatGel(sumGel(deliveredOrders))}`,
    },
  ];
  if (feed.available) {
    rows.push(
      { key: "returnedInPeriod", label: t.returnedInPeriod, value: numbers.returned, valueText: formatCount(numbers.returned) },
      { key: "medianDays", label: t.medianDays, value: numbers.medianDays, valueText: formatDays(numbers.medianDays) },
      { key: "p90Days", label: t.p90Days, value: numbers.p90Days, valueText: formatDays(numbers.p90Days) },
      { key: "returnRate", label: t.returnRate, value: numbers.returnRate, valueText: formatPct(numbers.returnRate) },
      { key: "codCollected", label: t.codCollected, value: numbers.codCollectedGel, valueText: formatGel(numbers.codCollectedGel) },
      {
        key: "westoreCosts",
        label: t.westoreCosts,
        value: numbers.westoreCostsGel,
        valueText:
          numbers.delivered > 0
            ? `${formatGel(numbers.westoreCostsGel)} (${HOME_LABELS.tags.estimate})`
            : formatGel(numbers.westoreCostsGel),
      },
    );
  }

  return {
    feedAvailable: feed.available,
    pipeline: { stages: pipeline.stages, summary: t.summary(pipeline.inTransit.parcels, formatGel(pipeline.inTransit.gel)) },
    inTransit: { ...pipeline.inTransit, text: feed.available ? formatGel(pipeline.inTransit.gel) : DASH },
    numbers: rows,
    money: westoreMoney(feed.finance, period.now),
    lastSyncText: feed.lastSyncAt ? formatAgo(period.now.getTime() - new Date(feed.lastSyncAt).getTime()) : null,
    notes,
  };
}

/** Delivery section view model for a period. Serializable. */
export const loadDeliveryView = cache(async (periodKey: PeriodKey): Promise<DeliveryViewVM> => {
  const { getPeriod } = await import("./request");
  const [period, orders, feed] = await Promise.all([getPeriod(periodKey), loadHomeOrders(), loadFulfilmentFeed()]);
  return buildDeliveryView({ period, orders, feed });
});
