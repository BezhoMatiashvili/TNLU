"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_SECONDARY } from "@/components/ui/styles";

/** Rewrites one competitor's profile in the background and polls its status every 4 s. */
export function ProfileRefreshButton({ pageId, running: initiallyRunning, hasProfile }: { pageId: string; running: boolean; hasProfile: boolean }) {
  const router = useRouter();
  const [running, setRunning] = useState(initiallyRunning);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/competitors/profiles?pageId=${pageId}`, { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const body = (await res.json()) as { status: string; error: string | null };
      if (body.status === "running") return;
      setRunning(false);
      if (body.status === "error") setError(body.error ?? "The profile could not be written.");
      router.refresh();
    }, 4_000);
    return () => clearInterval(timer);
  }, [running, pageId, router]);

  async function start() {
    setError(null);
    const res = await fetch("/api/competitors/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pageId }) }).catch(() => null);
    if (!res) return setError("Network error.");
    if (res.ok || res.status === 409) setRunning(true);
    else setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not start.");
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={start} disabled={running} className={BTN_SECONDARY}>
        {running ? "Writing the profile…" : hasProfile ? "Refresh profile" : "Write profile"}
      </button>
      {running && <p className="text-xs text-foreground-muted">About a minute.</p>}
      {error && <p className="max-w-72 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
