import { cache } from "react";
import { BUNDLE } from "@/lib/sales/bundles";
import { readManualUnitCosts, type ManualUnitCost, type ManualUnitCosts } from "./unitCostStore";

/**
 * What one unit of each item cost, for Home's profit and camera margins. The first rule that
 * has a figure wins, and the rule always travels with the number so the page can say where it
 * came from:
 *
 *  1. received_avg: the weighted average over RECEIVED purchase-order lines,
 *     Σ(lineTotal + allocated extras) / Σ quantity — what the goods on the shelf really cost.
 *  2. manual: the owner's own figure (Settings, unitCostStore.ts). Production has no purchase
 *     orders since the old droplet was lost, so today this is where costs come from.
 *  3. latest_batch: the newest purchase order that isn't cancelled — the restock planner's rule
 *     (lib/purchasing/restock.ts), which may be a draft or still on its way. A 0 there is a price
 *     not filled in yet, so it doesn't count.
 *  4. none: gel null. Unknown is never 0: a margin computed with 0 would be pure invention.
 *
 * Costs are "as of now", not as of each sale's date. Kits never have a cost of their own: an
 * offer is costed through its parts (the 64GB card's cost lands on the camera it ships with).
 *
 * Prisma is imported inside the loaders, so the rules below are unit-tested without the client.
 */

export type UnitCostRule = "received_avg" | "manual" | "latest_batch" | "none";

export type UnitCost = {
  productId: string;
  /** GEL for one unit; null = unknown. Count unknown units separately, never as 0. */
  gel: number | null;
  rule: UnitCostRule;
  /** received_avg: the units the average is taken over. */
  receivedUnits: number;
  /** latest_batch: the purchase order the cost comes from and its status (not received yet). */
  poNumber: number | null;
  poStatus: string | null;
  /** manual: the owner's note and when the cost was set (ISO). */
  note: string | null;
  setAt: string | null;
};

/** One purchase-order line as the rules need it, Decimals already turned into numbers. */
export type CostLine = {
  productId: string;
  quantity: number;
  lineTotalGel: number;
  allocatedCostGel: number;
  landedUnitCostGel: number;
  poNumber: number;
  poStatus: string;
  orderedAt: Date | null;
  createdAt: Date;
};

export type PoCostSources = {
  received: { gel: number; units: number } | null;
  latestBatch: { gel: number; poNumber: number; poStatus: string } | null;
};

const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

/** Newest first: ordered date (missing ones last), then created date — as restock.ts orders batches. */
function newestBatchFirst(a: CostLine, b: CostLine): number {
  const aOrdered = a.orderedAt?.getTime() ?? null;
  const bOrdered = b.orderedAt?.getTime() ?? null;
  if (aOrdered !== bOrdered) {
    if (aOrdered == null) return 1;
    if (bOrdered == null) return -1;
    return bOrdered - aOrdered;
  }
  const created = b.createdAt.getTime() - a.createdAt.getTime();
  return created !== 0 ? created : b.poNumber - a.poNumber;
}

/** Per product: the received-batch average and the newest live batch. Cancelled lines never count. */
export function costSourcesFromLines(lines: readonly CostLine[]): Map<string, PoCostSources> {
  const sources = new Map<string, PoCostSources>();
  const entry = (productId: string) => {
    let s = sources.get(productId);
    if (!s) sources.set(productId, (s = { received: null, latestBatch: null }));
    return s;
  };

  const received = new Map<string, { total: number; units: number }>();
  for (const line of lines) {
    if (line.poStatus !== "received" || !(line.quantity > 0)) continue;
    const sum = received.get(line.productId) ?? { total: 0, units: 0 };
    sum.total += line.lineTotalGel + line.allocatedCostGel;
    sum.units += line.quantity;
    received.set(line.productId, sum);
  }
  for (const [productId, { total, units }] of received) {
    if (units > 0 && Number.isFinite(total)) entry(productId).received = { gel: round4(total / units), units };
  }

  for (const line of [...lines].filter((l) => l.poStatus !== "cancelled").sort(newestBatchFirst)) {
    const s = entry(line.productId);
    if (!s.latestBatch) s.latestBatch = { gel: line.landedUnitCostGel, poNumber: line.poNumber, poStatus: line.poStatus };
  }
  return sources;
}

