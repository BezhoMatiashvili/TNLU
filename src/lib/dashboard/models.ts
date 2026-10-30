import { cache } from "react";
import type { RestockPlan } from "@/lib/purchasing/restock";
import type { RestockStatus } from "@/lib/purchasing/restockPlan";
import { displayName, loadCatalog, type DashCatalog, type DashProduct } from "./catalog";
import { loadUnitCosts, type UnitCost, type UnitCostRule } from "./costs";
import { cogsOf, expandOrder, type ExpandedUnit } from "./expand";
import { DASH, formatDays, formatGel, formatPct, formatShortDate, formatTime } from "./format";
import { loadFulfilmentFeed, loadWestoreLinks, westoreStockByProduct } from "./fulfilment";
import { HOME_LABELS } from "./labels";
import { memoTtl } from "./memo";
import { bookedIn, loadHomeOrders, lostIn, type DashOrder } from "./orders";
import type { PeriodKey } from "./period";

/**
 * One row per camera model: what sold in the period, at what price and margin, what is on the
 * shelf and how long it lasts. Accessories (the 64GB card) and anything else get their own group.
 *
 * Kits follow the owner's rule (expand.ts): the whole kit price is the camera's revenue and the
 * card's cost is added to the camera's goods cost ("kit add-on"), so a kit camera's margin is
 * price − (camera + card). The card's own row counts the units that went out, including inside
 * kits, but its revenue is only what it sold for on its own.
 *
 * Units and revenue are BOOKED orders (pending or delivered) created in the period — the camera
 * table answers "what is selling", while Profit counts delivered cash only. Clipped to the
 * tracking start, like every order figure.
 *
 * The restock plan (days of cover) reads every stock movement and order, so it is memoised for
 * 10 minutes and loaded with allSettled: when it fails, the table still renders without cover.
 */

export const RESTOCK_PLAN_TTL_MS = 10 * 60_000;
export const RESTOCK_PLAN_STALE_MS = 30 * 60_000;

/** The restock planner's output, shared process-wide for 10 minutes (stale up to 30 while refreshing). */
export function getRestockPlanCached(): Promise<RestockPlan> {
  return memoTtl("dashboard:restock-plan", { ttlMs: RESTOCK_PLAN_TTL_MS, staleMs: RESTOCK_PLAN_STALE_MS }, async () => {
    const { getRestockPlan } = await import("@/lib/purchasing/restock");
    return getRestockPlan();
  });
}

