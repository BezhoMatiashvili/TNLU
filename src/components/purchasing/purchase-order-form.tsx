"use client";

import { useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { cn, isMoneyInput, normalizeDecimalInput } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Table, Thead, Tbody, Tr, Th, Td, STACKED } from "@/components/ui/table";
import type { ProductPick, PurchaseOrderDto } from "@/lib/purchasing/dto";
import { computeCosting, gelToTetri, microToNumber, tetriToNumber } from "@/lib/purchasing/costing";
import { formatGel, formatGel4, toDateInputValue } from "@/lib/purchasing/format";
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, INPUT_SM, LABEL } from "./ui";

// iOS Safari collapses an empty date input to its padding and centres a picked date; hold the
// height of the other fields and keep the value left-aligned like theirs.
const DATE_INPUT = "min-h-10 [&::-webkit-date-and-time-value]:text-left";
// The existing/new product switch reads as a text link, but is thumb-sized on phones.
const MODE_TOGGLE =
  "inline-flex min-h-10 shrink-0 items-center whitespace-nowrap text-accent hover:underline sm:min-h-0";

type LineRow = {
  rowId: string;
  kind: "existing" | "new";
  productId: string;
  sku: string;
  name: string;
  category: string;
  salePriceGel: string;
  quantity: string;
  unitCostGel: string;
};

type Props = {
  mode: "create" | "edit";
  initial?: PurchaseOrderDto;
  suppliers: { id: string; name: string }[];
  products: ProductPick[];
};

function emptyLine(rowId: string): LineRow {
  return {
    rowId,
    kind: "existing",
    productId: "",
    sku: "",
    name: "",
    category: "",
    salePriceGel: "",
    quantity: "1",
    unitCostGel: "",
  };
}

/**
 * Create/edit form for a purchase order. Totals shown while typing come from the same
 * computeCosting the server runs on save, so what the user sees is what gets stored.
 * Submits JSON to /api/purchasing/orders and navigates to the saved order.
 */
