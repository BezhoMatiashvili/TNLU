import { prisma } from "@/lib/db";
import { ITEM } from "@/lib/sales/bundles";
import type { ProductPick } from "./dto";
import { listSuppliers } from "./suppliers";

/** Everything the PO form needs to offer existing products and suppliers. */
export async function loadFormPickers(): Promise<{ suppliers: { id: string; name: string }[]; products: ProductPick[] }> {
  const [suppliers, products] = await Promise.all([
    listSuppliers({ activeOnly: true }),
    prisma.product.findMany({
      // Items only — an offer is never purchased, its contents are. An item that is off sale
      // on its own but still inside a live offer (the microSD card) is restocked like any
      // other, so it stays pickable.
      where: {
        kind: ITEM,
        OR: [{ isActive: true }, { partOfBundles: { some: { bundle: { isActive: true } } } }],
      },
      orderBy: { name: "asc" },
      select: { id: true, sku: true, name: true, category: true, salePriceGel: true, stockQty: true },
    }),
  ]);
  return {
    suppliers: suppliers.map((s) => ({ id: s.id, name: s.name })),
    products: products.map((p) => ({ ...p, salePriceGel: Number(p.salePriceGel) })),
  };
}
