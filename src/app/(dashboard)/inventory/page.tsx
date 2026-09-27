import Image from "next/image";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { BTN_PRIMARY, BTN_SECONDARY } from "@/components/ui/styles";
import { ProductRowActions } from "@/components/inventory/product-row-actions";
import { formatNumber } from "@/lib/analytics/format";
import { getInventoryStats, listProducts, type ProductSummary } from "@/lib/inventory/products";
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

/** The 40px primary-photo thumbnail, shared by the phone list and the table. */
function Thumbnail({ image }: { image: ProductSummary["primaryImage"] }) {
  return image ? (
    <Image
      src={`/api/product-images/${image.id}?v=thumb`}
      alt=""
      width={image.width}
      height={image.height}
      unoptimized
      className="h-10 w-10 rounded-md border border-border object-cover"
    />
  ) : (
    <div className="flex h-10 w-10 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-foreground-muted">
      none
    </div>
  );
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
      <PageHeader
        title="Inventory"
        description={
          <>
            The catalog the bot sells from: names, prices, photos and stock. Active products
            are quoted to customers exactly as listed here; the first photo is what the bot
            sends when someone asks to see a product.
          </>
        }
        actions={
          <Link href="/inventory/new" className={BTN_PRIMARY}>
            <Icon name="plus" />
            Add product
          </Link>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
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
        {/* wrap-anywhere: the caption echoes the search term, which can be one unbroken string. */}
        <StatTile
          className="wrap-anywhere"
          label="Showing"
          value={`${formatNumber(rangeStart)}–${formatNumber(rangeEnd)}`}
          caption={q ? `of ${formatNumber(totalCount)} matching “${q}”` : `of ${formatNumber(totalCount)} products`}
        />
      </div>

      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Products</CardTitle>
          {/* Full width under the title on phones, where a fixed-width field panned the page. */}
          <form method="get" action="/inventory" className="flex w-full items-center gap-2 sm:w-auto">
            {/* Aliases match exactly, so autocorrect "fixing" Latin-letter Georgian breaks the search. */}
            <input
              type="search"
              name="q"
              defaultValue={q}
              aria-label="Search products"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Search name, SKU, category or alias…"
              className="min-h-10 min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus:border-accent sm:min-h-0 sm:w-64 sm:flex-none"
            />
            <button type="submit" className={cn(BTN_SECONDARY, "hover:bg-border/40")}>
              Search
            </button>
            {q && (
              <Link
                href="/inventory"
                className="inline-flex min-h-10 items-center px-1 text-sm text-accent hover:underline sm:min-h-0 sm:px-0 sm:text-xs"
              >
                Clear
              </Link>
            )}
          </form>
        </CardHeader>
        <CardContent>
          {products.length === 0 ? (
            <p className="text-sm text-foreground-muted wrap-anywhere">
              {q
                ? `Nothing matches “${q}”. Try a SKU, a category, or one of the aliases customers use.`
                : "No products yet. Add your first product with its price, a few photos and the units you have on the shelf — the bot starts quoting it immediately."}
            </p>
          ) : (
            <>
              {/* Row actions (activate, delete) stay on the md+ table; on phones the whole row opens
                  the product, whose page has all of them. */}
              <MobileList>
                {products.map((product) => (
                  <MobileListItem
                    key={product.id}
                    href={`/inventory/${product.id}`}
                    leading={<Thumbnail image={product.primaryImage} />}
                    title={product.name}
                    titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                    trailing={
                      <div className="flex flex-col items-end gap-1">
                        <Badge variant={stockVariant(product.stockQty)}>
                          {formatNumber(product.stockQty)} in stock
                        </Badge>
                        {!product.isActive && <Badge variant="neutral">Inactive</Badge>}
                      </div>
                    }
                  >
                    {product.nameKa && <p className="truncate">{product.nameKa}</p>}
                    <p className="truncate">
                      <span className="tabular-nums">{formatGel(product.salePriceGel)}</span> ·{" "}
                      <span className="font-mono text-xs">{product.sku}</span>
                    </p>
                  </MobileListItem>
                ))}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>Photo</Th>
                    <Th>Product</Th>
                    <Th>SKU</Th>
                    <Th hideBelow="lg">Category</Th>
                    <Th className="text-right">Price</Th>
                    <Th className="text-right">Stock</Th>
                    <Th hideBelow="lg" className="text-right">Photos</Th>
                    <Th>Status</Th>
                    <Th hideBelow="lg" className="text-right">Updated</Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {products.map((product) => (
                    <Tr key={product.id}>
                      <Td>
                        <Thumbnail image={product.primaryImage} />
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
                      <Td hideBelow="lg" className="text-foreground-muted">{product.category ?? "—"}</Td>
                      <Td numeric>{formatGel(product.salePriceGel)}</Td>
                      <Td numeric>
                        <Badge variant={stockVariant(product.stockQty)}>{formatNumber(product.stockQty)}</Badge>
                      </Td>
                      <Td numeric hideBelow="lg">{product.imageCount}</Td>
                      <Td>
                        <Badge variant={product.isActive ? "success" : "neutral"}>
                          {product.isActive ? "Active" : "Inactive"}
                        </Badge>
                      </Td>
                      <Td numeric hideBelow="lg">{product.updatedAt.toLocaleDateString()}</Td>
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
                <div className="mt-3 flex items-center justify-between text-sm text-foreground-muted sm:text-xs">
                  {/* Phones drop the range (the Showing tile has it) so the bar keeps to one line. */}
                  <span className="hidden sm:inline">
                    Showing {formatNumber(rangeStart)}–{formatNumber(rangeEnd)} of {formatNumber(totalCount)}
                  </span>
                  <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-start">
                    <Link
                      href={buildHref(q, Math.max(1, page - 1))}
                      aria-disabled={page <= 1}
                      className={cn(
                        "inline-flex min-h-10 items-center rounded px-3 font-medium sm:min-h-0 sm:px-2 sm:py-1",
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
                        "inline-flex min-h-10 items-center rounded px-3 font-medium sm:min-h-0 sm:px-2 sm:py-1",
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
