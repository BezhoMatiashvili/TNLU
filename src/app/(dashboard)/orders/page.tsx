import { prisma } from "@/lib/db";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, CellMeta } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { BTN_PRIMARY } from "@/components/ui/styles";
import { OrderStatusActions } from "@/components/order-status-actions";
import { StockEditor } from "@/components/stock-editor";
import { WestoreBadge } from "@/components/westore/westore-badge";
import type { BadgeShipment } from "@/components/westore/westore-ui";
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
  lost: "critical",
};

/**
 * An allowlist, not "everything except cancelled". A status this page has never heard of
 * must not silently count as money booked — and there is one now: "lost" records a
 * customer who committed to something that was not on the shelf, so the demand survives
 * somewhere the business can act on it. Counting that as revenue would be a lie, and it
 * holds no stock either, so this is the same set the shelf itself follows.
 */
const BOOKED = new Set(["pending", "delivered"]);

function missingDetails(order: { customerName: string | null; customerPhone: string | null; deliveryAddress: string | null }) {
  return [
    order.customerName ? null : "name",
    order.customerPhone ? null : "phone",
    order.deliveryAddress ? null : "address",
  ].filter(Boolean);
}

type WestoreRow = { shipment: BadgeShipment; locked: boolean };

/**
 * Each listed order's newest Westore hand-over (highest generation), and whether one is live —
 * activeOrderId, the same lock the server's guards check. Badge columns only: no payload, no
 * phone. A failed read only hides the badges; the orders list must never go down with it.
 */
async function westoreByOrder(orderIds: string[]): Promise<Map<string, WestoreRow>> {
  const byOrder = new Map<string, WestoreRow>();
  if (orderIds.length === 0) return byOrder;
  try {
    const rows = await prisma.westoreShipment.findMany({
      where: { orderId: { in: orderIds } },
      orderBy: [{ generation: "desc" }, { createdAt: "desc" }],
      select: {
        orderId: true,
        state: true,
        westoreStatusId: true,
        westoreStatus: true,
        attention: true,
        activeOrderId: true,
      },
    });
    for (const row of rows) {
      const seen = byOrder.get(row.orderId);
      const locked = (seen?.locked ?? false) || row.activeOrderId !== null;
      byOrder.set(row.orderId, { shipment: seen?.shipment ?? row, locked });
    }
  } catch (err) {
    console.error("[orders] Westore badges unavailable:", err instanceof Error ? err.message : err);
  }
  return byOrder;
}

