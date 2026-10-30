import {
  contentsForLines,
  expandToItems,
  isBundleKind,
  snapshotOf,
  type BundleContents,
  type BundlePart,
} from "@/lib/sales/bundles";

/**
 * Order lines -> physical items, for per-camera revenue, units and goods cost.
 *
 * An offer (kit) line is ONE line at ONE price, but it ships several items. The owner's rule
 * (plan B2): the whole line's revenue goes to the kit's hero — the camera — and the
 * accessory's cost (the 64GB card, which ships inside the camera box) is added to the hero's
 * goods cost. Each line expands through its own booking-time snapshot of the offer
 * (OrderItem.bundleContents), falling back to the offer's current contents — the same rule
 * stock movements use (lib/sales/bundles.ts), so units here match units that left the shelf.
 *
 * bundles.ts is safe to import from a pure module: its Prisma imports are type-only.
 */

/** Product categories that are cameras (seed data); everything else is an accessory or gift. */
export const CAMERA_CATEGORIES: ReadonlySet<string> = new Set(["4g", "solar", "wifi", "car"]);

/**
 * What expansion needs to know about a product. The catalog MUST include inactive and
 * archived products: the 64GB card is inactive (only ever sold inside the kit) and a
 * deleted offer is archived, yet both sit on order lines. Built from listActiveProducts,
 * the card's cost would vanish and a kit would lose its hero.
 */
export type ExpandProduct = {
  id: string;
  sku: string;
  category: string | null;
  kind: string;
  salePriceGel: number;
};
export type Catalog = { byId: ReadonlyMap<string, ExpandProduct>; currentContents: BundleContents };

export type ExpandLine = { productId: string; quantity: number; unitPriceGel: number; bundleContents: unknown };

/**
 * standalone: an item sold on its own; hero/accessory: parts of a kit; unexpanded: a kit
 * line whose contents are unknown (archived offer, no snapshot) — kept whole so its revenue
 * is still counted, with no cost (an offer id has none), which marks profit incomplete.
 */
export type UnitRole = "standalone" | "hero" | "accessory" | "unexpanded";

export type ExpandedUnit = {
  /** The physical item — or the offer itself when role is "unexpanded". */
  productId: string;
  units: number;
  revenueGel: number;
  /** The kit this came from, or null for an item sold on its own. */
  offerId: string | null;
  role: UnitRole;
  /** The row this unit's cost lands on: itself, or the kit's hero for an accessory. */
  heroId: string;
};

export type Expansion = { units: ExpandedUnit[]; unknownContentsLines: number };

