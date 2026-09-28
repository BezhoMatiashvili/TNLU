"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY } from "@/components/ui/styles";

/** Longest a re-analysis is waited for before the button gives up polling (the run itself continues). */
const GIVE_UP_MS = 6 * 60_000;

/**
 * Re-analyse: starts the v2 analysis in the background (POST) and polls until the ad's
 * `analyzedAt` passes the start — Gemini needs 30-120 s to watch a video.
 */
export function ReanalyzeButton({ adId, label = "Re-analyse" }: { adId: string; label?: string }) {
  const router = useRouter();
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const since = useRef(0);

  useEffect(() => {
    if (!startedAt) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/competitors/ads/${adId}/analyze`, { cache: "no-store" }).catch(() => null);
      const body = res?.ok ? ((await res.json()) as { analyzedAt: string | null; analysisError: string | null }) : null;
      if (body?.analyzedAt && body.analyzedAt >= startedAt) {
        setStartedAt(null);
        if (body.analysisError) setError(body.analysisError);
        router.refresh();
      } else if (Date.now() - since.current > GIVE_UP_MS) {
        setStartedAt(null);
        setError("Still running after 6 minutes — refresh the page later.");
      }
    }, 3_500);
    return () => clearInterval(timer);
  }, [startedAt, adId, router]);

  async function run() {
    setError(null);
    try {
      const res = await fetch(`/api/competitors/ads/${adId}/analyze`, { method: "POST" });
      const body = (await res.json()) as { startedAt?: string; error?: string };
      if (!res.ok || !body.startedAt) throw new Error(body.error ?? "Analysis failed to start.");
      since.current = Date.now();
      setStartedAt(body.startedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={run} disabled={startedAt !== null} className={BTN_SECONDARY}>
        {startedAt ? "Gemini is watching…" : label}
      </button>
      {error && <p className="max-w-64 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
