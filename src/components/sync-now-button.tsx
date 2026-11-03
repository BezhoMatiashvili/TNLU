"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_SECONDARY } from "@/components/ui/styles";

type SyncJobResult = {
  type: string;
  status: "success" | "error" | "skipped";
  recordsSynced: number;
  errorMessage?: string;
};

export function SyncNowButton() {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<SyncJobResult[] | null>(null);

  async function handleSync() {
    setLoading(true);
    setResults(null);
    try {
      const res = await fetch("/api/sync/run", { method: "POST" });
      const body = await res.json();
      setResults(body.results as SyncJobResult[]);
      router.refresh();
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <button
        type="button"
        onClick={handleSync}
        disabled={loading}
        className={cn(BTN_SECONDARY, "w-fit")}
      >
        {loading ? "Syncing…" : "Sync now"}
      </button>
      {results && (
        <ul className="flex flex-col gap-1 text-xs">
          {results.map((r) => (
            <li key={r.type} className="flex items-start gap-2">
              {/* "skipped" = that sync was already running or not due yet: nothing is wrong. */}
              <Badge variant={r.status === "success" ? "success" : r.status === "skipped" ? "neutral" : "critical"}>{r.type}</Badge>
              {/* Graph errors can carry long URLs and trace ids: wrap them rather than widen the page.
                  mt-0.5 centres the first line on the badge. */}
              <span className="mt-0.5 min-w-0 text-foreground-muted wrap-anywhere">
                {r.status === "success" ? `${r.recordsSynced} records synced` : r.errorMessage}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
