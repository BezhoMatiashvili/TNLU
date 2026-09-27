"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { cn } from "@/lib/utils";
import { BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";

const BUTTON_CLASS = cn(BTN_SECONDARY, "hover:bg-border/40");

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

  const countUnchanged = counted.trim() === "" || Number(counted) === stockQty;
  const deltaEmpty = delta.trim() === "" || Number(delta) === 0;

  // Forms, so the phone keyboard's Go/Enter key applies the field just typed in. The guards
  // mirror the buttons' disabled rules, so no way of submitting can get past them.
  function setCount(event: FormEvent) {
    event.preventDefault();
    if (busy || countUnchanged) return;
    void post({ setTo: Number(counted), reason: "initial_count" });
  }

  function applyAdjustment(event: FormEvent) {
    event.preventDefault();
    if (busy || deltaEmpty) return;
    void post({ delta: Number(delta), reason: "adjustment" });
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Each field wraps together with its own button, never apart from it. */}
      <div className="flex flex-wrap items-end gap-2">
        <form onSubmit={setCount} className="flex items-end gap-2">
          <div>
            <label className={LABEL} htmlFor="stock-counted">
              Counted on the shelf
            </label>
            <input
              id="stock-counted"
              type="number"
              inputMode="numeric"
              enterKeyHint="done"
              min={0}
              step={1}
              className={cn(INPUT, "w-28 text-right tabular-nums")}
              value={counted}
              onChange={(e) => setCounted(e.target.value)}
            />
          </div>
          <button type="submit" className={BUTTON_CLASS} disabled={busy || countUnchanged}>
            Set count
          </button>
        </form>
        <form onSubmit={applyAdjustment} className="flex items-end gap-2 sm:ml-4">
          <div>
            <label className={LABEL} htmlFor="stock-delta">
              Adjust by (± units)
            </label>
            {/* No numeric inputMode: the iOS number pad has no minus key, and this takes -1. */}
            <input
              id="stock-delta"
              type="number"
              enterKeyHint="done"
              step={1}
              className={cn(INPUT, "w-28 text-right tabular-nums")}
              value={delta}
              onChange={(e) => setDelta(e.target.value)}
              placeholder="-1"
            />
          </div>
          <button type="submit" className={BUTTON_CLASS} disabled={busy || deltaEmpty}>
            Apply adjustment
          </button>
        </form>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input
          className={cn(INPUT, "max-w-md")}
          aria-label="Note for the ledger"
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
