"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";

type Result = {
  ok: boolean;
  message: string;
  configured: Record<string, boolean>;
};

export function ConnectionTest() {
  const [result, setResult] = useState<Result | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleTest() {
    setLoading(true);
    try {
      const res = await fetch("/api/settings/connection-test");
      setResult(await res.json());
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <button
        onClick={handleTest}
        disabled={loading}
        className="w-fit rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium disabled:opacity-60"
      >
        {loading ? "Testing…" : "Test connection"}
      </button>
      {result && (
        <div className="flex flex-col gap-2">
          <Badge variant={result.ok ? "success" : "warning"}>
            {result.ok ? "Connected" : "Not connected"}
          </Badge>
          <p className="text-sm text-foreground-muted">{result.message}</p>
          <ul className="text-xs text-foreground-muted">
            {Object.entries(result.configured).map(([key, present]) => (
              <li key={key}>
                {present ? "✓" : "✗"} {key}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
