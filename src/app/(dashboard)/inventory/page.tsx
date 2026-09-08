import Image from "next/image";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { ProductRowActions } from "@/components/inventory/product-row-actions";
import { formatNumber } from "@/lib/analytics/format";
import { getInventoryStats, listProducts } from "@/lib/inventory/products";
import { cn } from "@/lib/utils";

const PAGE_SIZE = 50;

function formatGel(amount: number): string {
  return `${formatNumber(Math.round(amount * 100) / 100)} ₾`;
}

function stockVariant(stockQty: number): "critical" | "warning" | "success" {
  if (stockQty <= 0) return "critical";
  if (stockQty <= 3) return "warning";
  return "success";
}

function buildHref(q: string, page: number): string {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/inventory?${query}` : "/inventory";
}

export default async function InventoryPage(props: PageProps<"/inventory">) {
  const searchParams = await props.searchParams;
  const qParam = Array.isArray(searchParams.q) ? searchParams.q[0] : searchParams.q;
  const q = (qParam ?? "").trim();
  const pageParam = Array.isArray(searchParams.page) ? searchParams.page[0] : searchParams.page;
  const page = Math.max(1, Math.trunc(Number(pageParam)) || 1);

  const [{ products, totalCount }, stats] = await Promise.all([
    listProducts({ q, page, pageSize: PAGE_SIZE }),
    getInventoryStats(),
  ]);

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const rangeStart = totalCount === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeEnd = Math.min(page * PAGE_SIZE, totalCount);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Inventory</h1>
          <p className="text-sm text-foreground-muted">
            The catalog the bot sells from: names, prices, photos and stock. Active products
            are quoted to customers exactly as listed here; the first photo is what the bot
            sends when someone asks to see a product.
          </p>
        </div>
        <Link
          href="/inventory/new"
          className="shrink-0 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground"
        >
          Add product
        </Link>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Products" value={formatNumber(stats.total)} caption={`${formatNumber(stats.active)} active`} />
        <StatTile
          label="Out of stock"
          value={formatNumber(stats.outOfStock)}
          caption="active products at 0 or below — the bot says these are unavailable"
        />
        <StatTile
          label="Stock value"
          value={formatGel(stats.stockValueGel)}
          caption="units in stock × sale price, active products"
        />
        <StatTile
          label="Showing"
          value={`${formatNumber(rangeStart)}–${formatNumber(rangeEnd)}`}
          caption={q ? `of ${formatNumber(totalCount)} matching “${q}”` : `of ${formatNumber(totalCount)} products`}
        />
      </div>

      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Products</CardTitle>
          <form method="get" action="/inventory" className="flex items-center gap-2">
            <input
              type="search"
              name="q"
              defaultValue={q}
              placeholder="Search name, SKU, category or alias…"
              className="w-64 rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus:border-accent"
            />
            <button
              type="submit"
              className="rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-border/40"
            >
              Search
            </button>
            {q && (
              <Link href="/inventory" className="text-xs text-accent hover:underline">
                Clear
              </Link>
            )}
          </form>
        </CardHeader>
        <CardContent>
          {products.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              {q
                ? `Nothing matches “${q}”. Try a SKU, a category, or one of the aliases customers use.`
                : "No products yet. Add your first product with its price, a few photos and the units you have on the shelf — the bot starts quoting it immediately."}
            </p>
          ) : (
            <>
              <Table>
                <Thead>
                  <Tr>
                    <Th>Photo</Th>
                    <Th>Product</Th>
                    <Th>SKU</Th>
                    <Th>Category</Th>
                    <Th className="text-right">Price</Th>
                    <Th className="text-right">Stock</Th>
                    <Th className="text-right">Photos</Th>
                    <Th>Status</Th>
                    <Th className="text-right">Updated</Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {products.map((product) => (
                    <Tr key={product.id}>
                      <Td>
                        {product.primaryImage ? (
                          <Image
                            src={`/api/product-images/${product.primaryImage.id}?v=thumb`}
                            alt=""
                            width={product.primaryImage.width}
                            height={product.primaryImage.height}
                            unoptimized
                            className="h-10 w-10 rounded-md border border-border object-cover"
                          />
                        ) : (
                          <div className="flex h-10 w-10 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-foreground-muted">
                            none
                          </div>
                        )}
                      </Td>
                      <Td>
                        <Link
                          href={`/inventory/${product.id}`}
                          className="font-medium text-accent hover:underline"
                        >
                          {product.name}
                        </Link>
                        {product.nameKa && (
                          <p className="text-xs text-foreground-muted">{product.nameKa}</p>
                        )}
                      </Td>
                      <Td mono>{product.sku}</Td>
                      <Td className="text-foreground-muted">{product.category ?? "—"}</Td>
                      <Td numeric>{formatGel(product.salePriceGel)}</Td>
                      <Td numeric>
                        <Badge variant={stockVariant(product.stockQty)}>{formatNumber(product.stockQty)}</Badge>
                      </Td>
                      <Td numeric>{product.imageCount}</Td>
                      <Td>
                        <Badge variant={product.isActive ? "success" : "neutral"}>
                          {product.isActive ? "Active" : "Inactive"}
                        </Badge>
                      </Td>
                      <Td numeric>{product.updatedAt.toLocaleDateString()}</Td>
                      <Td>
                        <ProductRowActions
                          productId={product.id}
                          isActive={product.isActive}
                          canDelete={product.canDelete}
                        />
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
              {totalPages > 1 && (
                <div className="mt-3 flex items-center justify-between text-xs text-foreground-muted">
                  <span>
                    Showing {formatNumber(rangeStart)}–{formatNumber(rangeEnd)} of {formatNumber(totalCount)}
                  </span>
                  <div className="flex items-center gap-2">
                    <Link
                      href={buildHref(q, Math.max(1, page - 1))}
                      aria-disabled={page <= 1}
                      className={cn(
                        "rounded px-2 py-1 font-medium",
                        page <= 1 ? "pointer-events-none opacity-40" : "text-accent hover:bg-border/40 hover:text-foreground",
                      )}
                    >
                      ← Prev
                    </Link>
                    <span>
                      Page {page} of {totalPages}
                    </span>
                    <Link
                      href={buildHref(q, Math.min(totalPages, page + 1))}
                      aria-disabled={page >= totalPages}
                      className={cn(
                        "rounded px-2 py-1 font-medium",
                        page >= totalPages
                          ? "pointer-events-none opacity-40"
                          : "text-accent hover:bg-border/40 hover:text-foreground",
                      )}
                    >
                      Next →
                    </Link>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
