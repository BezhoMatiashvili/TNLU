"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { ORDER_CHANNELS, type OrderDto, type OrderProductPick } from "@/lib/sales/orderDto";

const INPUT =
  "w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent";
const INPUT_SM =
  "w-full rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus:border-accent";
const LABEL = "mb-1 block text-xs font-medium text-foreground-muted";
const BTN_PRIMARY =
  "rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-60";
const BTN_SECONDARY =
  "rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium disabled:opacity-60";

type LineRow = {
  rowId: string;
  sku: string;
  quantity: string;
  unitPriceGel: string;
};

type Props = {
  mode: "create" | "edit";
  products: OrderProductPick[];
  initial?: OrderDto;
};

function emptyLine(rowId: string): LineRow {
  return { rowId, sku: "", quantity: "1", unitPriceGel: "" };
}

/**
 * Create/edit a customer order from the dashboard. Submits through recordOrder
 * (POST /api/sales/orders) so stock and the bot catalog move in the same transaction
 * as a Messenger booking.
 */
export function OrderForm({ mode, products, initial }: Props) {
  const router = useRouter();
  const seq = useRef(0);
  const nextRowId = () => `row-${++seq.current}`;

  const [customerName, setCustomerName] = useState(initial?.customerName ?? "");
  const [customerPhone, setCustomerPhone] = useState(initial?.customerPhone ?? "");
  const [deliveryAddress, setDeliveryAddress] = useState(initial?.deliveryAddress ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [channel, setChannel] = useState(initial?.channel ?? "phone");
  const [conversationId, setConversationId] = useState(initial?.conversationId ?? "");
  const [allowBackorder, setAllowBackorder] = useState(false);
  const [lines, setLines] = useState<LineRow[]>(() =>
    initial && initial.items.length > 0
      ? initial.items.map((item, i) => ({
          rowId: `initial-${i}`,
          sku: item.sku,
          quantity: String(item.quantity),
          unitPriceGel: String(item.unitPriceGel),
        }))
      : [emptyLine("row-0")],
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const productBySku = useMemo(() => new Map(products.map((p) => [p.sku, p])), [products]);

  function patchLine(rowId: string, patch: Partial<LineRow>) {
    setLines((rows) => rows.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)));
  }

  async function submit() {
    setError(null);
    const items = lines
      .filter((row) => row.sku)
      .map((row) => {
        const item: { sku: string; quantity: number; unitPriceGel?: number } = {
          sku: row.sku,
          quantity: Number(row.quantity),
        };
        if (row.unitPriceGel.trim() !== "") item.unitPriceGel = Number(row.unitPriceGel);
        return item;
      });

    setPending(true);
    try {
      const url = mode === "edit" && initial ? `/api/sales/orders/${initial.id}` : "/api/sales/orders";
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(mode === "edit" ? { action: "update" } : {}),
          items,
          customerName,
          customerPhone,
          deliveryAddress,
          notes,
          channel,
          conversationId: conversationId.trim() || null,
          allowBackorder,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; orderId?: string };
      if (!res.ok) {
        setError(data.error ?? "Could not save the order.");
        return;
      }
      const orderId = data.orderId ?? initial?.id;
      if (orderId) router.push(`/orders/${orderId}`);
      else router.push("/orders");
      router.refresh();
    } catch {
      setError("Network error.");
    } finally {
      setPending(false);
    }
  }

  const total = lines.reduce((sum, row) => {
    const product = productBySku.get(row.sku);
    const qty = Number(row.quantity) || 0;
    const price =
      row.unitPriceGel.trim() !== "" ? Number(row.unitPriceGel) : (product?.salePriceGel ?? 0);
    return sum + (Number.isFinite(price) ? price : 0) * qty;
  }, 0);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Customer</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className={LABEL}>Name</label>
            <input className={INPUT} value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
          </div>
          <div>
            <label className={LABEL}>Phone</label>
            <input className={INPUT} value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <label className={LABEL}>Delivery address</label>
            <input
              className={INPUT}
              value={deliveryAddress}
              onChange={(e) => setDeliveryAddress(e.target.value)}
            />
          </div>
          <div>
            <label className={LABEL}>Channel</label>
            <select className={INPUT} value={channel} onChange={(e) => setChannel(e.target.value)}>
              {ORDER_CHANNELS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={LABEL}>Conversation id (optional)</label>
            <input
              className={INPUT}
              value={conversationId}
              onChange={(e) => setConversationId(e.target.value)}
              placeholder="Leave blank for walk-in / phone"
            />
            <p className="mt-1 text-xs text-foreground-muted">
              If this matches an open Messenger thread, the bot will see the order on the next reply.
            </p>
          </div>
          <div className="sm:col-span-2">
            <label className={LABEL}>Notes</label>
            <textarea className={INPUT} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Items</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {products.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No active products.{" "}
              <Link href="/inventory/new" className="text-accent hover:underline">
                Add one
              </Link>{" "}
              first — the bot and this form sell from the same catalog.
            </p>
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>Product</Th>
                  <Th className="text-right">Qty</Th>
                  <Th className="text-right">Unit price ₾</Th>
                  <Th className="text-right">Stock</Th>
                  <Th />
                </Tr>
              </Thead>
              <Tbody>
                {lines.map((row) => {
                  const product = productBySku.get(row.sku);
                  return (
                    <Tr key={row.rowId}>
                      <Td>
                        <select
                          className={INPUT_SM}
                          value={row.sku}
                          onChange={(e) => {
                            const next = productBySku.get(e.target.value);
                            patchLine(row.rowId, {
                              sku: e.target.value,
                              unitPriceGel: next ? String(next.salePriceGel) : "",
                            });
                          }}
                        >
                          <option value="">Select a product…</option>
                          {products.map((product) => (
                            <option key={product.id} value={product.sku} disabled={!product.isActive && product.sku !== row.sku}>
                              {product.name} ({product.sku})
                              {!product.isActive ? " — inactive" : ""}
                            </option>
                          ))}
                        </select>
                      </Td>
                      <Td className="w-24">
                        <input
                          className={INPUT_SM}
                          type="number"
                          min={1}
                          step={1}
                          value={row.quantity}
                          onChange={(e) => patchLine(row.rowId, { quantity: e.target.value })}
                        />
                      </Td>
                      <Td className="w-32">
                        <input
                          className={INPUT_SM}
                          type="number"
                          min={0}
                          step="0.01"
                          value={row.unitPriceGel}
                          placeholder={product ? String(product.salePriceGel) : ""}
                          onChange={(e) => patchLine(row.rowId, { unitPriceGel: e.target.value })}
                        />
                      </Td>
                      <Td numeric className="text-foreground-muted">
                        {product ? product.stockQty : "—"}
                      </Td>
                      <Td className="text-right">
                        <button
                          type="button"
                          className="text-xs text-foreground-muted hover:text-critical"
                          onClick={() =>
                            setLines((rows) =>
                              rows.length <= 1 ? [emptyLine(nextRowId())] : rows.filter((r) => r.rowId !== row.rowId),
                            )
                          }
                        >
                          Remove
                        </button>
                      </Td>
                    </Tr>
                  );
                })}
              </Tbody>
            </Table>
          )}
          <div className="flex items-center justify-between">
            <button
              type="button"
              className={BTN_SECONDARY}
              onClick={() => setLines((rows) => [...rows, emptyLine(nextRowId())])}
            >
              Add line
            </button>
            <p className="text-sm font-medium tabular-nums">{total.toFixed(2)} ₾</p>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={allowBackorder}
              onChange={(e) => setAllowBackorder(e.target.checked)}
            />
            Allow backorder (book even if stock is short — the bot never does this)
          </label>
        </CardContent>
      </Card>

      {error && <p className="text-sm text-critical">{error}</p>}

      <div className="flex items-center gap-2">
        <button type="button" disabled={pending} onClick={submit} className={BTN_PRIMARY}>
          {pending ? "Saving…" : mode === "create" ? "Create order" : "Save changes"}
        </button>
        <Link href={initial ? `/orders/${initial.id}` : "/orders"} className={BTN_SECONDARY}>
          Cancel
        </Link>
      </div>
    </div>
  );
}