export type UnitCostLike = { gel: number | null };
export type CostLookup = ReadonlyMap<string, UnitCostLike | undefined>;
export type HeroCogs = { gel: number; addonGel: number; unknownUnits: number };
export type Cogs = {
  /** Goods cost of every unit with a known cost. Never includes a guess for the rest. */
  gel: number;
  /** Units with no cost: when > 0 the true cost is higher and profit is "≤ X". */
  unknownUnits: number;
  unknownProductIds: string[];
  /** Per hero row: its own cost plus its kits' accessory cost (addonGel is that part). */
  byHero: Map<string, HeroCogs>;
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isCameraProduct(product: ExpandProduct | undefined): boolean {
  return !!product?.category && CAMERA_CATEGORIES.has(product.category);
}

/**
 * The part a kit's revenue belongs to: a camera first, then the higher list price, then
 * the larger quantity, then sku (so the answer never depends on row order). Parts missing
 * from the catalog rank last. Null for an empty kit.
 */
export function heroOf(parts: readonly BundlePart[], catalog: Catalog): string | null {
  if (parts.length === 0) return null;
  const rank = (part: BundlePart) => {
    const product = catalog.byId.get(part.productId);
    return {
      camera: isCameraProduct(product) ? 1 : 0,
      known: product ? 1 : 0,
      price: product?.salePriceGel ?? 0,
      quantity: part.quantity,
      name: product?.sku ?? part.productId,
    };
  };
  const ranked = parts
    .map((part) => ({ part, r: rank(part) }))
    .sort(
      (a, b) =>
        b.r.camera - a.r.camera ||
        b.r.known - a.r.known ||
        b.r.price - a.r.price ||
        b.r.quantity - a.r.quantity ||
        (a.r.name < b.r.name ? -1 : a.r.name > b.r.name ? 1 : 0),
    );
  return ranked[0].part.productId;
}

/** A kit line: its product is a bundle, or the line carries a kit snapshot (even if the product row is gone). */
function isOfferLine(line: ExpandLine, catalog: Catalog): boolean {
  return isBundleKind(catalog.byId.get(line.productId)?.kind) || snapshotOf(line.bundleContents) !== null;
}

/**
 * One order's lines as physical units with revenue attached. Invariant: the units' revenue
 * adds up to Σ quantity × unit price of the lines, whatever the kits contain.
 */
export function expandOrder(order: { lines: readonly ExpandLine[] }, catalog: Catalog): Expansion {
  const contents = contentsForLines(catalog.currentContents, [...order.lines]);
  const units: ExpandedUnit[] = [];
  let unknownContentsLines = 0;

  for (const line of order.lines) {
    const revenueGel = round2(line.quantity * line.unitPriceGel);
    if (!isOfferLine(line, catalog)) {
      units.push({ productId: line.productId, units: line.quantity, revenueGel, offerId: null, role: "standalone", heroId: line.productId });
      continue;
    }
    const parts = contents.get(line.productId) ?? [];
    const hero = heroOf(parts, catalog);
    if (!hero) {
      unknownContentsLines += 1;
      units.push({
        productId: line.productId,
        units: line.quantity,
        revenueGel,
        offerId: line.productId,
        role: "unexpanded",
        heroId: line.productId,
      });
      continue;
    }
    let heroTaken = false;
    for (const part of parts) {
      // A malformed kit could list its hero twice; the revenue must still land exactly once.
      const isHero = !heroTaken && part.productId === hero;
      if (isHero) heroTaken = true;
      units.push({
        productId: part.productId,
        units: line.quantity * part.quantity,
        revenueGel: isHero ? revenueGel : 0,
        offerId: line.productId,
        role: isHero ? "hero" : "accessory",
        heroId: hero,
      });
    }
  }
  return { units, unknownContentsLines };
}

/**
 * Physical units per item, exactly as stock counts them (expandToItems). A kit line with
 * unknown contents contributes nothing here — the shelf can't say what it took.
 */
export function physicalUnitsOf(order: { lines: readonly ExpandLine[] }, catalog: Catalog): Map<string, number> {
  const quantities = new Map<string, number>();
  const offers = new Set<string>();
  for (const line of order.lines) {
    quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
    if (isOfferLine(line, catalog)) offers.add(line.productId);
  }
  return expandToItems(quantities, contentsForLines(catalog.currentContents, [...order.lines]), (id) => offers.has(id));
}

/**
 * Goods cost of expanded units. A unit with no known cost is counted in unknownUnits and
 * left out of the sum — never priced at 0 — so a caller can show "≤ X · cost unknown for N".
 * A cost of exactly 0 (a free gift the owner entered) is a known cost.
 */
export function cogsOf(units: readonly ExpandedUnit[], costs: CostLookup): Cogs {
  // Whole tetri while summing, so 3 × 62.31 doesn't drift into 186.92999….
  let totalTetri = 0;
  let unknownUnits = 0;
  const unknownProductIds = new Set<string>();
  const heroTetri = new Map<string, { tetri: number; addonTetri: number; unknownUnits: number }>();

  for (const unit of units) {
    let row = heroTetri.get(unit.heroId);
    if (!row) {
      row = { tetri: 0, addonTetri: 0, unknownUnits: 0 };
      heroTetri.set(unit.heroId, row);
    }
    const cost = costs.get(unit.productId)?.gel;
    if (typeof cost !== "number" || !Number.isFinite(cost)) {
      unknownUnits += unit.units;
      row.unknownUnits += unit.units;
      unknownProductIds.add(unit.productId);
      continue;
    }
    const tetri = Math.round(unit.units * cost * 100);
    totalTetri += tetri;
    row.tetri += tetri;
    if (unit.role === "accessory") row.addonTetri += tetri;
  }

  const byHero = new Map<string, HeroCogs>();
  for (const [heroId, row] of heroTetri) {
    byHero.set(heroId, { gel: row.tetri / 100, addonGel: row.addonTetri / 100, unknownUnits: row.unknownUnits });
  }
  return { gel: totalTetri / 100, unknownUnits, unknownProductIds: [...unknownProductIds].sort(), byHero };
}
