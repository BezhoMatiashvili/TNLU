"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { BTN_XS } from "@/components/ui/styles";

/** Re-runs the Meta capability probe (~15 read-only calls, a few seconds) and re-renders the page with the result. */
export function DataSourcesRecheck() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  async function recheck() {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/competitors/sources", { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { checked?: number; blocked?: number; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Re-check failed.");
      setNote({ text: `Checked ${body.checked ?? 0}${body.blocked ? ` · ${body.blocked} blocked` : ""}`, error: false });
      router.refresh();
    } catch (err) {
      setNote({ text: err instanceof Error ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {note && <span className={cn("text-xs", note.error ? "text-critical" : "text-foreground-muted")}>{note.text}</span>}
      <button type="button" onClick={recheck} disabled={busy} className={BTN_XS}>
        <Icon name="refresh" className={cn("size-3.5", busy && "animate-spin")} />
        {busy ? "Checking…" : "Re-check"}
      </button>
    </div>
  );
}
