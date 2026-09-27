"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_PRIMARY } from "@/components/ui/styles";

export function GenerateInsightButton({ hasReport }: { hasReport: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/competitors/insights", { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not generate the report.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={run} disabled={busy} className={BTN_PRIMARY}>
        {busy ? "Gemini 2.5 Pro is reading the numbers…" : hasReport ? "Refresh report" : "Generate report"}
      </button>
      {error && <p className="max-w-80 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
