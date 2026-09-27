"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { BTN_DANGER, BTN_SECONDARY } from "@/components/ui/styles";

/**
 * Edit / switch on-off / delete for one offer, on the list (compact row links) and on the
 * offer's own page. Delete always works: an offer that was never ordered is removed for
 * real, one that was ordered is archived so its orders keep their line (lib/offers/offers.ts)
 * — either way it is gone from the Offers page and the bot. Two-click confirm instead of
 * window.confirm, like ProductRowActions: browser dialogs block automation.
 */
export function OfferActions({
  offerId,
  isActive,
  orderCount,
  variant = "detail",
}: {
  offerId: string;
  isActive: boolean;
  orderCount: number;
  variant?: "list" | "detail";
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(payload: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/offers/${offerId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Failed.");
        return false;
      }
      return true;
    } catch {
      setError("Network error — please try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function toggle() {
    if (await post({ action: "set_active", isActive: !isActive })) router.refresh();
  }

  async function remove() {
    if (!armed) {
      setArmed(true);
      return;
    }
    if (await post({ action: "delete" })) {
      if (variant === "detail") router.push("/offers");
      router.refresh();
    }
  }

  if (variant === "list") {
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="whitespace-nowrap text-right text-xs">
          <Link href={`/offers/${offerId}`} className="text-accent hover:underline">
            Edit
          </Link>
          <span className="mx-1 text-foreground-muted">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={toggle}
            className="text-foreground-muted hover:text-foreground disabled:opacity-50"
          >
            {isActive ? "Switch off" : "Switch on"}
          </button>
          <span className="mx-1 text-foreground-muted">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={remove}
            onBlur={() => setArmed(false)}
            className="text-critical hover:underline disabled:opacity-50"
          >
            {armed ? "Click again to delete" : "Delete"}
          </button>
        </div>
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <button className={BTN_SECONDARY} disabled={busy} onClick={toggle}>
          {isActive ? "Switch off — the bot stops offering it" : "Switch on — let the bot offer it"}
        </button>
        <button className={BTN_DANGER} disabled={busy} onClick={remove} onBlur={() => setArmed(false)}>
          {armed ? "Click again to delete permanently" : "Delete offer"}
        </button>
      </div>
      {orderCount > 0 && (
        <p className="text-xs text-foreground-muted">
          Ordered {orderCount} time{orderCount === 1 ? "" : "s"}. Deleting removes it from here and from the bot;
          those orders keep showing it, and cancelling one still returns exactly what it took.
        </p>
      )}
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
