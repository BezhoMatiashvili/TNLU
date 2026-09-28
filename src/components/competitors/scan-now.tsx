"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_PRIMARY } from "@/components/ui/styles";

export type RunSummary = {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  log: { at: string; msg: string }[];
  /** facebook.com requests the run made (the scan's scarce resource). */
  requests?: number;
  stats?: Record<string, unknown> | null;
};

/** "9/11 competitors read completely · 12 new advertisers · 2 full keyword walks" from a finished run's stats. */
function coverageLine(stats: Record<string, unknown> | null | undefined): string | null {
  if (!stats) return null;
  const n = (key: string) => (typeof stats[key] === "number" ? (stats[key] as number) : null);
  const complete = n("pagesComplete");
  const partial = n("pagesPartial");
  const parts = [
    complete !== null || partial !== null ? `${complete ?? 0}/${(complete ?? 0) + (partial ?? 0)} competitors read completely` : null,
    n("newAdvertisers") ? `${n("newAdvertisers")} new advertisers` : null,
    n("keywordWalks") ? `${n("keywordWalks")} full keyword walks` : null,
    n("stoppedDetected") ? `${n("stoppedDetected")} ads switched off` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

const STATUS_VARIANT: Record<string, "success" | "warning" | "critical" | "accent"> = {
  running: "accent",
  success: "success",
  partial: "warning",
  error: "critical",
};

/** "Scan now" plus the live log of the latest run; polls while a scan is running. */
export function ScanNow({ initialRun }: { initialRun: RunSummary | null }) {
  const router = useRouter();
  const [run, setRun] = useState<RunSummary | null>(initialRun);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(initialRun?.status === "running");

  const running = run?.status === "running";

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(async () => {
      const res = await fetch("/api/competitors/scan", { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const body = (await res.json()) as { run: RunSummary | null };
      setRun(body.run);
      if (body.run?.status !== "running" && wasRunning.current) {
        wasRunning.current = false;
        router.refresh();
      }
    }, 4_000);
    return () => clearInterval(timer);
  }, [running, router]);

  async function start() {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch("/api/competitors/scan", { method: "POST" });
      const body = await res.json();
      if (!res.ok && res.status !== 409) throw new Error(body.error ?? "Could not start the scan.");
      wasRunning.current = true;
      setRun({ id: body.runId, status: "running", startedAt: new Date().toISOString(), finishedAt: null, error: null, log: [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }

  const lines = run?.log.slice(-10) ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={start} disabled={starting || running} className={cn(BTN_PRIMARY, "w-fit")}>
          {running ? "Scanning…" : starting ? "Starting…" : "Scan now"}
        </button>
        {run && <Badge variant={STATUS_VARIANT[run.status] ?? "neutral"}>{run.status}</Badge>}
        {run && (
          <span className="text-xs text-foreground-muted">
            {running ? "started" : "last run"} {new Date(run.finishedAt ?? run.startedAt).toLocaleString()}
            {run.requests ? ` · ${run.requests} facebook.com requests` : ""}
          </span>
        )}
      </div>
      {!running && coverageLine(run?.stats) && <p className="text-sm text-foreground-muted">{coverageLine(run?.stats)}</p>}
      {error && <p className="text-sm text-critical">{error}</p>}
      {run?.error && !running && <p className="text-sm text-warning wrap-anywhere">{run.error}</p>}
      {lines.length > 0 && (
        <ul className="flex flex-col gap-1 rounded-md border border-border bg-background p-2 font-mono text-xs text-foreground-muted">
          {lines.map((line) => (
            <li key={line.at + line.msg} className="wrap-anywhere">
              <span className="text-foreground-muted/70">{new Date(line.at).toLocaleTimeString()}</span> {line.msg}
            </li>
          ))}
        </ul>
      )}
      {running && (
        <p className="text-xs text-foreground-muted">
          A scan takes 10-20 minutes: every competitor page and search term is read to the end, a few seconds between pages, then Gemini
          watches each new camera ad.
        </p>
      )}
    </div>
  );
}
