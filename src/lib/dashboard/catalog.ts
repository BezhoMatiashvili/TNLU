import { cache } from "react";
import { isBundleKind, loadBundleContents, type BundleContents } from "@/lib/sales/bundles";
import { isCameraProduct, type Catalog, type ExpandProduct } from "./expand";

/**
 * Every product Home needs to know about, loaded once per request.
 *
 * Unlike the bot's catalog (lib/sales/catalog.ts, active products only), this includes inactive
 * and archived rows on purpose: order lines still point at them. The 64GB card is inactive (sold
 * only inside the kit) yet its cost belongs to every kit camera, and a deleted offer is archived
 * yet its old lines must still expand. Filtering here would make revenue vanish from Home.
 *
 * Prisma is imported inside the loader (as costs.ts does), so buildCatalog stays testable
 * without the client.
 */

export type DashProduct = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  category: string | null;
  kind: string;
  isBundle: boolean;
  isActive: boolean;
  archived: boolean;
  salePriceGel: number;
  /** The shelf count. Can be negative (a dashboard backorder): clamp before valuing it. */
  stockQty: number;
  isCamera: boolean;
};

export type DashCatalog = {
  products: DashProduct[];
  byId: ReadonlyMap<string, DashProduct>;
  /** What expand.ts needs: every product, plus each offer's current contents. */
  expand: Catalog;
  /** Items inside an offer that is still sold (active, not archived): the card is one, though inactive itself. */
  inLiveOffers: ReadonlySet<string>;
};

/** The name the owner reads: Georgian when there is one. */
export function displayName(product: { name: string; nameKa: string | null } | undefined, fallback = ""): string {
  if (!product) return fallback;
  return product.nameKa?.trim() || product.name;
}

export function buildCatalog(products: readonly DashProduct[], currentContents: BundleContents): DashCatalog {
  const byId = new Map(products.map((p) => [p.id, p]));
  const expandById = new Map<string, ExpandProduct>(
    products.map((p) => [p.id, { id: p.id, sku: p.sku, category: p.category, kind: p.kind, salePriceGel: p.salePriceGel }]),
  );
  const inLiveOffers = new Set<string>();
  for (const [offerId, parts] of currentContents) {
    const offer = byId.get(offerId);
    if (!offer || !offer.isActive || offer.archived) continue;
    for (const part of parts) inLiveOffers.add(part.productId);
  }
  return { products: [...products], byId, expand: { byId: expandById, currentContents }, inLiveOffers };
}

/** Every product, items and offers, active or not. Cached per request; treat it as read-only. */
export const loadCatalog = cache(async (): Promise<DashCatalog> => {
  const { prisma } = await import("@/lib/db");
  const rows = await prisma.product.findMany({
    orderBy: { sku: "asc" },
    select: {
      id: true,
      sku: true,
      name: true,
      nameKa: true,
      category: true,
      kind: true,
      isActive: true,
      archivedAt: true,
      salePriceGel: true,
      stockQty: true,
    },
  });
  const products: DashProduct[] = rows.map((r) => {
    const expandShape = { id: r.id, sku: r.sku, category: r.category, kind: r.kind, salePriceGel: Number(r.salePriceGel) };
    return {
      id: r.id,
      sku: r.sku,
      name: r.name,
      nameKa: r.nameKa,
      category: r.category,
      kind: r.kind,
      isBundle: isBundleKind(r.kind),
      isActive: r.isActive,
      archived: r.archivedAt != null,
      salePriceGel: expandShape.salePriceGel,
      // An offer's own column is always 0 (stock lives on its contents); never sum it.
      stockQty: isBundleKind(r.kind) ? 0 : r.stockQty,
      isCamera: isCameraProduct(expandShape),
    };
  });
  const contents = await loadBundleContents(
    prisma,
    products.filter((p) => p.isBundle).map((p) => p.id),
  );
  return buildCatalog(products, contents);
});
