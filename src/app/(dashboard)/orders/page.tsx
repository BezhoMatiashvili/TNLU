import { prisma } from "@/lib/db";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { OrderStatusActions } from "@/components/order-status-actions";
import { StockEditor } from "@/components/stock-editor";
import { formatNumber, timeAgo } from "@/lib/analytics/format";

const ORDERS_SHOWN = 50;
const MOVEMENTS_SHOWN = 15;

function formatGel(amount: number): string {
  return `${formatNumber(Math.round(amount * 100) / 100)} ₾`;
}

const STATUS_VARIANT: Record<string, "success" | "warning" | "critical" | "neutral"> = {
  delivered: "success",
  pending: "warning",
  cancelled: "critical",
};

export default async function OrdersPage() {
  const [orders, products, movements] = await Promise.all([
    prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: ORDERS_SHOWN,
      include: { items: { include: { product: { select: { name: true, sku: true } } } } },
    }),
    prisma.product.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }] }),
    prisma.stockMovement.findMany({
      orderBy: { createdAt: "desc" },
      take: MOVEMENTS_SHOWN,
      include: { product: { select: { name: true, sku: true } } },
    }),
  ]);

  // "Booked" counts pending and delivered but not cancelled — the same rule stock
  // itself follows, so the money figure and the shelf can never tell different stories.
  const live = orders.filter((o) => o.status !== "cancelled");
  const bookedGel = live.reduce((sum, o) => sum + Number(o.totalGel), 0);
  const unitsSold = live.reduce((sum, o) => sum + o.items.reduce((n, i) => n + i.quantity, 0), 0);
  const pendingCount = orders.filter((o) => o.status === "pending").length;
  const oversold = products.filter((p) => p.stockQty < 0);
  const uncounted = products.filter((p) => p.stockQty === 0 && p.isActive);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold">Orders &amp; stock</h1>
        <p className="text-sm text-foreground-muted">
          Every sale the bot books lands here the moment the customer commits, and takes its
          units out of stock in the same transaction. Cash on delivery — “delivered” means the
          courier collected the cash.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Orders booked" value={formatNumber(live.length)} caption="excludes cancelled" />
        <StatTile label="Units sold" value={formatNumber(unitsSold)} />
        <StatTile label="Value booked" value={formatGel(bookedGel)} caption="not yet collected cash" />
        <StatTile
          label="Awaiting delivery"
          value={formatNumber(pendingCount)}
          caption={pendingCount > 0 ? "stock already reserved for these" : undefined}
        />
      </div>

      {oversold.length > 0 && (
        <Card className="border-critical/40">
          <CardContent className="pt-5 text-sm">
            <span className="font-medium text-critical">Oversold: </span>
            {oversold.map((p) => `${p.name} (${p.stockQty})`).join(", ")}. More has been promised than
            you have. Either the stock count is behind, or these orders need a delivery date the
            customer has not been given.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Stock</CardTitle>
        </CardHeader>
        <CardContent>
          {products.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No products yet. Run <code className="font-mono text-xs">npx tsx scripts/seed-products.ts</code> to
              load the catalog, then count your shelf here.
            </p>
          ) : (
            <>
              {uncounted.length > 0 && (
                <p className="mb-3 text-xs text-foreground-muted">
                  {uncounted.length} product{uncounted.length === 1 ? " has" : "s have"} a count of 0 — the
                  bot treats those as out of stock and will not offer them. Enter your real counts below.
                </p>
              )}
              <Table>
                <Thead>
                  <Tr>
                    <Th>Product</Th>
                    <Th>SKU</Th>
                    <Th className="text-right">Price</Th>
                    <Th className="text-right">In stock</Th>
                    <Th className="text-right">Counted</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {products.map((product) => (
                    <Tr key={product.id}>
                      <Td>
                        <span className="font-medium">{product.name}</span>
                        {product.nameKa && (
                          <span className="ml-2 text-xs text-foreground-muted">{product.nameKa}</span>
                        )}
                        {!product.isActive && (
                          <Badge variant="neutral" className="ml-2">
                            inactive
                          </Badge>
                        )}
                      </Td>
                      <Td mono>{product.sku}</Td>
                      <Td numeric>{formatGel(Number(product.salePriceGel))}</Td>
                      <Td numeric>
                        {product.stockQty < 0 ? (
                          <span className="font-medium text-critical">{product.stockQty}</span>
                        ) : product.stockQty === 0 ? (
                          <span className="text-foreground-muted">0</span>
                        ) : (
                          <span className="font-medium text-success">{product.stockQty}</span>
                        )}
                      </Td>
                      <Td>
                        <StockEditor sku={product.sku} stockQty={product.stockQty} />
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Orders</CardTitle>
        </CardHeader>
        <CardContent>
          {orders.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No orders yet. The bot records one the moment a customer explicitly commits to buying
              and has given at least two of name, phone and address.
            </p>
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>#</Th>
                  <Th>Customer</Th>
                  <Th>Items</Th>
                  <Th className="text-right">Total</Th>
                  <Th>Source</Th>
                  <Th>Status</Th>
                  <Th className="text-right">Booked</Th>
                  <Th className="text-right">Actions</Th>
                </Tr>
              </Thead>
              <Tbody>
                {orders.map((order) => {
                  const missing = [
                    order.customerName ? null : "name",
                    order.customerPhone ? null : "phone",
                    order.deliveryAddress ? null : "address",
                  ].filter(Boolean);

                  return (
                    <Tr key={order.id}>
                      <Td mono>#{order.orderNumber}</Td>
                      <Td>
                        <div className="font-medium">{order.customerName ?? "—"}</div>
                        <div className="text-xs text-foreground-muted">
                          {order.customerPhone ?? "no phone"}
                          {order.deliveryAddress ? ` · ${order.deliveryAddress}` : ""}
                        </div>
                        {missing.length > 0 && order.status === "pending" && (
                          <Badge variant="warning" className="mt-1">
                            missing {missing.join(", ")}
                          </Badge>
                        )}
                      </Td>
                      <Td className="max-w-xs">
                        {order.items.map((item) => (
                          <div key={item.id} className="text-xs">
                            {item.quantity} × {item.product.name}
                          </div>
                        ))}
                      </Td>
                      <Td numeric>{formatGel(Number(order.totalGel))}</Td>
                      <Td>
                        <span className="text-xs text-foreground-muted">
                          {order.source === "bot" ? "🤖 bot" : order.source} · {order.channel}
                        </span>
                        {order.conversationId && !order.conversationId.startsWith("web:") && (
                          <Link
                            href={`/conversations/${order.conversationId}`}
                            className="ml-1 text-xs text-accent hover:underline"
                          >
                            chat
                          </Link>
                        )}
                      </Td>
                      <Td>
                        <Badge variant={STATUS_VARIANT[order.status] ?? "neutral"}>{order.status}</Badge>
                      </Td>
                      <Td numeric className="text-xs text-foreground-muted">
                        {timeAgo(order.createdAt)}
                      </Td>
                      <Td>
                        <OrderStatusActions orderId={order.id} status={order.status} />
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
          <CardTitle>Stock ledger</CardTitle>
        </CardHeader>
        <CardContent>
          {movements.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              Nothing has moved yet. Every sale, cancellation, delivery of new goods and manual count
              appears here with its reason.
            </p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {movements.map((movement) => (
                <li key={movement.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="flex items-center gap-2">
                    <span
                      className={movement.delta > 0 ? "font-medium text-success" : "font-medium text-critical"}
                    >
                      {movement.delta > 0 ? `+${movement.delta}` : movement.delta}
                    </span>
                    <span>{movement.product.name}</span>
                    <Badge variant="neutral">{movement.reason.replace(/_/g, " ")}</Badge>
                  </span>
                  <span className="text-xs text-foreground-muted">
                    → {movement.balanceAfter} left · {movement.actor} · {timeAgo(movement.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
