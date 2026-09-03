"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const INPUT_CLASS =
  "rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent";
const BUTTON_CLASS =
  "w-fit rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-border/40 disabled:opacity-60";

/**
 * Both actions go through /api/sales/stock, so every change lands in the StockMovement
 * ledger with a reason — the page never writes Product.stockQty directly.
 * "Counted" is the absolute number on the shelf; "Adjust" is a signed change
 * (breakage, a unit found in the van, …).
 */
export function StockPanel({ sku, stockQty }: { sku: string; stockQty: number }) {
  const router = useRouter();
  const [counted, setCounted] = useState(String(Math.max(0, stockQty)));
  const [delta, setDelta] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function post(payload: Record<string, unknown>) {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const res = await fetch("/api/sales/stock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku, note: note.trim() || undefined, ...payload }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed.");
        return;
      }
      setStatus("Saved.");
      setDelta("");
      setNote("");
      router.refresh();
    } catch {
      setError("Network error — please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-foreground-muted" htmlFor="stock-counted">
            Counted on the shelf
          </label>
          <input
            id="stock-counted"
            type="number"
            min={0}
            step={1}
            className={`${INPUT_CLASS} w-28 text-right tabular-nums`}
            value={counted}
            onChange={(e) => setCounted(e.target.value)}
          />
        </div>
        <button
          className={BUTTON_CLASS}
          disabled={busy || counted.trim() === "" || Number(counted) === stockQty}
          onClick={() => post({ setTo: Number(counted), reason: "initial_count" })}
        >
          Set count
        </button>
        <div className="ml-4">
          <label className="mb-1 block text-xs font-medium text-foreground-muted" htmlFor="stock-delta">
            Adjust by (± units)
          </label>
          <input
            id="stock-delta"
            type="number"
            step={1}
            className={`${INPUT_CLASS} w-28 text-right tabular-nums`}
            value={delta}
            onChange={(e) => setDelta(e.target.value)}
            placeholder="-1"
          />
        </div>
        <button
          className={BUTTON_CLASS}
          disabled={busy || delta.trim() === "" || Number(delta) === 0}
          onClick={() => post({ delta: Number(delta), reason: "adjustment" })}
        >
          Apply adjustment
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input
          className={`${INPUT_CLASS} w-full max-w-md`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note for the ledger (optional) — e.g. two units damaged in transit"
          maxLength={200}
        />
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    </div>
  );
}
