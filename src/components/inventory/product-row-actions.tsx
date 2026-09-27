"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { BTN_DANGER, BTN_SECONDARY } from "@/components/ui/styles";

/**
 * Activate / deactivate / delete against POST /api/products/:id. List and detail
 * share this so a two-click delete on the table cannot diverge from the product page.
 */
export function ProductRowActions({
  productId,
  isActive,
  canDelete,
  variant = "list",
}: {
  productId: string;
  isActive: boolean;
  canDelete: boolean;
  variant?: "list" | "detail";
}) {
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

  async function toggleActive() {
    if (await post({ action: "set_active", isActive: !isActive })) router.refresh();
  }

  async function remove() {
    if (!armed) {
      setArmed(true);
      return;
    }
    if (await post({ action: "delete" })) {
      if (variant === "detail") router.push("/inventory");
      router.refresh();
    }
  }

  if (variant === "list") {
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="text-right text-xs">
          <Link href={`/inventory/${productId}`} className="text-accent hover:underline">
            Edit
          </Link>
          <span className="mx-1 text-foreground-muted">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={toggleActive}
            className="text-foreground-muted hover:text-foreground disabled:opacity-50"
          >
            {isActive ? "Deactivate" : "Activate"}
          </button>
          {canDelete && (
            <>
              <span className="mx-1 text-foreground-muted">·</span>
              <button
                type="button"
                disabled={busy}
                onClick={remove}
                onBlur={() => setArmed(false)}
                className={cn("text-critical hover:underline disabled:opacity-50", armed && "font-semibold")}
              >
                {armed ? "Press again to delete" : "Delete"}
              </button>
            </>
          )}
        </div>
        {error && <span className="text-xs text-critical">{error}</span>}
      </div>
    );
  }

  // Full-width, thumb-sized buttons stacked on phones; the compact row from sm up.
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        className={cn(BTN_SECONDARY, "w-full hover:bg-border/40 sm:w-auto")}
        disabled={busy}
        onClick={toggleActive}
      >
        {isActive ? "Deactivate — hide from the bot" : "Activate — let the bot offer it"}
      </button>
      {canDelete ? (
        <button
          type="button"
          className={cn(BTN_DANGER, "w-full sm:w-auto", armed && "border-critical bg-critical/10")}
          disabled={busy}
          onClick={remove}
          onBlur={() => setArmed(false)}
        >
          {armed ? "Press again to delete permanently" : "Delete product"}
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
