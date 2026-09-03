"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { PurchaseOrderDto } from "@/lib/purchasing/dto";
import {
  CANCELLABLE_STATUSES,
  EDITABLE_STATUSES,
  RECEIVABLE_STATUSES,
  nextManualStatuses,
} from "@/lib/purchasing/status";
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY } from "./ui";

type Confirming = "receive" | "cancel" | "delete" | null;

/**
 * Lifecycle buttons for one purchase order. Destructive or irreversible steps
 * (receive, cancel, delete) ask for an inline second click instead of a browser
 * dialog. Rules about which actions exist in which status come from lib/purchasing/status.
 */
export function PoActions({ order }: { order: PurchaseOrderDto }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);

  const units = order.items.reduce((n, item) => n + item.quantity, 0);

  async function post(body: Record<string, unknown>, onOk?: () => void) {
    setPending(true);
    setError(null);
    try {
      const res = await fetch(`/api/purchasing/orders/${order.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Action failed.");
        return;
      }
      setConfirming(null);
      if (onOk) onOk();
      else router.refresh();
    } catch {
      setError("Network error.");
    } finally {
      setPending(false);
    }
  }

  const editable = EDITABLE_STATUSES.has(order.status);
  const receivable = RECEIVABLE_STATUSES.has(order.status);
  const cancellable = CANCELLABLE_STATUSES.has(order.status);
  const next = nextManualStatuses(order.status);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {editable && (
          <Link href={`/purchasing/${order.id}/edit`} className={BTN_SECONDARY}>
            Edit
          </Link>
        )}
        {next.map((status) => (
          <button
            key={status}
            type="button"
            disabled={pending}
            onClick={() => post({ action: "set_status", status })}
            className={BTN_SECONDARY}
          >
            Mark {status}
          </button>
        ))}
        {receivable && (
          <button
            type="button"
            disabled={pending || order.items.length === 0}
            onClick={() => setConfirming("receive")}
            className={BTN_PRIMARY}
            title={order.items.length === 0 ? "Add at least one line first" : undefined}
          >
            Receive into stock
          </button>
        )}
        {cancellable && (
          <button type="button" disabled={pending} onClick={() => setConfirming("cancel")} className={BTN_DANGER}>
            Cancel order
          </button>
        )}
        {order.status === "draft" && (
          <button type="button" disabled={pending} onClick={() => setConfirming("delete")} className={BTN_DANGER}>
            Delete draft
          </button>
        )}
      </div>

      {confirming === "receive" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-accent/40 bg-accent/5 px-3 py-2 text-sm">
          <span>
            Add <strong>{units}</strong> unit{units === 1 ? "" : "s"} across{" "}
            <strong>{order.items.length}</strong> product{order.items.length === 1 ? "" : "s"} to stock? This
            cannot be undone; the bot will start offering them.
          </span>
          <button type="button" disabled={pending} onClick={() => post({ action: "receive" })} className={BTN_PRIMARY}>
            {pending ? "Receiving…" : "Yes, receive"}
          </button>
          <button type="button" disabled={pending} onClick={() => setConfirming(null)} className={BTN_SECONDARY}>
            Not yet
          </button>
        </div>
      )}
      {confirming === "cancel" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-critical/40 bg-critical/5 px-3 py-2 text-sm">
          <span>Cancel this order? Nothing will be added to stock.</span>
          <button type="button" disabled={pending} onClick={() => post({ action: "cancel" })} className={BTN_DANGER}>
            Yes, cancel it
          </button>
          <button type="button" disabled={pending} onClick={() => setConfirming(null)} className={BTN_SECONDARY}>
            Keep it
          </button>
        </div>
      )}
      {confirming === "delete" && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-critical/40 bg-critical/5 px-3 py-2 text-sm">
          <span>Delete this draft permanently?</span>
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              post({ action: "delete" }, () => {
                router.push("/purchasing");
                router.refresh();
              })
            }
            className={BTN_DANGER}
          >
            Yes, delete
          </button>
          <button type="button" disabled={pending} onClick={() => setConfirming(null)} className={BTN_SECONDARY}>
            Keep it
          </button>
        </div>
      )}

      {error && <p className="text-sm text-critical">{error}</p>}
    </div>
  );
}