export function resolveUnitCost(
  productId: string,
  sources: { received?: PoCostSources["received"]; manual?: ManualUnitCost | null; latestBatch?: PoCostSources["latestBatch"] },
): UnitCost {
  const base: UnitCost = {
    productId,
    gel: null,
    rule: "none",
    receivedUnits: 0,
    poNumber: null,
    poStatus: null,
    note: null,
    setAt: null,
  };
  const { received, manual, latestBatch } = sources;
  if (received && received.units > 0 && Number.isFinite(received.gel) && received.gel >= 0) {
    return { ...base, gel: received.gel, rule: "received_avg", receivedUnits: received.units };
  }
  if (manual && Number.isFinite(manual.gel) && manual.gel >= 0) {
    return { ...base, gel: manual.gel, rule: "manual", note: manual.note, setAt: manual.setAt };
  }
  if (latestBatch && Number.isFinite(latestBatch.gel) && latestBatch.gel > 0) {
    return { ...base, gel: latestBatch.gel, rule: "latest_batch", poNumber: latestBatch.poNumber, poStatus: latestBatch.poStatus };
  }
  return base;
}

/** One entry for every product id given, with rule "none" where nothing applies. */
export function buildUnitCosts(
  productIds: Iterable<string>,
  lines: readonly CostLine[],
  manual: ManualUnitCosts,
): Map<string, UnitCost> {
  const sources = costSourcesFromLines(lines);
  const costs = new Map<string, UnitCost>();
  for (const productId of productIds) {
    const po = sources.get(productId);
    costs.set(
      productId,
      resolveUnitCost(productId, { received: po?.received, manual: manual[productId] ?? null, latestBatch: po?.latestBatch }),
    );
  }
  return costs;
}

async function loadCostLines(): Promise<CostLine[]> {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.purchaseOrderItem.findMany({
    where: { purchaseOrder: { status: { not: "cancelled" } } },
    select: {
      productId: true,
      quantity: true,
      lineTotalGel: true,
      allocatedCostGel: true,
      landedUnitCostGel: true,
      purchaseOrder: { select: { poNumber: true, status: true, orderedAt: true, createdAt: true } },
    },
  });
  return rows.map((r) => ({
    productId: r.productId,
    quantity: r.quantity,
    lineTotalGel: Number(r.lineTotalGel),
    allocatedCostGel: Number(r.allocatedCostGel),
    landedUnitCostGel: Number(r.landedUnitCostGel),
    poNumber: r.purchaseOrder.poNumber,
    poStatus: r.purchaseOrder.status,
    orderedAt: r.purchaseOrder.orderedAt,
    createdAt: r.purchaseOrder.createdAt,
  }));
}

/**
 * productId → unit cost, for every product that isn't an offer (inactive and archived items
 * included: old orders still expand to them). Cached per request; treat the map as read-only.
 */
export const loadUnitCosts = cache(async (): Promise<Map<string, UnitCost>> => {
  const { prisma } = await import("@/lib/db");
  const [items, lines, manual] = await Promise.all([
    prisma.product.findMany({ where: { kind: { not: BUNDLE } }, select: { id: true } }),
    loadCostLines(),
    readManualUnitCosts(),
  ]);
  return buildUnitCosts(
    items.map((p) => p.id),
    lines,
    manual,
  );
});

/** One row of the Settings cost editor. Serializable. */
export type UnitCostRow = {
  productId: string;
  sku: string;
  name: string;
  nameKa: string | null;
  category: string | null;
  isActive: boolean;
  salePriceGel: number;
  /** What Home uses now, and by which rule. */
  cost: UnitCost;
  /** The owner's entry, kept even while a received batch overrides it. */
  manual: ManualUnitCost | null;
};

/**
 * Every item that isn't archived — inactive ones too: the 64GB card is sold only inside kits,
 * yet its cost is part of every kit camera's cost.
 */
export async function listUnitCostRows(): Promise<UnitCostRow[]> {
  const { prisma } = await import("@/lib/db");
  const [items, lines, manual] = await Promise.all([
    prisma.product.findMany({
      where: { kind: { not: BUNDLE }, archivedAt: null },
      orderBy: [{ isActive: "desc" }, { salePriceGel: "desc" }, { name: "asc" }],
      select: { id: true, sku: true, name: true, nameKa: true, category: true, isActive: true, salePriceGel: true },
    }),
    loadCostLines(),
    readManualUnitCosts(),
  ]);
  const costs = buildUnitCosts(
    items.map((p) => p.id),
    lines,
    manual,
  );
  return items.map((p) => ({
    productId: p.id,
    sku: p.sku,
    name: p.name,
    nameKa: p.nameKa,
    category: p.category,
    isActive: p.isActive,
    salePriceGel: Number(p.salePriceGel),
    cost: costs.get(p.id) ?? resolveUnitCost(p.id, {}),
    manual: manual[p.id] ?? null,
  }));
}
