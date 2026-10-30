"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cn } from "@/lib/utils";
import { BTN_SECONDARY, BTN_XS } from "@/components/ui/styles";

const ACTIONS: { status: "delivered" | "cancelled" | "pending"; label: string }[] = [
  { status: "delivered", label: "Delivered" },
  { status: "cancelled", label: "Cancel" },
  { status: "pending", label: "Reopen" },
];

/**
 * Stock consequences are deliberately not decided here — the button only names a
 * status. Whether units come back on the shelf is setOrderStatus's rule, so the
 * dashboard, the bot and the MCP server can never disagree about it.
 *
 * `size="md"` is the full-width-on-phones variant for the order page; the default is the compact
 * row used in the orders table.
 *
 * `locked`: the order is with Westore (lib/westore/guard.ts), so cancelling here would leave a
 * parcel on the road for a dead sale — the server refuses it, and the button isn't offered.
 */
export function OrderStatusActions({
  orderId,
  status,
  size = "sm",
  locked = false,
  className,
}: {
  orderId: string;
  status: string;
  size?: "sm" | "md";
  locked?: boolean;
  className?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // Set before the request goes out: `pending` only turns true once the refresh starts, so on a
  // slow connection a double tap (or Delivered then Cancel) used to send both requests.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/sales/orders/${orderId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Failed.");
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setError("Network error.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={cn(
        size === "md" ? "flex flex-wrap items-center gap-2" : "flex items-center justify-end gap-1",
        className,
      )}
    >
      {ACTIONS.filter((action) => action.status !== status && !(locked && action.status === "cancelled")).map((action) => (
        <button
          key={action.status}
          type="button"
          disabled={busy || pending}
          onClick={() => change(action.status)}
          className={cn(
            size === "md" ? cn(BTN_SECONDARY, "flex-1 sm:flex-none") : BTN_XS,
            // Colour always shows, not just on hover — hover never happens on a phone.
            action.status === "cancelled" && "text-critical",
            action.status === "delivered" && "text-success-text",
          )}
        >
          {action.label}
        </button>
      ))}
      {error && <span className="basis-full text-xs text-critical">{error}</span>}
    </div>
  );
}
