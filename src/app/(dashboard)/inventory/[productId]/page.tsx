import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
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
  const canDelete =
    product.history.orderItems === 0 &&
    product.history.stockMovements === 0 &&
    product.history.purchaseOrderItems === 0;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/inventory" className="text-xs text-accent hover:underline">
          ← Inventory
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold">{product.name}</h1>
          <Badge className="font-mono">{product.sku}</Badge>
          <Badge variant={product.isActive ? "success" : "neutral"}>{product.isActive ? "Active" : "Inactive"}</Badge>
          <Badge variant={stockVariant}>{formatNumber(product.stockQty)} in stock</Badge>
        </div>
        <p className="text-sm text-foreground-muted">
          {product.nameKa ? `${product.nameKa} · ` : ""}
          {formatNumber(product.salePriceGel)} ₾ · updated {timeAgo(product.updatedAt)}
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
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
                      <Th>Reason</Th>
                      <Th className="text-right">Change</Th>
                      <Th className="text-right">After</Th>
                      <Th>By</Th>
                      <Th>Note</Th>
                    </Tr>
                  </Thead>
                  <Tbody>
                    {product.stockMovements.map((movement) => (
                      <Tr key={movement.id}>
                        <Td className="whitespace-nowrap text-foreground-muted">{movement.createdAt.toLocaleString()}</Td>
                        <Td>{REASON_LABEL[movement.reason] ?? movement.reason}</Td>
                        <Td numeric className={movement.delta < 0 ? "text-critical" : "text-success"}>
                          {movement.delta > 0 ? `+${movement.delta}` : movement.delta}
                        </Td>
                        <Td numeric>{movement.balanceAfter}</Td>
                        <Td mono>{movement.actor}</Td>
                        <Td className="max-w-xs truncate text-foreground-muted">{movement.note ?? "—"}</Td>
                      </Tr>
                    ))}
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
              <ProductStatusActions productId={product.id} isActive={product.isActive} canDelete={canDelete} />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
