"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY } from "@/components/ui/styles";

export function ReanalyzeButton({ adId, label = "Re-analyse" }: { adId: string; label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/competitors/ads/${adId}/analyze`, { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Analysis failed.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={run} disabled={busy} className={BTN_SECONDARY}>
        {busy ? "Gemini is watching…" : label}
      </button>
      {error && <p className="max-w-64 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
