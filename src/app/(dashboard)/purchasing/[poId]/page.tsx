import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, CellMeta } from "@/components/ui/table";
import { PageHeader } from "@/components/ui/page-header";
import { PoStatusBadge } from "@/components/purchasing/po-status-badge";
import { PoActions } from "@/components/purchasing/po-actions";
import { PoNotesForm } from "@/components/purchasing/po-notes-form";
import { getPurchaseOrder } from "@/lib/purchasing/orders";
import { formatDate, formatGel, formatGel4 } from "@/lib/purchasing/format";

export default async function PurchaseOrderDetailPage(props: PageProps<"/purchasing/[poId]">) {
  const { poId } = await props.params;
  const order = await getPurchaseOrder(poId);
  if (!order) notFound();

  const movements = await prisma.stockMovement.findMany({
    where: { refType: "purchase_order", refId: poId },
    include: { product: { select: { sku: true, name: true } } },
    orderBy: { createdAt: "asc" },
  });

  const units = order.items.reduce((n, item) => n + item.quantity, 0);
  const extras = order.shippingCostGel + order.customsCostGel + order.otherCostGel;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/purchasing", label: "All purchase orders" }}
        title={`Purchase order #${order.poNumber}`}
        badges={<PoStatusBadge status={order.status} />}
        description={
          <>
            {order.supplierName ?? "No supplier"} · {units} unit{units === 1 ? "" : "s"} across {order.items.length}{" "}
            product{order.items.length === 1 ? "" : "s"}
          </>
        }
      />

      <PoActions order={order} />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-3 text-sm">
            <Field label="Ordered on" value={formatDate(order.orderedAt)} />
            <Field label="Expected arrival" value={formatDate(order.expectedAt)} />
            <Field label="Received on" value={formatDate(order.receivedAt)} />
            <Field label="Cancelled on" value={formatDate(order.cancelledAt)} />
            <Field label="Tracking number" value={order.trackingNumber ?? "—"} mono />
            <Field label="Supplier invoice #" value={order.invoiceNumber ?? "—"} mono />
            <Field label="Created" value={formatDate(order.createdAt)} />
            <Field label="Last updated" value={formatDate(order.updatedAt)} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Cost breakdown</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-y-1 text-sm">
            <span className="text-foreground-muted">Goods</span>
            <span className="text-right font-mono tabular-nums">{formatGel(order.goodsTotalGel)}</span>
            <span className="text-foreground-muted">Shipping</span>
            <span className="text-right font-mono tabular-nums">{formatGel(order.shippingCostGel)}</span>
            <span className="text-foreground-muted">Customs / duties</span>
            <span className="text-right font-mono tabular-nums">{formatGel(order.customsCostGel)}</span>
            <span className="text-foreground-muted">Other</span>
            <span className="text-right font-mono tabular-nums">{formatGel(order.otherCostGel)}</span>
            <span className="mt-1 border-t border-border pt-1 font-medium">Landed total</span>
            <span className="mt-1 border-t border-border pt-1 text-right font-mono font-medium tabular-nums">
              {formatGel(order.landedTotalGel)}
            </span>
            <span className="text-xs text-foreground-muted">Extras per unit (avg)</span>
            <span className="text-right font-mono text-xs tabular-nums text-foreground-muted">
              {units > 0 ? formatGel(extras / units) : "—"}
            </span>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Items</CardTitle>
        </CardHeader>
        <CardContent>
          {order.items.length === 0 ? (
            <p className="text-sm text-foreground-muted">No lines. Edit the order to add what was bought.</p>
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th hideBelow="md">SKU</Th>
                  <Th>Product</Th>
                  <Th hideBelow="md">Type</Th>
                  <Th hideBelow="md" className="text-right">Qty</Th>
                  <Th hideBelow="md" className="text-right">Unit cost</Th>
                  <Th className="text-right">Line total</Th>
                  <Th hideBelow="md" className="text-right">Allocated</Th>
                  <Th className="text-right">Landed / unit</Th>
                </Tr>
              </Thead>
              <Tbody>
                {order.items.map((item) => (
                  <Tr key={item.id}>
                    <Td mono hideBelow="md">
                      {item.sku}
                    </Td>
                    <Td>
                      {/* Phones only: in a squeezed md+ table "anywhere" would split names mid-word. */}
                      <div className="max-md:wrap-anywhere">{item.name}</div>
                      {/* Qty rides along with the unit cost here: a fourth column leaves a phone's
                          product column too narrow for its own name. */}
                      <CellMeta>
                        <span className="font-mono wrap-anywhere">{item.sku}</span>
                        {item.category && <span>· {item.category}</span>}
                      </CellMeta>
                      <CellMeta>
                        {item.quantity} × {formatGel(item.unitCostGel)}
                      </CellMeta>
                    </Td>
                    <Td hideBelow="md">{item.category ?? "—"}</Td>
                    <Td numeric mono hideBelow="md">
                      {item.quantity}
                    </Td>
                    <Td numeric mono hideBelow="md">
                      {formatGel(item.unitCostGel)}
                    </Td>
                    <Td numeric mono>{formatGel(item.lineTotalGel)}</Td>
                    <Td numeric mono hideBelow="md">
                      {formatGel(item.allocatedCostGel)}
                    </Td>
                    <Td numeric mono>{formatGel4(item.landedUnitCostGel)}</Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Stock ledger for this order</CardTitle>
          </CardHeader>
          <CardContent>
            {movements.length === 0 ? (
              <p className="text-sm text-foreground-muted">
                Nothing has been added to stock yet. Marking the order received writes one ledger row per line.
              </p>
            ) : (
              <Table>
                <Thead>
                  <Tr>
                    <Th hideBelow="sm">When</Th>
                    <Th>Product</Th>
                    <Th className="text-right">Δ</Th>
                    <Th className="text-right">Stock after</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {movements.map((m) => (
                    <Tr key={m.id}>
                      <Td hideBelow="sm" className="text-xs">
                        {m.createdAt.toLocaleString()}
                      </Td>
                      <Td>
                        <span className="font-mono text-xs">{m.product.sku}</span> {m.product.name}
                        <CellMeta below="sm">{m.createdAt.toLocaleString()}</CellMeta>
                      </Td>
                      <Td numeric mono className="text-success">
                        +{m.delta}
                      </Td>
                      <Td numeric mono>{m.balanceAfter}</Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Notes</CardTitle>
          </CardHeader>
          <CardContent>
            <PoNotesForm orderId={order.id} initialNotes={order.notes} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-foreground-muted">{label}</p>
      {/* break-all: a tracking or invoice number is one long unbreakable string and must wrap
          inside its half of the card rather than widen the page. */}
      <p className={mono ? "font-mono text-xs break-all" : undefined}>{value}</p>
    </div>
  );
}
