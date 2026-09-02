"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cn } from "@/lib/utils";

const ACTIONS: { status: "delivered" | "cancelled" | "pending"; label: string }[] = [
  { status: "delivered", label: "Delivered" },
  { status: "cancelled", label: "Cancel" },
  { status: "pending", label: "Reopen" },
];

/**
 * Stock consequences are deliberately not decided here — the button only names a
 * status. Whether units come back on the shelf is setOrderStatus's rule, so the
 * dashboard, the bot and the MCP server can never disagree about it.
 */
export function OrderStatusActions({ orderId, status }: { orderId: string; status: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function change(next: string) {
    setError(null);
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
  }

  return (
    <div className="flex items-center justify-end gap-1">
      {ACTIONS.filter((action) => action.status !== status).map((action) => (
        <button
          key={action.status}
          disabled={pending}
          onClick={() => change(action.status)}
          className={cn(
            "rounded border border-border px-2 py-1 text-xs font-medium hover:bg-border/40 disabled:opacity-50",
            action.status === "cancelled" && "hover:text-critical",
            action.status === "delivered" && "hover:text-success",
          )}
        >
          {action.label}
        </button>
      ))}
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