/** The plan, or why it isn't there. Never throws. */
export async function settleRestockPlan(): Promise<{ plan: RestockPlan | null; error: string | null }> {
  try {
    return { plan: await getRestockPlanCached(), error: null };
  } catch (err) {
    console.error("[dashboard] restock plan unavailable:", err instanceof Error ? err.message : err);
    return { plan: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export type PlanLineLite = { productId: string; onOrder: number; pacePerMonth: number; status: RestockStatus };

export type ModelRow = {
  productId: string;
  sku: string;
  name: string;
  category: string | null;
  group: "camera" | "accessory" | "offer";
  /** Units that went out: standalone and as a kit's camera; for an accessory, inside kits too. */
  units: number;
  revenueGel: number;
  /** Revenue ÷ the units it was earned on (an accessory's own sales only). */
  avgPriceGel: number | null;
  unitCostGel: number | null;
  costRule: UnitCostRule;
  costRuleText: string;
  /** Accessory cost per unit sold (kit cards), cameras only; null when some accessory's cost is unknown. */
  kitAddonGel: number | null;
  /** Average price − (unit cost + kit add-on); null when any cost involved is unknown. */
  marginGel: number | null;
  marginPct: number | null;
  /** Shelf count clamped at zero (a backorder isn't stock); `oversold` says it went negative. */
  stock: number;
  oversold: boolean;
  onOrder: number | null;
  westoreQty: number | null;
  /** Shelf days at the planned pace (onHand ÷ pace per day). */
  coverDays: number | null;
  restockStatus: RestockStatus | null;
  restockText: string | null;
  lostUnits: number;
  href: string;
  /** Phone list rendering: title, trailing amount and up to three detail lines. */
  title: string;
  trailing: string;
  lines: string[];
};

export type ModelTotals = {
  /** Camera units (accessory units ride inside them, so they aren't added again). */
  units: number;
  /** Every row's revenue: equals the booked revenue of the period's lines. */
  revenueGel: number;
  lostUnits: number;
  /** Σ shelf × unit cost over items with a known cost. */
  inventoryAtCostGel: number;
  /** Items with stock on the shelf but no cost: the inventory value is at least the figure above. */
  inventoryUnknownItems: number;
  inventoryText: string;
};

export type ModelsVM = {
  rows: ModelRow[];
  accessories: ModelRow[];
  totals: ModelTotals;
  planAsOf: string | null;
  planError: string | null;
  notes: string[];
};

const round2 = (value: number) => Math.round(value * 100) / 100;
const round1 = (value: number) => Math.round(value * 10) / 10;

type Tally = {
  units: number;
  revenue: number;
  /** Units sold on their own (standalone) — an accessory's price is measured on these. */
  ownUnits: number;
  ownRevenue: number;
  lost: number;
};

function tallyUnits(units: readonly ExpandedUnit[], tallies: Map<string, Tally>, field: "sold" | "lost") {
  for (const unit of units) {
    const tally = tallies.get(unit.productId) ?? { units: 0, revenue: 0, ownUnits: 0, ownRevenue: 0, lost: 0 };
    if (field === "lost") {
      tally.lost += unit.units;
    } else {
      tally.units += unit.units;
      tally.revenue += unit.revenueGel;
      if (unit.role === "standalone" || unit.role === "unexpanded") {
        tally.ownUnits += unit.units;
        tally.ownRevenue += unit.revenueGel;
      }
    }
    tallies.set(unit.productId, tally);
  }
}

function costRuleText(cost: UnitCost | undefined): string {
  const rule = cost?.rule ?? "none";
  const text = HOME_LABELS.costRule[rule];
  return rule === "latest_batch" && cost?.poNumber != null ? `${text} · ${HOME_LABELS.poRef(cost.poNumber)}` : text;
}

export function buildModelRows(input: {
  booked: readonly DashOrder[];
  lost: readonly DashOrder[];
  catalog: DashCatalog;
  costs: ReadonlyMap<string, UnitCost>;
  plan: { lines: readonly PlanLineLite[] } | null;
  westoreStock: ReadonlyMap<string, number> | null;
}): Pick<ModelsVM, "rows" | "accessories" | "totals"> {
  const t = HOME_LABELS.cameras;
  const { catalog, costs } = input;
  const soldUnits = input.booked.flatMap((o) => expandOrder(o, catalog.expand).units);
  const lostUnits = input.lost.flatMap((o) => expandOrder(o, catalog.expand).units);
  const tallies = new Map<string, Tally>();
  tallyUnits(soldUnits, tallies, "sold");
  tallyUnits(lostUnits, tallies, "lost");
  // Cost per hero row: its own units plus the accessories its kits carried.
  const cogs = cogsOf(soldUnits, costs);
  const planById = new Map((input.plan?.lines ?? []).map((line) => [line.productId, line]));

  const rowOf = (product: DashProduct, group: ModelRow["group"]): ModelRow => {
    const tally = tallies.get(product.id) ?? { units: 0, revenue: 0, ownUnits: 0, ownRevenue: 0, lost: 0 };
    const cost = costs.get(product.id);
    const unitCost = cost?.gel ?? null;
    const isCamera = group === "camera";
    // A camera's price is over all its units (kit price included); an accessory's over its own sales.
    const priceUnits = isCamera ? tally.units : tally.ownUnits;
    const priceRevenue = isCamera ? tally.revenue : tally.ownRevenue;
    const avgPrice = priceUnits > 0 ? round2(priceRevenue / priceUnits) : null;

    // cogs.byHero[camera] holds the camera's own units AND the cards its kits carried; its
    // unknownUnits counts both, so take the camera's own share out to see the cards' alone.
    let kitAddon: number | null = null;
    if (isCamera && tally.units > 0) {
      const hero = cogs.byHero.get(product.id);
      const ownUnknown = unitCost == null ? tally.units : 0;
      const accessoryUnknown = (hero?.unknownUnits ?? 0) - ownUnknown;
      kitAddon = accessoryUnknown > 0 ? null : round2((hero?.addonGel ?? 0) / tally.units);
    }
    const costKnown = unitCost != null && (!isCamera || kitAddon != null);
    const margin = avgPrice != null && costKnown ? round2(avgPrice - (unitCost as number) - (kitAddon ?? 0)) : null;
    const marginPct = margin != null && avgPrice != null && avgPrice > 0 ? margin / avgPrice : null;

    const plan = planById.get(product.id);
    const stock = Math.max(0, product.stockQty);
    const pacePerDay = plan && plan.pacePerMonth > 0 ? plan.pacePerMonth / 30 : null;
    const coverDays = pacePerDay ? round1(stock / pacePerDay) : null;
    const westoreQty = input.westoreStock?.get(product.id) ?? null;
    const restockText = plan ? t.restock[plan.status] : null;

    const line1 = [t.soldLine(tally.units)];
    if (avgPrice != null) line1.push(t.avgLine(formatGel(avgPrice)));
    if (margin != null) line1.push(t.marginLine(formatGel(margin), formatPct(marginPct)));
    else if (tally.units > 0 && !costKnown) line1.push(HOME_LABELS.costRule.none);
    const stockText = [t.stockLine(stock)];
    if (plan && plan.onOrder > 0) stockText.push(t.onOrderLine(plan.onOrder));
    const line2 = [stockText.join(" ")];
    if (product.stockQty < 0) line2.push(t.oversold);
    if (westoreQty != null) line2.push(t.westoreLine(westoreQty));
    if (coverDays != null) line2.push(t.coverLine(formatDays(coverDays)));
    if (restockText) line2.push(restockText);
    const lines = [line1.join(" · "), line2.join(" · ")];
    if (tally.lost > 0) lines.push(t.lostLine(tally.lost));

    return {
      productId: product.id,
      sku: product.sku,
      name: displayName(product),
      category: product.category,
      group,
      units: tally.units,
      revenueGel: round2(tally.revenue),
      avgPriceGel: avgPrice,
      unitCostGel: unitCost,
      costRule: cost?.rule ?? "none",
      costRuleText: costRuleText(cost),
      kitAddonGel: kitAddon,
      marginGel: margin,
      marginPct,
      stock,
      oversold: product.stockQty < 0,
      onOrder: plan ? plan.onOrder : null,
      westoreQty,
      coverDays,
      restockStatus: plan ? plan.status : null,
      restockText,
      lostUnits: tally.lost,
      href: `/inventory?q=${encodeURIComponent(product.sku)}`,
      title: displayName(product),
      trailing: formatGel(round2(tally.revenue)),
      lines,
    };
  };

  const active = (p: DashProduct) => {
    const tally = tallies.get(p.id);
    return p.isActive || catalog.inLiveOffers.has(p.id) || (tally?.units ?? 0) > 0 || (tally?.lost ?? 0) > 0 || p.stockQty !== 0;
  };
  const order = (a: ModelRow, b: ModelRow) =>
    b.revenueGel - a.revenueGel || b.units - a.units || b.stock - a.stock || a.sku.localeCompare(b.sku);

  const items = catalog.products.filter((p) => !p.isBundle && !p.archived && active(p));
  const rows = items.filter((p) => p.isCamera).map((p) => rowOf(p, "camera")).sort(order);
  const accessories = items.filter((p) => !p.isCamera).map((p) => rowOf(p, "accessory"));
  // A kit line whose contents are unknown (an archived offer without a snapshot) stays whole; it
  // still earned its revenue, so it is listed rather than dropped from the totals.
  for (const product of catalog.products) {
    // An offer has no cost entry and no shelf of its own, so its row reads "cost unknown", stock 0.
    if (product.isBundle && (tallies.get(product.id)?.units ?? 0) > 0) accessories.push(rowOf(product, "offer"));
  }
  accessories.sort(order);

  let inventoryTetri = 0;
  let inventoryUnknownItems = 0;
  for (const p of items) {
    const shelf = Math.max(0, p.stockQty);
    if (shelf === 0) continue;
    const cost = costs.get(p.id)?.gel;
    if (cost == null) inventoryUnknownItems += 1;
    else inventoryTetri += Math.round(shelf * cost * 100);
  }
  const inventoryAtCost = inventoryTetri / 100;
  return {
    rows,
    accessories,
    totals: {
      units: rows.reduce((s, r) => s + r.units, 0),
      revenueGel: round2([...rows, ...accessories].reduce((s, r) => s + r.revenueGel, 0)),
      lostUnits: rows.reduce((s, r) => s + r.lostUnits, 0),
      inventoryAtCostGel: inventoryAtCost,
      inventoryUnknownItems,
      inventoryText:
        inventoryUnknownItems > 0
          ? inventoryAtCost > 0
            ? `≥ ${formatGel(inventoryAtCost)}`
            : DASH
          : formatGel(inventoryAtCost),
    },
  };
}

export function modelNotes(input: {
  anyKit: boolean;
  planAsOf: string | null;
  planError: string | null;
  /** Set when the period was cut at the tracking start: units count from that day. */
  trackingStartKey?: string | null;
}): string[] {
  const t = HOME_LABELS.cameras;
  const notes: string[] = [t.footnote];
  if (input.trackingStartKey) notes.push(HOME_LABELS.notes.trackingSince(formatShortDate(input.trackingStartKey)));
  if (input.anyKit) notes.push(t.kitNote);
  if (input.planError) notes.push(t.planError);
  else if (input.planAsOf) notes.push(t.planAsOf(formatTime(input.planAsOf)));
  return notes;
}

/** Cameras section view model for a period. Serializable. */
export const loadModelRows = cache(async (periodKey: PeriodKey): Promise<ModelsVM> => {
  const { getPeriod } = await import("./request");
  const [period, orders, catalog, costs, feed, links, settled] = await Promise.all([
    getPeriod(periodKey),
    loadHomeOrders(),
    loadCatalog(),
    loadUnitCosts(),
    loadFulfilmentFeed(),
    loadWestoreLinks(),
    settleRestockPlan(),
  ]);
  const window = period.event.current;
  const booked = bookedIn(orders, window);
  const built = buildModelRows({
    booked,
    lost: lostIn(orders, window),
    catalog,
    costs,
    plan: settled.plan,
    westoreStock: feed.finance ? westoreStockByProduct(feed.finance, links) : null,
  });
  const planAsOf = settled.plan ? settled.plan.generatedAt.toISOString() : null;
  const anyKit = booked.some((o) => o.lines.some((line) => catalog.byId.get(line.productId)?.isBundle));
  return {
    ...built,
    planAsOf,
    planError: settled.error,
    notes: modelNotes({
      anyKit,
      planAsOf,
      planError: settled.error,
      trackingStartKey: period.clipped ? period.trackingStartKey : null,
    }),
  };
});
