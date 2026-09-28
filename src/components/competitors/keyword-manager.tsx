"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_SECONDARY, BTN_XS, INPUT } from "@/components/ui/styles";

/** One search term with its coverage — the shape of getCoverageSummary().keywords (lib/competitors/coverage.ts). */
export type KeywordRow = {
  id: string;
  term: string;
  source: string;
  enabled: boolean;
  competitorHits: number;
  lastRunAt: string | Date | null;
  /** Live matches the Ad Library counted on the last run. */
  total?: number | null;
  /** Ads actually read on the last run. */
  read?: number | null;
  /** The last run listed every match (has_next_page=false). */
  complete?: boolean | null;
  /** Advertisers the Ad Library's advertiser filter lists for the term. */
  advertisers?: number | null;
  /** Older name for `total`, from pages that predate the coverage summary. */
  lastResultCount?: number | null;
};

/** coverage.ts AUTO_OFF_SOURCE — that module is server-only. */
const AUTO_OFF = "auto_off";
const SOURCE_LABEL: Record<string, string> = {
  seed: "starter",
  expanded: "found by Gemini",
  manual: "added by you",
  [AUTO_OFF]: "switched off by the scan",
};

function Coverage({ k }: { k: KeywordRow }) {
  const total = k.total ?? k.lastResultCount ?? null;
  if (k.lastRunAt === null) return <Badge>not run yet</Badge>;
  if (k.complete === true) {
    return (
      <Badge variant="success" title="The last search listed every live ad matching this term">
        {k.read ?? total}/{total ?? "?"} read · complete
      </Badge>
    );
  }
  if (k.complete === false) {
    return (
      <Badge variant="warning" title="Live ads the Ad Library counts vs ads read on the last run; big terms are read in full once a week">
        {k.read ?? "?"} of {total ?? "?"} read
      </Badge>
    );
  }
  return <Badge>{total ?? 0} live ads</Badge>;
}

export function KeywordManager({ keywords }: { keywords: KeywordRow[] }) {
  const router = useRouter();
  const [term, setTerm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy("add");
    try {
      const res = await fetch("/api/competitors/keywords", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ term }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not add it.");
      setTerm("");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function setEnabled(k: KeywordRow, enabled: boolean) {
    setBusy(k.id);
    setError(null);
    try {
      const res = await fetch(`/api/competitors/keywords/${k.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Could not change it.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <form onSubmit={add} className="flex gap-2">
        <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Add a search term, e.g. ფოტოხაფანგი" className={INPUT} />
        <button type="submit" disabled={busy === "add" || term.trim().length < 2} className={cn(BTN_SECONDARY, "shrink-0")}>
          Add
        </button>
      </form>
      {error && <p className="text-sm text-critical">{error}</p>}
      <ul className="flex flex-col divide-y divide-border">
        {keywords.map((k) => {
          const autoOff = k.source === AUTO_OFF;
          return (
            <li key={k.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className={cn("flex min-w-0 flex-col gap-1.5", !k.enabled && !autoOff && "opacity-60")}>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-medium wrap-anywhere">{k.term}</span>
                  <span className="text-xs text-foreground-muted">
                    {SOURCE_LABEL[k.source] ?? k.source}
                    {!k.enabled && !autoOff ? " · paused" : ""}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Coverage k={k} />
                  {k.advertisers !== undefined && k.advertisers !== null && (
                    <Badge title="Advertisers the Ad Library's own advertiser filter lists for this term">{k.advertisers} advertisers</Badge>
                  )}
                  <Badge variant={k.competitorHits > 0 ? "success" : "neutral"} title="Competitors this term has surfaced">
                    {k.competitorHits} {k.competitorHits === 1 ? "competitor" : "competitors"}
                  </Badge>
                </div>
                {autoOff && (
                  <p className="text-xs text-warning">
                    Found no competitor in 5 complete searches, so scans skip it. Turn it back on to keep searching it.
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setEnabled(k, !k.enabled)}
                disabled={busy === k.id}
                className={cn(BTN_XS, "w-fit shrink-0")}
              >
                {autoOff ? "Turn back on" : k.enabled ? "Pause" : "Resume"}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
