"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { EDITABLE_STATUSES, RECEIVABLE_STATUSES, type PoStatus } from "@/lib/purchasing/status";

/**
 * Compact list-row actions for a purchase order. Receive and delete use the same
 * two-click confirm as the detail page (no window.confirm). Full lifecycle stays
 * on /purchasing/[poId] via PoActions.
 */
export function PoRowActions({
  poId,
  status,
  lineCount,
}: {
  poId: string;
  status: PoStatus;
  lineCount: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState<"receive" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const editable = EDITABLE_STATUSES.has(status);
  const receivable = RECEIVABLE_STATUSES.has(status);
  const deletable = status === "draft";

  async function post(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/purchasing/orders/${poId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Action failed.");
        return false;
      }
      return true;
    } catch {
      setError("Network error.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function receive() {
    if (armed !== "receive") {
      setArmed("receive");
      return;
    }
    if (await post({ action: "receive" })) {
      setArmed(null);
      router.refresh();
    }
  }

  async function removeDraft() {
    if (armed !== "delete") {
      setArmed("delete");
      return;
    }
    if (await post({ action: "delete" })) {
      setArmed(null);
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="text-right text-xs">
        <Link href={`/purchasing/${poId}`} className="text-accent hover:underline">
          Open
        </Link>
        {editable && (
          <>
            <span className="mx-1 text-foreground-muted">·</span>
            <Link href={`/purchasing/${poId}/edit`} className="text-accent hover:underline">
              Edit
            </Link>
          </>
        )}
        {receivable && (
          <>
            <span className="mx-1 text-foreground-muted">·</span>
            <button
              type="button"
              disabled={busy || lineCount === 0}
              onClick={receive}
              onBlur={() => armed === "receive" && setArmed(null)}
              className="text-foreground-muted hover:text-foreground disabled:opacity-40"
              title={lineCount === 0 ? "Add at least one line first" : undefined}
            >
              {armed === "receive" ? "Click again to receive" : "Receive"}
            </button>
          </>
        )}
        {deletable && (
          <>
            <span className="mx-1 text-foreground-muted">·</span>
            <button
              type="button"
              disabled={busy}
              onClick={removeDraft}
              onBlur={() => armed === "delete" && setArmed(null)}
              className="text-critical hover:underline disabled:opacity-50"
            >
              {armed === "delete" ? "Click again to delete" : "Delete draft"}
            </button>
          </>
        )}
      </div>
      {error && <span className="text-xs text-critical">{error}</span>}
    </div>
  );
}
