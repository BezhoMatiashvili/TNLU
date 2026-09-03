"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import type { ProductPick, PurchaseOrderDto } from "@/lib/purchasing/dto";
import { computeCosting, gelToTetri, microToNumber, tetriToNumber } from "@/lib/purchasing/costing";
import { formatGel, formatGel4, toDateInputValue } from "@/lib/purchasing/format";
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, INPUT_SM, LABEL } from "./ui";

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
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Order</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className={LABEL}>Supplier</label>
              <select className={INPUT} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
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
              <label className={LABEL}>Ordered on</label>
              <input type="date" className={INPUT} value={orderedAt} onChange={(e) => setOrderedAt(e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Expected arrival</label>
              <input type="date" className={INPUT} value={expectedAt} onChange={(e) => setExpectedAt(e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Tracking number</label>
              <input className={INPUT} value={trackingNumber} onChange={(e) => setTrackingNumber(e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Supplier invoice #</label>
              <input className={INPUT} value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Extra costs (₾)</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            <div>
              <label className={LABEL}>Shipping</label>
              <input type="number" min={0} step="0.01" className={INPUT} value={shipping} onChange={(e) => setShipping(e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Customs / duties</label>
              <input type="number" min={0} step="0.01" className={INPUT} value={customs} onChange={(e) => setCustoms(e.target.value)} />
            </div>
            <div>
              <label className={LABEL}>Other (bank fees, agent, packaging)</label>
              <input type="number" min={0} step="0.01" className={INPUT} value={other} onChange={(e) => setOther(e.target.value)} />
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
          <Table>
            <Thead>
              <Tr>
                <Th className="min-w-64">Product</Th>
                <Th className="w-24 text-right">Qty</Th>
                <Th className="w-32 text-right">Unit cost ₾</Th>
                <Th className="text-right">Line total</Th>
                <Th className="text-right">Allocated</Th>
                <Th className="text-right">Landed / unit</Th>
                <Th />
              </Tr>
            </Thead>
            <Tbody>
              {lines.map((line, i) => {
                const c = costingByRow.get(line.rowId);
                const picked = line.kind === "existing" ? productById.get(line.productId) : undefined;
                return (
                  <Tr key={line.rowId}>
                    <Td className="align-top">
                      {line.kind === "existing" ? (
                        <div className="flex flex-col gap-1">
                          <select
                            className={INPUT_SM}
                            value={line.productId}
                            onChange={(e) => updateLine(line.rowId, { productId: e.target.value })}
                            aria-label={`Line ${i + 1} product`}
                          >
                            <option value="">— choose product —</option>
                            {products.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.sku} — {p.name}
                                {p.category ? ` (${p.category})` : ""}
                              </option>
                            ))}
                          </select>
                          <div className="flex items-center justify-between text-xs text-foreground-muted">
                            <span>
                              {picked ? `sells at ${formatGel(picked.salePriceGel)} · ${picked.stockQty} in stock` : ""}
                            </span>
                            <button
                              type="button"
                              className="text-accent hover:underline"
                              onClick={() => updateLine(line.rowId, { kind: "new", productId: "" })}
                            >
                              New product
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="grid gap-1 sm:grid-cols-2">
                          <input
                            className={INPUT_SM}
                            placeholder="SKU (e.g. CAM-4G-01)"
                            value={line.sku}
                            onChange={(e) => updateLine(line.rowId, { sku: e.target.value })}
                          />
                          <input
                            className={INPUT_SM}
                            placeholder="Model / name"
                            value={line.name}
                            onChange={(e) => updateLine(line.rowId, { name: e.target.value })}
                          />
                          <input
                            className={INPUT_SM}
                            placeholder="Type (e.g. 4G, WiFi, PTZ)"
                            value={line.category}
                            onChange={(e) => updateLine(line.rowId, { category: e.target.value })}
                          />
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            className={INPUT_SM}
                            placeholder="Sale price ₾"
                            value={line.salePriceGel}
                            onChange={(e) => updateLine(line.rowId, { salePriceGel: e.target.value })}
                          />
                          <div className="sm:col-span-2 text-right text-xs">
                            <button
                              type="button"
                              className="text-accent hover:underline"
                              onClick={() => updateLine(line.rowId, { kind: "existing" })}
                            >
                              Use existing product instead
                            </button>
                          </div>
                        </div>
                      )}
                    </Td>
                    <Td className="align-top">
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className={`${INPUT_SM} text-right`}
                        value={line.quantity}
                        onChange={(e) => updateLine(line.rowId, { quantity: e.target.value })}
                        aria-label={`Line ${i + 1} quantity`}
                      />
                    </Td>
                    <Td className="align-top">
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        className={`${INPUT_SM} text-right`}
                        value={line.unitCostGel}
                        onChange={(e) => updateLine(line.rowId, { unitCostGel: e.target.value })}
                        aria-label={`Line ${i + 1} unit cost`}
                      />
                    </Td>
                    <Td numeric mono className="align-top pt-3">
                      {c ? formatGel(tetriToNumber(c.lineTotalTetri)) : "—"}
                    </Td>
                    <Td numeric mono className="align-top pt-3">
                      {c ? formatGel(tetriToNumber(c.allocatedTetri)) : "—"}
                    </Td>
                    <Td numeric mono className="align-top pt-3">
                      {c ? formatGel4(microToNumber(c.landedUnitCostMicro)) : "—"}
                    </Td>
                    <Td className="align-top pt-2 text-right">
                      <button
                        type="button"
                        onClick={() => removeLine(line.rowId)}
                        className="text-xs text-foreground-muted hover:text-critical"
                        aria-label={`Remove line ${i + 1}`}
                      >
                        Remove
                      </button>
                    </Td>
                  </Tr>
                );
              })}
              {lines.length === 0 && (
                <Tr>
                  <Td colSpan={7} className="text-sm text-foreground-muted">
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
          <textarea className={INPUT} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </CardContent>
      </Card>

      {error && <p className="text-sm text-critical">{error}</p>}

      <div className="flex items-center gap-2">
        <button type="button" onClick={submit} disabled={pending} className={BTN_PRIMARY}>
          {pending ? "Saving…" : mode === "create" ? "Create purchase order" : "Save changes"}
        </button>
        <Link href={initial ? `/purchasing/${initial.id}` : "/purchasing"} className={BTN_SECONDARY}>
          Cancel
        </Link>
      </div>
    </div>
  );
}