export default async function OrdersPage() {
  const [orders, products, movements, byStatus, bookedUnits] = await Promise.all([
    prisma.order.findMany({
      orderBy: { createdAt: "desc" },
      take: ORDERS_SHOWN,
      include: { items: { include: { product: { select: { name: true, sku: true } } } } },
    }),
    prisma.product.findMany({ where: { kind: "item" }, orderBy: [{ isActive: "desc" }, { name: "asc" }] }),
    prisma.stockMovement.findMany({
      orderBy: { createdAt: "desc" },
      take: MOVEMENTS_SHOWN,
      include: { product: { select: { name: true, sku: true } } },
    }),
    // The headline numbers are aggregated over the WHOLE table, not the newest
    // ORDERS_SHOWN rows the list below renders. Deriving them from that window was safe
    // only while every row in it was a real order arriving at human speed; lost sales are
    // written automatically by the classifier, so a burst of out-of-stock demand could
    // push booked orders off the end of the window and quietly shrink reported revenue.
    prisma.order.groupBy({ by: ["status"], _count: { _all: true }, _sum: { totalGel: true } }),
    prisma.orderItem.aggregate({
      where: { order: { status: { in: [...BOOKED] } } },
      _sum: { quantity: true },
    }),
  ]);

  const westore = await westoreByOrder(orders.map((order) => order.id));

  const totalsFor = (statuses: string[]) =>
    byStatus
      .filter((row) => statuses.includes(row.status))
      .reduce(
        (acc, row) => ({ count: acc.count + row._count._all, gel: acc.gel + Number(row._sum.totalGel ?? 0) }),
        { count: 0, gel: 0 },
      );

  // "Booked" counts pending and delivered only — the same rule stock itself follows, so
  // the money figure and the shelf can never tell different stories.
  const booked = totalsFor([...BOOKED]);
  const lost = totalsFor(["lost"]);
  const pendingCount = totalsFor(["pending"]).count;
  const unitsSold = bookedUnits._sum.quantity ?? 0;
  const oversold = products.filter((p) => p.stockQty < 0);
  const uncounted = products.filter((p) => p.stockQty === 0 && p.isActive);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Orders & stock"
        description={
          <>
            Every sale the bot books lands here the moment the customer commits, and takes its
            units out of stock in the same transaction. Cash on delivery — “delivered” means the
            courier collected the cash. A customer who committed to something that was out of
            stock is recorded too, as “lost”: no stock moves and it counts as no revenue, but
            the demand and their phone number are kept.
          </>
        }
        actions={
          <Link href="/orders/new" className={BTN_PRIMARY}>
            <Icon name="plus" />
            Add order
          </Link>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatTile label="Orders booked" value={formatNumber(booked.count)} caption="pending and delivered" />
        <StatTile label="Units sold" value={formatNumber(unitsSold)} />
        <StatTile label="Value booked" value={formatGel(booked.gel)} caption="not yet collected cash" />
        <StatTile
          label="Awaiting delivery"
          value={formatNumber(pendingCount)}
          caption={pendingCount > 0 ? "stock already reserved for these" : undefined}
        />
        <StatTile
          className="col-span-2 lg:col-span-1"
          label="Lost sales"
          value={formatNumber(lost.count)}
          caption={lost.count > 0 ? `${formatGel(lost.gel)} — committed, nothing in stock` : "none"}
        />
      </div>

      {lost.count > 0 && (
        <Card className="border-warning/40">
          <CardContent className="pt-5 text-sm">
            <span className="font-medium text-warning">
              {lost.count} customer{lost.count === 1 ? "" : "s"} committed to buying something you did
              not have.{" "}
            </span>
            {formatGel(lost.gel)} of demand, recorded as “lost” — no stock was reserved and none of it
            counts as revenue. Each one left a phone number: restock, call them back, then reopen the
            order here so it takes its units and becomes a real sale.
          </CardContent>
        </Card>
      )}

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
                    <Th hideBelow="sm">SKU</Th>
                    <Th hideBelow="sm" className="text-right">Price</Th>
                    <Th hideBelow="sm" className="text-right">In stock</Th>
                    <Th className="text-right">Counted</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {products.map((product) => (
                    <Tr key={product.id}>
                      <Td>
                        <Link href={`/inventory/${product.id}`} className="font-medium hover:underline">
                          {product.name}
                        </Link>
                        {/* Not on phones: one long Georgian word here is wider than the column the
                            count editor leaves, and would push the table sideways. */}
                        {product.nameKa && (
                          <span className="ml-2 hidden text-xs text-foreground-muted sm:inline">{product.nameKa}</span>
                        )}
                        {!product.isActive && (
                          <Badge variant="neutral" className="ml-2">
                            inactive
                          </Badge>
                        )}
                        <CellMeta below="sm">
                          <span className="font-mono">{product.sku}</span>
                          <span>{formatGel(Number(product.salePriceGel))}</span>
                        </CellMeta>
                      </Td>
                      <Td mono hideBelow="sm">
                        {product.sku}
                      </Td>
                      <Td numeric hideBelow="sm">
                        {formatGel(Number(product.salePriceGel))}
                      </Td>
                      <Td numeric hideBelow="sm">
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
              No orders yet. Add one by hand, or the bot records one the moment a customer
              explicitly commits to buying and has given at least two of name, phone and address.
            </p>
          ) : (
            <>
              <MobileList>
                {orders.map((order) => {
                  const missing = missingDetails(order);
                  const ws = westore.get(order.id);
                  return (
                    <MobileListItem
                      key={order.id}
                      href={`/orders/${order.id}`}
                      title={
                        <>
                          <span className="font-mono text-xs font-normal text-foreground-muted">
                            #{order.orderNumber}
                          </span>{" "}
                          {order.customerName ?? "—"}
                        </>
                      }
                      trailing={<span className="font-medium">{formatGel(Number(order.totalGel))}</span>}
                    >
                      <p className="truncate">
                        {order.items.map((item) => `${item.quantity} × ${item.product.name}`).join(", ")}
                      </p>
                      <MobileListMeta>
                        <Badge variant={STATUS_VARIANT[order.status] ?? "neutral"}>{order.status}</Badge>
                        <WestoreBadge
                          shipment={ws?.shipment ?? null}
                          orderStatus={order.status}
                          detailsComplete={missing.length === 0}
                        />
                        <span>{timeAgo(order.createdAt)}</span>
                        <span>
                          {order.source === "bot" ? "🤖 bot" : order.source} · {order.channel}
                        </span>
                        {missing.length > 0 && order.status === "pending" && (
                          <Badge variant="warning">missing {missing.join(", ")}</Badge>
                        )}
                      </MobileListMeta>
                    </MobileListItem>
                  );
                })}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>#</Th>
                    <Th>Customer</Th>
                    <Th>Items</Th>
                    <Th className="text-right">Total</Th>
                    <Th hideBelow="lg">Source</Th>
                    <Th>Status</Th>
                    <Th className="text-right">Booked</Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {orders.map((order) => {
                    const missing = missingDetails(order);
                    const ws = westore.get(order.id);
                    const locked = ws?.locked ?? false;

                    return (
                      <Tr key={order.id}>
                        <Td mono>
                          <Link href={`/orders/${order.id}`} className="text-accent hover:underline">
                            #{order.orderNumber}
                          </Link>
                        </Td>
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
                        <Td hideBelow="lg">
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
                          <div className="flex flex-col items-start gap-1">
                            <Badge variant={STATUS_VARIANT[order.status] ?? "neutral"}>{order.status}</Badge>
                            <WestoreBadge
                              shipment={ws?.shipment ?? null}
                              orderStatus={order.status}
                              detailsComplete={missing.length === 0}
                            />
                          </div>
                        </Td>
                        <Td numeric className="text-xs text-foreground-muted">
                          {timeAgo(order.createdAt)}
                        </Td>
                        <Td>
                          <div className="flex flex-col items-end gap-1">
                            {order.status === "pending" && !locked && (
                              <Link
                                href={`/orders/${order.id}/edit`}
                                className="text-xs text-accent hover:underline"
                              >
                                Edit
                              </Link>
                            )}
                            <OrderStatusActions orderId={order.id} status={order.status} locked={locked} />
                          </div>
                        </Td>
                      </Tr>
                    );
                  })}
                </Tbody>
              </Table>
            </>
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
                <li
                  key={movement.id}
                  className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={movement.delta > 0 ? "font-medium text-success" : "font-medium text-critical"}
                    >
                      {movement.delta > 0 ? `+${movement.delta}` : movement.delta}
                    </span>
                    <span className="min-w-0 truncate">{movement.product.name}</span>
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
