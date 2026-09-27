"use client";

import { useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { cn, isMoneyInput, normalizeDecimalInput } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Table, Thead, Tbody, Tr, Th, Td, STACKED } from "@/components/ui/table";
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, INPUT_SM, LABEL } from "@/components/ui/styles";
import { ORDER_CHANNELS, type OrderDto, type OrderProductPick } from "@/lib/sales/orderDto";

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
  const formId = useId();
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
    const badPrice = lines.findIndex(
      (row) => row.sku && row.unitPriceGel.trim() !== "" && !isMoneyInput(row.unitPriceGel),
    );
    if (badPrice !== -1) {
      setError(`Line ${badPrice + 1}: the unit price must be an amount like 120 or 120.50.`);
      return;
    }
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
        <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* autoComplete off throughout: these are the customer's details, and autofill would
              offer the admin's own name and phone. */}
          <div>
            <label htmlFor={`${formId}-name`} className={LABEL}>Name</label>
            <input
              id={`${formId}-name`}
              className={INPUT}
              autoComplete="off"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-phone`} className={LABEL}>Phone</label>
            <input
              id={`${formId}-phone`}
              type="tel"
              className={INPUT}
              autoComplete="off"
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-address`} className={LABEL}>Delivery address</label>
            <input
              id={`${formId}-address`}
              className={INPUT}
              autoComplete="off"
              value={deliveryAddress}
              onChange={(e) => setDeliveryAddress(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-channel`} className={LABEL}>Channel</label>
            <select
              id={`${formId}-channel`}
              className={INPUT}
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
            >
              {ORDER_CHANNELS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={`${formId}-conversation`} className={LABEL}>Conversation id (optional)</label>
            <input
              id={`${formId}-conversation`}
              className={INPUT}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={conversationId}
              onChange={(e) => setConversationId(e.target.value)}
              placeholder="Leave blank for walk-in / phone"
            />
            <p className="mt-1 text-xs text-foreground-muted">
              If this matches an open Messenger thread, the bot will see the order on the next reply.
            </p>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`${formId}-notes`} className={LABEL}>Notes</label>
            <textarea
              id={`${formId}-notes`}
              className={INPUT}
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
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
            <Table className={STACKED.table} wrapperClassName={STACKED.wrapper}>
              <Thead className={STACKED.thead}>
                <Tr>
                  <Th>Product</Th>
                  <Th className="text-right">Qty</Th>
                  <Th className="text-right">Unit price ₾</Th>
                  <Th className="text-right">Stock</Th>
                  <Th />
                </Tr>
              </Thead>
              <Tbody className={STACKED.tbody}>
                {lines.map((row) => {
                  const product = productBySku.get(row.sku);
                  const fieldId = `${formId}-${row.rowId}`;
                  return (
                    <Tr key={row.rowId} className={STACKED.tr}>
                      <Td className={cn(STACKED.td, STACKED.full)}>
                        <label htmlFor={`${fieldId}-product`} className={STACKED.label}>
                          Product
                        </label>
                        <select
                          id={`${fieldId}-product`}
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
                      <Td className={cn(STACKED.td, "md:w-24")}>
                        <label htmlFor={`${fieldId}-qty`} className={STACKED.label}>
                          Qty
                        </label>
                        <input
                          id={`${fieldId}-qty`}
                          className={INPUT_SM}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          step={1}
                          value={row.quantity}
                          onChange={(e) => patchLine(row.rowId, { quantity: e.target.value })}
                        />
                      </Td>
                      <Td className={cn(STACKED.td, "md:w-32")}>
                        <label htmlFor={`${fieldId}-price`} className={STACKED.label}>
                          Unit price ₾
                        </label>
                        <input
                          id={`${fieldId}-price`}
                          className={INPUT_SM}
                          type="text"
                          inputMode="decimal"
                          value={row.unitPriceGel}
                          placeholder={product ? String(product.salePriceGel) : ""}
                          onChange={(e) => patchLine(row.rowId, { unitPriceGel: normalizeDecimalInput(e.target.value) })}
                        />
                      </Td>
                      <Td numeric className={cn(STACKED.td, "text-foreground-muted max-md:self-center max-md:text-left")}>
                        <span className="text-xs md:hidden">In stock: </span>
                        {product ? product.stockQty : "—"}
                      </Td>
                      <Td className={cn(STACKED.td, "text-right")}>
                        {/* A 40px red ✕ on phones (hover never fires on touch); the quiet text link from md up. */}
                        <button
                          type="button"
                          aria-label="Remove line"
                          className="inline-flex size-10 items-center justify-center rounded-md border border-border text-critical active:bg-border/40 md:size-auto md:border-0 md:text-xs md:text-foreground-muted md:hover:text-critical"
                          onClick={() =>
                            setLines((rows) =>
                              rows.length <= 1 ? [emptyLine(nextRowId())] : rows.filter((r) => r.rowId !== row.rowId),
                            )
                          }
                        >
                          <Icon name="close" className="size-4 md:hidden" />
                          <span className="hidden md:inline">Remove</span>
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
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0"
              checked={allowBackorder}
              onChange={(e) => setAllowBackorder(e.target.checked)}
            />
            Allow backorder (book even if stock is short — the bot never does this)
          </label>
        </CardContent>
      </Card>

      {error && <p className="text-sm text-critical">{error}</p>}

      <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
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
