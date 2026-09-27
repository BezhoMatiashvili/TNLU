"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY, INPUT } from "./ui";

/** Notes are the one field that stays editable after an order is received. */
export function PoNotesForm({ orderId, initialNotes }: { orderId: string; initialNotes: string | null }) {
  const router = useRouter();
  const [notes, setNotes] = useState(initialNotes ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function save() {
    setPending(true);
    setStatus(null);
    // finally, not a trailing setPending: a request dropped on a flaky mobile connection throws,
    // and without it the button stayed disabled until a reload.
    try {
      const res = await fetch(`/api/purchasing/orders/${orderId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "update_notes", notes: notes || null }),
      });
      const body = await res.json().catch(() => ({}));
      setStatus(res.ok ? "Saved." : (body.error ?? "Failed to save."));
      if (res.ok) router.refresh();
    } catch {
      setStatus("Network error — the notes were not saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <textarea
        className={INPUT}
        rows={3}
        aria-label="Notes"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />
      <div className="flex items-center gap-2">
        <button type="button" onClick={save} disabled={pending} className={BTN_SECONDARY}>
          Save notes
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
      </div>
    </div>
  );
}
