"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { BTN_XS } from "@/components/ui/styles";

/**
 * Absolute count, not a +/- stepper: the action this exists for is "I have just counted
 * what is on the shelf". The difference is recorded as a stock movement so the ledger
 * still explains how the number got there.
 */
export function StockEditor({ sku, stockQty }: { sku: string; stockQty: number }) {
  const router = useRouter();
  const [value, setValue] = useState(String(stockQty));
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // An emptied field is not a count: with Enter now saving, it would otherwise set the shelf to 0.
  const dirty = value.trim() !== "" && value.trim() !== String(stockQty);

  // A form, so the phone keyboard's Go/Enter key saves the count.
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch("/api/sales/stock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku, setTo: Number(value), reason: "initial_count", note: "counted from Orders page" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Failed.");
        return;
      }
      setSaved(true);
      startTransition(() => router.refresh());
    } catch {
      setError("Network error.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col items-end gap-1">
      <div className="flex items-center justify-end gap-2">
        <input
          type="number"
          inputMode="numeric"
          enterKeyHint="done"
          aria-label={`Counted stock for ${sku}`}
          value={value}
          min={0}
          onChange={(e) => {
            setValue(e.target.value);
            setSaved(false);
          }}
          className="w-20 rounded border border-border bg-background px-2 py-1.5 text-right text-sm tabular-nums outline-none focus:border-accent sm:py-1"
        />
        <button type="submit" disabled={!dirty || busy || pending} className={BTN_XS}>
          Save
        </button>
      </div>
      {error && <span className="text-xs text-critical">{error}</span>}
      {saved && !error && <span className="text-xs text-success">Saved</span>}
    </form>
  );
}
