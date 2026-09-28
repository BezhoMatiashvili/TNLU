"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY } from "@/components/ui/styles";

type Status = { status: "running" | "done" | "error" | null; startedAt: string | null; error: string | null; steps: { at: string; msg: string }[] };

/**
 * "Write teardown": starts the two-step teardown in the background and polls its status on the ad
 * row every 3.5 s, showing the steps as they happen; refreshes the page when it finishes.
 */
export function TeardownButton({ adId, hasTeardown, initiallyRunning }: { adId: string; hasTeardown: boolean; initiallyRunning: boolean }) {
  const router = useRouter();
  const [requestedAt, setRequestedAt] = useState<string | null>(initiallyRunning ? "" : null);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (requestedAt === null) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/competitors/ads/${adId}/teardown`, { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const body = (await res.json()) as Status;
      setStatus(body);
      // Finished = a run that started after our request is no longer running.
      if (body.status && body.status !== "running" && (body.startedAt ?? "") >= requestedAt) {
        setRequestedAt(null);
        if (body.status === "error") setError(body.error ?? "The teardown failed.");
        router.refresh();
      }
    }, 3_500);
    return () => clearInterval(timer);
  }, [requestedAt, adId, router]);

  async function start() {
    setError(null);
    setStatus(null);
    try {
      const res = await fetch(`/api/competitors/ads/${adId}/teardown`, { method: "POST" });
      const body = (await res.json()) as { startedAt?: string; error?: string };
      if (!res.ok || !body.startedAt) throw new Error(body.error ?? "Could not start the teardown.");
      setRequestedAt(body.startedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const busy = requestedAt !== null;
  const lastStep = status?.steps.at(-1)?.msg;
  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={start} disabled={busy} className={BTN_SECONDARY}>
        {busy ? "Writing teardown…" : hasTeardown ? "Rewrite teardown" : "Write teardown"}
      </button>
      {busy && lastStep && <p className="max-w-64 text-right text-xs text-foreground-muted">{lastStep}</p>}
      {error && <p className="max-w-64 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
