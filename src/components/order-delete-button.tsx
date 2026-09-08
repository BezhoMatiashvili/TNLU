"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Permanent delete for cancelled or lost orders only. Pending/delivered must be
 * cancelled first so stock returns; the API enforces that.
 */
export function OrderDeleteButton({ orderId }: { orderId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (!armed) {
      setArmed(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/sales/orders/${orderId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Could not delete.");
        return;
      }
      router.push("/orders");
      router.refresh();
    } catch {
      setError("Network error.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        disabled={busy}
        onClick={remove}
        onBlur={() => setArmed(false)}
        className="rounded-md border border-critical/40 bg-background px-3 py-1.5 text-sm font-medium text-critical disabled:opacity-50"
      >
        {armed ? "Click again to delete permanently" : "Delete order"}
      </button>
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
