import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, CellMeta } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { ProductForm } from "@/components/inventory/product-form";
import { ProductImagesManager } from "@/components/inventory/product-images-manager";
import { ProductStatusActions } from "@/components/inventory/product-status-actions";
import { StockPanel } from "@/components/inventory/stock-panel";
import { formatNumber, timeAgo } from "@/lib/analytics/format";
import { isUuid, MAX_IMAGES_PER_PRODUCT } from "@/lib/inventory/images";
import { getProductDetail } from "@/lib/inventory/products";

const REASON_LABEL: Record<string, string> = {
  sale: "Sale",
  cancel_restore: "Order cancelled",
  purchase: "Purchase received",
  adjustment: "Adjustment",
  initial_count: "Counted",
};

export default async function ProductDetailPage(props: PageProps<"/inventory/[productId]">) {
  const { productId } = await props.params;
  const product = isUuid(productId) ? await getProductDetail(productId) : null;
  if (!product) notFound();

  const stockVariant = product.stockQty <= 0 ? "critical" : product.stockQty <= 3 ? "warning" : "success";

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/inventory", label: "Inventory" }}
        title={product.name}
        badges={
          <>
            {/* Badges never wrap, so a long SKU truncates inside the row instead of widening the page. */}
            <Badge className="max-w-full font-mono">
              <span className="truncate">{product.sku}</span>
            </Badge>
            <Badge variant={product.isActive ? "success" : "neutral"}>{product.isActive ? "Active" : "Inactive"}</Badge>
            <Badge variant={stockVariant}>{formatNumber(product.stockQty)} in stock</Badge>
          </>
        }
        description={
          <>
            {product.nameKa ? `${product.nameKa} · ` : ""}
            {formatNumber(product.salePriceGel)} ₾ · updated {timeAgo(product.updatedAt)}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent>
            <ProductForm
              mode="edit"
              initial={{
                id: product.id,
                sku: product.sku,
                name: product.name,
                nameKa: product.nameKa ?? "",
                category: product.category ?? "",
                description: product.description ?? "",
                salePriceGel: String(product.salePriceGel),
                aliases: product.aliases.join("\n"),
                isActive: product.isActive,
              }}
            />
          </CardContent>
        </Card>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Photos</CardTitle>
            </CardHeader>
            <CardContent>
              <ProductImagesManager
                productId={product.id}
                images={product.images.map((image) => ({
                  id: image.id,
                  width: image.width,
                  height: image.height,
                  sizeBytes: image.sizeBytes,
                  sortOrder: image.sortOrder,
                }))}
                maxImages={MAX_IMAGES_PER_PRODUCT}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Stock</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <StockPanel sku={product.sku} stockQty={product.stockQty} />
              {product.stockMovements.length === 0 ? (
                <p className="text-sm text-foreground-muted">
                  No stock movements yet. Enter a count above and it becomes the first ledger entry.
                </p>
              ) : (
                <Table>
                  <Thead>
                    <Tr>
                      <Th>When</Th>
                      <Th hideBelow="sm">Reason</Th>
                      <Th className="text-right">Change</Th>
                      <Th className="text-right">After</Th>
                      <Th hideBelow="sm">By</Th>
                      <Th hideBelow="sm">Note</Th>
                    </Tr>
                  </Thead>
                  <Tbody>
                    {product.stockMovements.map((movement) => {
                      const reason = REASON_LABEL[movement.reason] ?? movement.reason;
                      return (
                        <Tr key={movement.id}>
                          {/* nowrap sits on the time spans, not the cell: it is inherited, and the
                              phone-only note below must still wrap. */}
                          <Td className="text-foreground-muted">
                            <span className="whitespace-nowrap sm:hidden">{timeAgo(movement.createdAt)}</span>
                            <span className="hidden whitespace-nowrap sm:inline">
                              {movement.createdAt.toLocaleString()}
                            </span>
                            <CellMeta below="sm">
                              <span>{reason}</span>
                              {movement.note && <span className="wrap-anywhere">{movement.note}</span>}
                            </CellMeta>
                          </Td>
                          <Td hideBelow="sm">{reason}</Td>
                          <Td numeric className={movement.delta < 0 ? "text-critical" : "text-success-text"}>
                            {movement.delta > 0 ? `+${movement.delta}` : movement.delta}
                          </Td>
                          <Td numeric>{movement.balanceAfter}</Td>
                          <Td mono hideBelow="sm">
                            {movement.actor}
                          </Td>
                          {/* Truncated on an inner div: table cells ignore max-width, so a long note
                              on the cell itself would widen the whole table. */}
                          <Td hideBelow="sm" className="text-foreground-muted">
                            <div className="max-w-40 truncate" title={movement.note ?? undefined}>
                              {movement.note ?? "—"}
                            </div>
                          </Td>
                        </Tr>
                      );
                    })}
                  </Tbody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Availability</CardTitle>
            </CardHeader>
            <CardContent>
              <ProductStatusActions
                productId={product.id}
                isActive={product.isActive}
                canDelete={product.canDelete}
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
