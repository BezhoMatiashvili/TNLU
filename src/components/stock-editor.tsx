"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

/**
 * Absolute count, not a +/- stepper: the action this exists for is "I have just counted
 * what is on the shelf". The difference is recorded as a stock movement so the ledger
 * still explains how the number got there.
 */
export function StockEditor({ sku, stockQty }: { sku: string; stockQty: number }) {
  const router = useRouter();
  const [value, setValue] = useState(String(stockQty));
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const dirty = value.trim() !== String(stockQty);

  async function save() {
    setError(null);
    setSaved(false);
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
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <input
        type="number"
        value={value}
        min={0}
        onChange={(e) => {
          setValue(e.target.value);
          setSaved(false);
        }}
        className="w-20 rounded border border-border bg-background px-2 py-1 text-right text-sm tabular-nums outline-none focus:border-accent"
      />
      <button
        onClick={save}
        disabled={!dirty || pending}
        className="rounded border border-border px-2 py-1 text-xs font-medium hover:bg-border/40 disabled:opacity-40"
      >
        Save
      </button>
      {error && <span className="text-xs text-critical">{error}</span>}
      {saved && !error && <span className="text-xs text-success">Saved</span>}
    </div>
  );
}