export function PurchaseOrderForm({ mode, initial, suppliers, products }: Props) {
  const router = useRouter();
  const formId = useId();
  const seq = useRef(0);
  const nextRowId = () => `row-${++seq.current}`;

  const [supplierId, setSupplierId] = useState(initial?.supplierId ?? "");
  const [orderedAt, setOrderedAt] = useState(toDateInputValue(initial?.orderedAt));
  const [expectedAt, setExpectedAt] = useState(toDateInputValue(initial?.expectedAt));
  const [shipping, setShipping] = useState(initial ? String(initial.shippingCostGel) : "0");
  const [customs, setCustoms] = useState(initial ? String(initial.customsCostGel) : "0");
  const [other, setOther] = useState(initial ? String(initial.otherCostGel) : "0");
  const [trackingNumber, setTrackingNumber] = useState(initial?.trackingNumber ?? "");
  const [invoiceNumber, setInvoiceNumber] = useState(initial?.invoiceNumber ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [lines, setLines] = useState<LineRow[]>(() =>
    initial && initial.items.length > 0
      ? initial.items.map((item, i) => ({
          ...emptyLine(`initial-${i}`),
          productId: item.productId,
          quantity: String(item.quantity),
          unitCostGel: String(item.unitCostGel),
        }))
      : [emptyLine("row-0")],
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const costing = useMemo(
    () =>
      computeCosting({
        lines: lines.map((line) => ({
          key: line.rowId,
          quantity: Math.max(0, Math.floor(Number(line.quantity) || 0)),
          unitCostTetri: gelToTetri(line.unitCostGel),
        })),
        shippingTetri: gelToTetri(shipping),
        customsTetri: gelToTetri(customs),
        otherTetri: gelToTetri(other),
      }),
    [lines, shipping, customs, other],
  );
  const costingByRow = useMemo(() => new Map(costing.lines.map((l) => [l.key, l])), [costing]);

  function updateLine(rowId: string, patch: Partial<LineRow>) {
    setLines((prev) => prev.map((line) => (line.rowId === rowId ? { ...line, ...patch } : line)));
  }

  function removeLine(rowId: string) {
    setLines((prev) => prev.filter((line) => line.rowId !== rowId));
  }

  function addLine() {
    setLines((prev) => [...prev, emptyLine(nextRowId())]);
  }

  async function submit() {
    setError(null);
    const extras: [string, string][] = [["Shipping", shipping], ["Customs / duties", customs], ["Other", other]];
    for (const [label, value] of extras) {
      if (value.trim() !== "" && !isMoneyInput(value)) {
        return setError(`${label} must be an amount like 120 or 120.50.`);
      }
    }
    for (const [i, line] of lines.entries()) {
      const n = i + 1;
      if (line.kind === "existing" && !line.productId) return setError(`Line ${n}: choose a product.`);
      if (line.kind === "new" && (!line.sku.trim() || !line.name.trim())) {
        return setError(`Line ${n}: a new product needs a SKU and a name.`);
      }
      if (line.kind === "new" && !(Number(line.salePriceGel) >= 0)) {
        return setError(`Line ${n}: enter the sale price for the new product (what customers pay).`);
      }
      if (!(Number(line.quantity) >= 1)) return setError(`Line ${n}: quantity must be at least 1.`);
      if (!(Number(line.unitCostGel) >= 0)) return setError(`Line ${n}: enter the unit cost.`);
      if (line.unitCostGel.trim() !== "" && !isMoneyInput(line.unitCostGel)) {
        return setError(`Line ${n}: the unit cost must be an amount like 120 or 120.50.`);
      }
      if (line.kind === "new" && !isMoneyInput(line.salePriceGel)) {
        return setError(`Line ${n}: the sale price must be an amount like 120 or 120.50.`);
      }
    }

    const payload = {
      supplierId: supplierId || null,
      orderedAt: orderedAt || null,
      expectedAt: expectedAt || null,
      shippingCostGel: Number(shipping) || 0,
      customsCostGel: Number(customs) || 0,
      otherCostGel: Number(other) || 0,
      trackingNumber: trackingNumber || null,
      invoiceNumber: invoiceNumber || null,
      notes: notes || null,
      lines: lines.map((line) =>
        line.kind === "existing"
          ? {
              kind: "existing" as const,
              productId: line.productId,
              quantity: Number(line.quantity),
              unitCostGel: Number(line.unitCostGel),
            }
          : {
              kind: "new" as const,
              newProduct: {
                sku: line.sku.trim(),
                name: line.name.trim(),
                category: line.category.trim() || null,
                salePriceGel: Number(line.salePriceGel),
              },
              quantity: Number(line.quantity),
              unitCostGel: Number(line.unitCostGel),
            },
      ),
    };

    setPending(true);
    try {
      const res =
        mode === "create"
          ? await fetch("/api/purchasing/orders", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            })
          : await fetch(`/api/purchasing/orders/${initial!.id}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "update", ...payload }),
            });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed to save.");
        return;
      }
      router.push(`/purchasing/${body.order.id}`);
      router.refresh();
    } catch {
      setError("Network error — the order was not saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Order</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor={`${formId}-supplier`} className={LABEL}>Supplier</label>
              <select
                id={`${formId}-supplier`}
                className={INPUT}
                value={supplierId}
                onChange={(e) => setSupplierId(e.target.value)}
              >
                <option value="">— no supplier —</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {suppliers.length === 0 && (
                <p className="mt-1 text-xs text-foreground-muted">
                  No suppliers yet —{" "}
                  <Link href="/suppliers" className="text-accent hover:underline">
                    add one
                  </Link>{" "}
                  (optional).
                </p>
              )}
            </div>
            <div>
              <label htmlFor={`${formId}-ordered`} className={LABEL}>Ordered on</label>
              <input
                id={`${formId}-ordered`}
                type="date"
                className={cn(INPUT, DATE_INPUT)}
                value={orderedAt}
                onChange={(e) => setOrderedAt(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-expected`} className={LABEL}>Expected arrival</label>
              <input
                id={`${formId}-expected`}
                type="date"
                className={cn(INPUT, DATE_INPUT)}
                value={expectedAt}
                onChange={(e) => setExpectedAt(e.target.value)}
              />
            </div>
            {/* Tracking and invoice numbers are codes: capitals, no autocorrect or spellcheck. */}
            <div>
              <label htmlFor={`${formId}-tracking`} className={LABEL}>Tracking number</label>
              <input
                id={`${formId}-tracking`}
                className={INPUT}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                value={trackingNumber}
                onChange={(e) => setTrackingNumber(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-invoice`} className={LABEL}>Supplier invoice #</label>
              <input
                id={`${formId}-invoice`}
                className={INPUT}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
              />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Extra costs (₾)</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-3">
            <div>
              <label htmlFor={`${formId}-shipping`} className={LABEL}>Shipping</label>
              <input
                id={`${formId}-shipping`}
                type="text"
                inputMode="decimal"
                className={INPUT}
                value={shipping}
                onChange={(e) => setShipping(normalizeDecimalInput(e.target.value))}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-customs`} className={LABEL}>Customs / duties</label>
              <input
                id={`${formId}-customs`}
                type="text"
                inputMode="decimal"
                className={INPUT}
                value={customs}
                onChange={(e) => setCustoms(normalizeDecimalInput(e.target.value))}
              />
            </div>
            <div>
              <label htmlFor={`${formId}-other`} className={LABEL}>Other (bank fees, agent, packaging)</label>
              <input
                id={`${formId}-other`}
                type="text"
                inputMode="decimal"
                className={INPUT}
                value={other}
                onChange={(e) => setOther(normalizeDecimalInput(e.target.value))}
              />
            </div>
            <p className="text-xs text-foreground-muted">
              Spread across lines in proportion to each line&apos;s value to give a landed cost per unit.
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Items</CardTitle>
          <button type="button" onClick={addLine} className={BTN_SECONDARY}>
            + Add line
          </button>
        </CardHeader>
        <CardContent>
          {/* One card per line on phones (STACKED), the table from md up. The thead is hidden on
              phones, so every field carries its own caption there. */}
          <Table className={STACKED.table} wrapperClassName={STACKED.wrapper}>
            <Thead className={STACKED.thead}>
              <Tr>
                <Th className="md:min-w-64">Product</Th>
                <Th className="text-right md:w-24">Qty</Th>
                <Th className="text-right md:w-32">Unit cost ₾</Th>
                <Th className="text-right">Line total</Th>
                <Th className="text-right">Allocated</Th>
                <Th className="text-right">Landed / unit</Th>
                <Th />
              </Tr>
            </Thead>
            <Tbody className={STACKED.tbody}>
              {lines.map((line, i) => {
                const c = costingByRow.get(line.rowId);
                const picked = line.kind === "existing" ? productById.get(line.productId) : undefined;
                const fieldId = `${formId}-${line.rowId}`;
                return (
                  <Tr key={line.rowId} className={STACKED.tr}>
                    <Td className={cn(STACKED.td, STACKED.full, "align-top")}>
                      {line.kind === "existing" ? (
                        <>
                          <label htmlFor={`${fieldId}-product`} className={STACKED.label}>
                            Product
                          </label>
                          <div className="flex flex-col gap-1">
                            <select
                              id={`${fieldId}-product`}
                              className={INPUT_SM}
                              value={line.productId}
                              onChange={(e) => updateLine(line.rowId, { productId: e.target.value })}
                            >
                              <option value="">— choose product —</option>
                              {products.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.sku} — {p.name}
                                  {p.category ? ` (${p.category})` : ""}
                                </option>
                              ))}
                            </select>
                            <div className="flex items-center justify-between gap-2 text-xs text-foreground-muted">
                              <span>
                                {picked ? `sells at ${formatGel(picked.salePriceGel)} · ${picked.stockQty} in stock` : ""}
                              </span>
                              <button
                                type="button"
                                className={MODE_TOGGLE}
                                onClick={() => updateLine(line.rowId, { kind: "new", productId: "" })}
                              >
                                New product
                              </button>
                            </div>
                          </div>
                        </>
                      ) : (
                        // Visible captions on phones: a placeholder is gone once the field has a value.
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:gap-1">
                          <div>
                            <label htmlFor={`${fieldId}-sku`} className={STACKED.label}>
                              SKU
                            </label>
                            <input
                              id={`${fieldId}-sku`}
                              className={INPUT_SM}
                              placeholder="SKU (e.g. CAM-4G-01)"
                              autoCapitalize="none"
                              autoCorrect="off"
                              spellCheck={false}
                              value={line.sku}
                              onChange={(e) => updateLine(line.rowId, { sku: e.target.value })}
                            />
                          </div>
                          <div>
                            <label htmlFor={`${fieldId}-name`} className={STACKED.label}>
                              Model / name
                            </label>
                            <input
                              id={`${fieldId}-name`}
                              className={INPUT_SM}
                              placeholder="Model / name"
                              value={line.name}
                              onChange={(e) => updateLine(line.rowId, { name: e.target.value })}
                            />
                          </div>
                          <div>
                            <label htmlFor={`${fieldId}-type`} className={STACKED.label}>
                              Type
                            </label>
                            <input
                              id={`${fieldId}-type`}
                              className={INPUT_SM}
                              placeholder="Type (e.g. 4G, WiFi, PTZ)"
                              value={line.category}
                              onChange={(e) => updateLine(line.rowId, { category: e.target.value })}
                            />
                          </div>
                          <div>
                            <label htmlFor={`${fieldId}-price`} className={STACKED.label}>
                              Sale price ₾
                            </label>
                            <input
                              id={`${fieldId}-price`}
                              type="text"
                              inputMode="decimal"
                              className={INPUT_SM}
                              placeholder="Sale price ₾"
                              value={line.salePriceGel}
                              onChange={(e) => updateLine(line.rowId, { salePriceGel: normalizeDecimalInput(e.target.value) })}
                            />
                          </div>
                          <div className="sm:col-span-2 text-right text-xs">
                            <button
                              type="button"
                              className={MODE_TOGGLE}
                              onClick={() => updateLine(line.rowId, { kind: "existing" })}
                            >
                              Use existing product instead
                            </button>
                          </div>
                        </div>
                      )}
                    </Td>
                    <Td className={cn(STACKED.td, "align-top")}>
                      <label htmlFor={`${fieldId}-qty`} className={STACKED.label}>
                        Qty
                      </label>
                      <input
                        id={`${fieldId}-qty`}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        step={1}
                        className={cn(INPUT_SM, "md:text-right")}
                        value={line.quantity}
                        onChange={(e) => updateLine(line.rowId, { quantity: e.target.value })}
                      />
                    </Td>
                    <Td className={cn(STACKED.td, "align-top")}>
                      <label htmlFor={`${fieldId}-cost`} className={STACKED.label}>
                        Unit cost ₾
                      </label>
                      <input
                        id={`${fieldId}-cost`}
                        type="text"
                        inputMode="decimal"
                        className={cn(INPUT_SM, "md:text-right")}
                        value={line.unitCostGel}
                        onChange={(e) => updateLine(line.rowId, { unitCostGel: normalizeDecimalInput(e.target.value) })}
                      />
                    </Td>
                    {/* The computed read-outs: small captioned values in the phone card. */}
                    <Td numeric mono className={cn(STACKED.td, "align-top max-md:text-left md:pt-3")}>
                      <span className={cn(STACKED.label, "font-sans")}>Line total</span>
                      {c ? formatGel(tetriToNumber(c.lineTotalTetri)) : "—"}
                    </Td>
                    <Td numeric mono className={cn(STACKED.td, "align-top max-md:text-left md:pt-3")}>
                      <span className={cn(STACKED.label, "font-sans")}>Allocated</span>
                      {c ? formatGel(tetriToNumber(c.allocatedTetri)) : "—"}
                    </Td>
                    <Td numeric mono className={cn(STACKED.td, "align-top max-md:text-left md:pt-3")}>
                      <span className={cn(STACKED.label, "font-sans")}>Landed / unit</span>
                      {c ? formatGel4(microToNumber(c.landedUnitCostMicro)) : "—"}
                    </Td>
                    <Td className={cn(STACKED.td, "align-top text-right md:pt-2")}>
                      {/* A 40px red ✕ on phones (hover never fires on touch); the quiet text link from md up. */}
                      <button
                        type="button"
                        onClick={() => removeLine(line.rowId)}
                        className="inline-flex size-10 items-center justify-center rounded-md border border-border text-critical active:bg-border/40 md:size-auto md:border-0 md:text-xs md:text-foreground-muted md:hover:text-critical"
                        aria-label={`Remove line ${i + 1}`}
                      >
                        <Icon name="close" className="size-4 md:hidden" />
                        <span className="hidden md:inline">Remove</span>
                      </button>
                    </Td>
                  </Tr>
                );
              })}
              {lines.length === 0 && (
                <Tr className="max-md:block">
                  <Td colSpan={7} className={cn(STACKED.td, "text-sm text-foreground-muted")}>
                    No lines yet. A draft can be saved without lines, but it cannot be received.
                  </Td>
                </Tr>
              )}
            </Tbody>
          </Table>

          <div className="mt-4 ml-auto grid w-full max-w-sm grid-cols-2 gap-y-1 text-sm">
            <span className="text-foreground-muted">Goods</span>
            <span className="text-right font-mono tabular-nums">{formatGel(tetriToNumber(costing.goodsTotalTetri))}</span>
            <span className="text-foreground-muted">Shipping, customs, other</span>
            <span className="text-right font-mono tabular-nums">{formatGel(tetriToNumber(costing.extraTotalTetri))}</span>
            <span className="font-medium">Landed total</span>
            <span className="text-right font-mono font-medium tabular-nums">
              {formatGel(tetriToNumber(costing.landedTotalTetri))}
            </span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Notes</CardTitle>
        </CardHeader>
        <CardContent>
          <textarea
            className={INPUT}
            rows={3}
            aria-label="Notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </CardContent>
      </Card>

      {error && <p className="text-sm text-critical">{error}</p>}

      {/* The primary takes the rest of the row on phones, so its long label stays on one line. */}
      <div className="flex items-center gap-2">
        <button type="button" onClick={submit} disabled={pending} className={cn(BTN_PRIMARY, "flex-1 sm:flex-none")}>
          {pending ? "Saving…" : mode === "create" ? "Create purchase order" : "Save changes"}
        </button>
        <Link href={initial ? `/purchasing/${initial.id}` : "/purchasing"} className={BTN_SECONDARY}>
          Cancel
        </Link>
      </div>
    </div>
  );
}
