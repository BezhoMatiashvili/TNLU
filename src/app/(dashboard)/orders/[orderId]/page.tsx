import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { OrderStatusActions } from "@/components/order-status-actions";
import { OrderDeleteButton } from "@/components/order-delete-button";
import { formatNumber, timeAgo } from "@/lib/analytics/format";
import { isUuid } from "@/lib/inventory/images";
import { getOrder } from "@/lib/sales/orders";

const STATUS_VARIANT: Record<string, "success" | "warning" | "critical" | "neutral"> = {
  delivered: "success",
  pending: "warning",
  cancelled: "critical",
  lost: "critical",
};

function formatGel(amount: number): string {
  return `${formatNumber(Math.round(amount * 100) / 100)} ₾`;
}

export default async function OrderDetailPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const order = isUuid(orderId) ? await getOrder(orderId) : null;
  if (!order) notFound();

  const missing = [
    order.customerName ? null : "name",
    order.customerPhone ? null : "phone",
    order.deliveryAddress ? null : "address",
  ].filter(Boolean);
  const canEdit = order.status === "pending";
  const canDelete = order.status === "cancelled" || order.status === "lost";

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/orders" className="text-xs text-accent hover:underline">
          ← Orders
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold">Order #{order.orderNumber}</h1>
          <Badge variant={STATUS_VARIANT[order.status] ?? "neutral"}>{order.status}</Badge>
        </div>
        <p className="text-sm text-foreground-muted">
          {order.source} · {order.channel} · booked {timeAgo(new Date(order.createdAt))}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <OrderStatusActions orderId={order.id} status={order.status} />
        {canEdit && (
          <Link
            href={`/orders/${order.id}/edit`}
            className="rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium"
          >
            Edit
          </Link>
        )}
        {canDelete && <OrderDeleteButton orderId={order.id} />}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Customer</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2 text-sm">
            <Field label="Name" value={order.customerName ?? "—"} />
            <Field label="Phone" value={order.customerPhone ?? "—"} />
            <Field label="Address" value={order.deliveryAddress ?? "—"} />
            <Field label="Conversation" value={order.conversationId ?? "—"} mono />
            <Field label="Notes" value={order.notes ?? "—"} />
            {missing.length > 0 && order.status === "pending" && (
              <Badge variant="warning">missing {missing.join(", ")}</Badge>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Items</CardTitle>
          </CardHeader>
          <CardContent>
            {order.items.length === 0 ? (
              <p className="text-sm text-foreground-muted">No lines.</p>
            ) : (
              <Table>
                <Thead>
                  <Tr>
                    <Th>Product</Th>
                    <Th className="text-right">Qty</Th>
                    <Th className="text-right">Unit</Th>
                    <Th className="text-right">Line</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {order.items.map((item) => (
                    <Tr key={item.id}>
                      <Td>
                        <div className="font-medium">{item.name}</div>
                        <div className="font-mono text-xs text-foreground-muted">{item.sku}</div>
                      </Td>
                      <Td numeric>{item.quantity}</Td>
                      <Td numeric>{formatGel(item.unitPriceGel)}</Td>
                      <Td numeric>{formatGel(item.unitPriceGel * item.quantity)}</Td>
                    </Tr>
                  ))}
                  <Tr>
                    <Td className="font-medium">Total</Td>
                    <Td />
                    <Td />
                    <Td numeric className="font-medium">
                      {formatGel(order.totalGel)}
                    </Td>
                  </Tr>
                </Tbody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <p className="text-xs text-foreground-muted">{label}</p>
      <p className={mono ? "font-mono text-xs" : undefined}>{value}</p>
    </div>
  );
}
