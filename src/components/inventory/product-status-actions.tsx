"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const BUTTON_CLASS =
  "w-fit rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium hover:bg-border/40 disabled:opacity-60";

/**
 * Deactivating hides the product from the bot but keeps every order and stock
 * movement pointing at it. Deleting is offered only while nothing references the row;
 * a two-click confirm instead of window.confirm (browser dialogs block automation).
 */
export function ProductStatusActions({
  productId,
  isActive,
  canDelete,
}: {
  productId: string;
  isActive: boolean;
  canDelete: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(payload: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/products/${productId}`, {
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

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        className={BUTTON_CLASS}
        disabled={busy}
        onClick={async () => {
          if (await post({ action: "set_active", isActive: !isActive })) router.refresh();
        }}
      >
        {isActive ? "Deactivate — hide from the bot" : "Activate — let the bot offer it"}
      </button>
      {canDelete ? (
        <button
          className={`${BUTTON_CLASS} text-critical`}
          disabled={busy}
          onClick={async () => {
            if (!armed) {
              setArmed(true);
              return;
            }
            if (await post({ action: "delete" })) {
              router.push("/inventory");
              router.refresh();
            }
          }}
          onBlur={() => setArmed(false)}
        >
          {armed ? "Click again to delete permanently" : "Delete product"}
        </button>
      ) : (
        <span className="text-xs text-foreground-muted">
          Cannot delete: this product has order, purchase or stock history. Deactivate it instead.
        </span>
      )}
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
