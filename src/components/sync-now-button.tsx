"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";

type SyncJobResult = {
  type: string;
  status: "success" | "error";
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
        onClick={handleSync}
        disabled={loading}
        className="w-fit rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium disabled:opacity-60"
      >
        {loading ? "Syncing…" : "Sync now"}
      </button>
      {results && (
        <ul className="flex flex-col gap-1 text-xs">
          {results.map((r) => (
            <li key={r.type} className="flex items-center gap-2">
              <Badge variant={r.status === "success" ? "success" : "critical"}>{r.type}</Badge>
              <span className="text-foreground-muted">
                {r.status === "success" ? `${r.recordsSynced} records synced` : r.errorMessage}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
