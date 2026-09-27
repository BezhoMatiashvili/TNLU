"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_SECONDARY } from "@/components/ui/styles";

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
        type="button"
        onClick={handleTest}
        disabled={loading}
        className={cn(BTN_SECONDARY, "w-fit")}
      >
        {loading ? "Testing…" : "Test connection"}
      </button>
      {result && (
        <div className="flex flex-col gap-2">
          <Badge variant={result.ok ? "success" : "warning"} className="self-start">
            {result.ok ? "Connected" : "Not connected"}
          </Badge>
          {/* A Graph API failure message can carry a long docs URL. */}
          <p className="text-sm text-foreground-muted wrap-anywhere">{result.message}</p>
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
