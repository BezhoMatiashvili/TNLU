import Link from "next/link";
import { notFound } from "next/navigation";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, CellMeta } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";
import { PageHeader } from "@/components/ui/page-header";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { OrderStatusActions } from "@/components/order-status-actions";
import { OrderDeleteButton } from "@/components/order-delete-button";
import { WestoreCard, loadWestoreCard } from "@/components/westore/westore-card";
import { formatNumber, timeAgo } from "@/lib/analytics/format";
import { isUuid } from "@/lib/inventory/images";
import { getOrder } from "@/lib/sales/orders";
import { priceBanner } from "@/lib/sales/ownerTerms";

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
  // While Westore has the parcel (or a send is in flight) the order can't change here: the
  // server refuses edits, cancels and deletes, so the buttons aren't offered either.
  const westore = await loadWestoreCard(order);
  const locked = westore.locked;
  const canEdit = order.status === "pending" && !locked;
  const canDelete = (order.status === "cancelled" || order.status === "lost") && !locked;
  // The bot flags an order whose price a person should look at before the parcel goes (lib/sales/ownerTerms.ts): the
  // owner named another amount or a gift in the chat and the total is the catalog's, or a price was booked below the
  // catalog on his word. The total is what the courier collects and the notes are far down the page, so it is said here.
  // Which sentence heads the lines is decided there too (priceBanner), where a test pins it.
  const banner = canEdit ? priceBanner(order.notes) : null;
  const chatHref = order.conversationId && !order.conversationId.startsWith("web:") ? `/conversations/${order.conversationId}` : null;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/orders", label: "Orders" }}
        title={`Order #${order.orderNumber}`}
        badges={<Badge variant={STATUS_VARIANT[order.status] ?? "neutral"}>{order.status}</Badge>}
        description={
          <>
            {order.source} · {order.channel} · booked {timeAgo(new Date(order.createdAt))}
          </>
        }
      />

      {/* Thumb-sized and sharing the width on phones; the compact row from sm up. */}
      <div className="flex flex-wrap items-center gap-2">
        <OrderStatusActions
          orderId={order.id}
          status={order.status}
          size="md"
          locked={locked}
          className="w-full sm:w-auto"
        />
        {canEdit && (
          <Link href={`/orders/${order.id}/edit`} className={cn(BTN_SECONDARY, "flex-1 sm:flex-none")}>
            Edit
          </Link>
        )}
        {canDelete && <OrderDeleteButton orderId={order.id} className="flex-1 sm:flex-none" />}
      </div>

      {banner && (
        <div role="status" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/5 p-3 text-sm">
          <Icon name="alertCircle" className="mt-0.5 shrink-0 text-warning" />
          <div className="grid min-w-0 gap-1">
            <p>
              <span className="font-medium">Check the price before sending.</span>{" "}
              {banner.kind === "wrong_total"
                ? "You named another amount or a gift in this chat; this total may not be what the customer was promised. Check the chat, then correct the order or the cash to collect."
                : "This order was booked below the catalog price on what you wrote in the chat. Check that it is what you arranged."}
            </p>
            {banner.lines.map((line) => (
              <p key={line} className="wrap-anywhere text-xs text-foreground-muted">
                {line}
              </p>
            ))}
            {chatHref && (
              <Link href={chatHref} className={FIELD_LINK}>
                Open the chat
              </Link>
            )}
          </div>
        </div>
      )}

      <WestoreCard data={westore} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Customer</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2 text-sm">
            <Field label="Name" value={order.customerName ?? "—"} />
            <Field
              label="Phone"
              value={order.customerPhone ?? "—"}
              href={order.customerPhone ? `tel:${order.customerPhone.replace(/\s+/g, "")}` : undefined}
            />
            <Field label="Address" value={order.deliveryAddress ?? "—"} />
            <Field
              label="Conversation"
              value={order.conversationId ?? "—"}
              mono
              href={
                order.conversationId && !order.conversationId.startsWith("web:")
                  ? `/conversations/${order.conversationId}`
                  : undefined
              }
            />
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
                    <Th hideBelow="sm" className="text-right">
                      Unit
                    </Th>
                    <Th className="text-right">Line</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {order.items.map((item) => (
                    <Tr key={item.id}>
                      <Td>
                        <div className="font-medium">{item.name}</div>
                        <div className="font-mono text-xs text-foreground-muted">{item.sku}</div>
                        <CellMeta below="sm">{formatGel(item.unitPriceGel)} each</CellMeta>
                      </Td>
                      <Td numeric>{item.quantity}</Td>
                      <Td numeric hideBelow="sm">
                        {formatGel(item.unitPriceGel)}
                      </Td>
                      <Td numeric>{formatGel(item.unitPriceGel * item.quantity)}</Td>
                    </Tr>
                  ))}
                  <Tr>
                    <Td className="font-medium">Total</Td>
                    <Td />
                    <Td hideBelow="sm" />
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

// -my-2 + min-h-10: a thumb-sized tap target (to call, or open the chat) that adds no visual height.
const FIELD_LINK =
  "-my-2 inline-flex min-h-10 items-center text-accent hover:underline sm:my-0 sm:min-h-0";

function Field({ label, value, mono, href }: { label: string; value: string; mono?: boolean; href?: string }) {
  return (
    <div>
      <p className="text-xs text-foreground-muted">{label}</p>
      {/* wrap-anywhere: a pasted maps URL or a web: conversation id must not widen the page. */}
      <p className={cn("wrap-anywhere", mono && "font-mono text-xs")}>
        {href?.startsWith("/") ? (
          <Link href={href} className={FIELD_LINK}>
            {value}
          </Link>
        ) : href ? (
          <a href={href} className={FIELD_LINK}>
            {value}
          </a>
        ) : (
          value
        )}
      </p>
    </div>
  );
}
