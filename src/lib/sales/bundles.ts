import type { Prisma } from "@prisma/client";
import type { prisma } from "@/lib/db";

/**
 * Bundles ("offers"): several items sold together as ONE order line at ONE price — e.g.
 * the solar 4G camera + a 64GB microSD card with free delivery, 249 ₾.
 *
 * A bundle is a Product row with kind "bundle", on purpose rather than a table of its own:
 * an order line, an order total, the orders page, revenue, record_order's sku and the
 * product photos all already speak "product", so a bundle sold is just one more line —
 * "1 × solar camera kit @ 249 ₾" — and none of them had to learn a second kind of thing.
 *
 * What a bundle must never do is hold stock. The camera in the kit and the camera sold on
 * its own are the same box on the same shelf, so the shelf count lives on the item and
 * nowhere else. A bundle's own stockQty stays 0 forever (applyStockDelta refuses to move
 * it), its availability is computed from its contents on every read, and selling it moves
 * its contents' stock — see recordOrder and setOrderStatus in lib/sales/orders.ts.
 */

export const ITEM = "item";
export const BUNDLE = "bundle";
export type ProductKind = typeof ITEM | typeof BUNDLE;

export function isBundleKind(kind: string | null | undefined): boolean {
  return kind === BUNDLE;
}

export type BundlePart = { productId: string; quantity: number };
/** bundleId -> what one unit of that bundle contains. */
export type BundleContents = Map<string, BundlePart[]>;

/** A transaction or the app's own client (lib/db.ts). */
type Db = Prisma.TransactionClient | typeof prisma;

export async function loadBundleContents(db: Db, bundleIds: Iterable<string>): Promise<BundleContents> {
  const ids = [...new Set(bundleIds)];
  const contents: BundleContents = new Map(ids.map((id) => [id, []]));
  if (ids.length === 0) return contents;
  const rows = await db.bundleComponent.findMany({
    where: { bundleId: { in: ids } },
    select: { bundleId: true, productId: true, quantity: true },
  });
  for (const row of rows) contents.get(row.bundleId)!.push({ productId: row.productId, quantity: row.quantity });
  return contents;
}

/**
 * How many units of a bundle can be sold right now: the scarcest part decides. A part's
 * own isActive is deliberately NOT consulted — an inactive item is one that is not sold on
 * its OWN (the microSD card is only ever sold inside the kit), which says nothing about
 * whether it can go out inside an offer. Only the bundle's own isActive switches it off.
 *
 * Negative stock (a manual backorder) counts as none, and a bundle with no contents is
 * never available: selling it would move no stock at all.
 */
export function bundleAvailability(parts: BundlePart[], stockById: Map<string, number>): number {
  if (parts.length === 0) return 0;
  return Math.min(
    ...parts.map((part) => Math.floor(Math.max(0, stockById.get(part.productId) ?? 0) / part.quantity)),
  );
}

/**
 * Physical units a basket needs from the shelf: items stand for themselves, bundles are
 * replaced by their contents. A camera bought on its own and one inside a kit in the same
 * basket land on the same key, which is exactly what the availability check has to see.
 */
export function expandToItems(
  lines: Map<string, number>,
  contents: BundleContents,
  isBundle: (productId: string) => boolean,
): Map<string, number> {
  const physical = new Map<string, number>();
  for (const [productId, quantity] of lines) {
    if (!isBundle(productId)) {
      physical.set(productId, (physical.get(productId) ?? 0) + quantity);
      continue;
    }
    for (const part of contents.get(productId) ?? []) {
      physical.set(part.productId, (physical.get(part.productId) ?? 0) + quantity * part.quantity);
    }
  }
  return physical;
}

/**
 * What one unit of an offer contained when an order line was booked — stored on the line
 * (OrderItem.bundleContents) so that stock taken and stock handed back always match, even
 * after the offer itself has been edited. Same rule as the line's price: a line keeps what
 * it was sold with; only a NEW line takes today's contents.
 */
export function snapshotOf(json: unknown): BundlePart[] | null {
  if (!Array.isArray(json)) return null;
  const parts: BundlePart[] = [];
  for (const entry of json) {
    const record = (entry ?? {}) as Record<string, unknown>;
    if (typeof record.productId !== "string" || !Number.isInteger(record.quantity) || (record.quantity as number) < 1) {
      return null;
    }
    parts.push({ productId: record.productId, quantity: record.quantity as number });
  }
  return parts.length > 0 ? parts : null;
}

/**
 * The contents to use for each offer line of one order: the line's own snapshot when it
 * has one, today's contents otherwise (a new line, or a line booked before snapshots
 * existed). Keyed by offer id — an order holds at most one line per product.
 */
export function contentsForLines(
  current: BundleContents,
  lines: { productId: string; bundleContents: unknown }[],
): BundleContents {
  const merged: BundleContents = new Map(current);
  for (const line of lines) {
    const snapshot = snapshotOf(line.bundleContents);
    if (snapshot) merged.set(line.productId, snapshot);
  }
  return merged;
}
