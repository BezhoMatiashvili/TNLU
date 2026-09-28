"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_PRIMARY } from "@/components/ui/styles";

type Job = { id: string; status: "running" | "done" | "error"; steps: { at: string; msg: string }[]; error: string | null };

/** Starts a report job for one segment and polls it every 4 s until the writer has finished. */
export function GenerateInsightButton({ hasReport, segment }: { hasReport: boolean; segment: string }) {
  const router = useRouter();
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!jobId) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/competitors/insights?id=${jobId}`, { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const body = (await res.json()) as Job;
      setJob(body);
      if (body.status !== "running") {
        setJobId(null);
        if (body.status === "done") router.refresh();
        else setError(body.error ?? "The report failed.");
      }
    }, 4_000);
    return () => clearInterval(timer);
  }, [jobId, router]);

  async function run() {
    setError(null);
    setJob(null);
    try {
      const res = await fetch("/api/competitors/insights", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ segment }) });
      const body = await res.json();
      if (res.status === 409 && body.id) setJobId(body.id);
      else if (!res.ok) throw new Error(body.error ?? "Could not start the report.");
      else setJobId(body.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const busy = jobId !== null;
  const lastStep = job?.steps.at(-1)?.msg;
  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" onClick={run} disabled={busy} className={BTN_PRIMARY}>
        {busy ? "Writing the report…" : hasReport ? "Refresh report" : "Generate report"}
      </button>
      {busy && <p className="max-w-80 text-right text-xs text-foreground-muted">{lastStep ?? "Starting…"} (about a minute)</p>}
      {error && <p className="max-w-80 text-right text-xs text-critical">{error}</p>}
    </div>
  );
}
