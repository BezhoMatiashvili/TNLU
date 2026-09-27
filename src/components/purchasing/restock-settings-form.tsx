"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY, INPUT, LABEL } from "./ui";
import type { RestockSettings } from "@/lib/purchasing/restockPlan";

/** The only things the restock plan can't read from the data: which chats are tests, and a lead-time override. */
export function RestockSettingsForm({
  settings,
  learnedLeadTimeDays,
}: {
  settings: RestockSettings;
  learnedLeadTimeDays: number;
}) {
  const formId = useId();
  const router = useRouter();
  const [excluded, setExcluded] = useState(settings.excludeConversationIds.join("\n"));
  const [leadTime, setLeadTime] = useState(settings.leadTimeDays?.toString() ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function save() {
    setPending(true);
    setStatus(null);
    const payload = {
      excludeConversationIds: excluded
        .split(/[\s,]+/)
        .map((id) => id.trim())
        .filter(Boolean),
      leadTimeDays: leadTime.trim() === "" ? null : Number(leadTime),
    };
    try {
      const res = await fetch("/api/purchasing/restock", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      setStatus(res.ok ? "Saved — plan updated." : (body.error ?? "Failed to save."));
      if (res.ok) router.refresh();
    } catch {
      setStatus("Network error — nothing was saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <label htmlFor={`${formId}-excluded`} className={LABEL}>
          Test conversations — their chats and orders are not counted as customers
        </label>
        <textarea
          id={`${formId}-excluded`}
          rows={2}
          className={INPUT}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="t_1234567890 (one per line)"
          value={excluded}
          onChange={(e) => setExcluded(e.target.value)}
        />
      </div>

      <div className="sm:max-w-xs">
        <label htmlFor={`${formId}-lead`} className={LABEL}>
          Lead time override (days)
        </label>
        <input
          id={`${formId}-lead`}
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          placeholder={`learned: ${learnedLeadTimeDays}`}
          className={INPUT}
          value={leadTime}
          onChange={(e) => setLeadTime(e.target.value)}
        />
        <p className="mt-1 text-xs text-foreground-muted">
          Leave empty to learn it from your purchase orders (order date → expected arrival).
        </p>
      </div>

      <div className="flex items-center gap-2">
        <button type="button" onClick={save} disabled={pending} className={BTN_SECONDARY}>
          Save
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
      </div>
    </div>
  );
}
