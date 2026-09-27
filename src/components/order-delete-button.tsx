"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { BTN_DANGER } from "@/components/ui/styles";

/**
 * Permanent delete for cancelled or lost orders only. Pending/delivered must be
 * cancelled first so stock returns; the API enforces that.
 */
export function OrderDeleteButton({ orderId, className }: { orderId: string; className?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Disarm on a timer as well as on blur: iPhone browsers never focus a tapped button, so blur
  // never fires there and the button would stay armed for any later stray tap.
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);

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
    <div className={cn("flex flex-col items-start gap-1", className)}>
      <button
        type="button"
        disabled={busy}
        onClick={remove}
        onBlur={() => setArmed(false)}
        className={cn(BTN_DANGER, "w-full sm:w-auto", armed && "border-critical bg-critical/10")}
      >
        {armed ? "Press again to delete" : "Delete order"}
      </button>
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
