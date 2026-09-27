"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_SECONDARY, BTN_XS, INPUT } from "@/components/ui/styles";

export type KeywordRow = {
  id: string;
  term: string;
  source: string;
  enabled: boolean;
  lastResultCount: number | null;
  competitorHits: number;
  lastRunAt: string | null;
};

const SOURCE_LABEL: Record<string, string> = { seed: "starter", expanded: "found by Gemini", manual: "added by you" };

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

  async function toggle(k: KeywordRow) {
    setBusy(k.id);
    try {
      await fetch(`/api/competitors/keywords/${k.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !k.enabled }),
      });
      router.refresh();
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
      <ul className="flex flex-wrap gap-2">
        {keywords.map((k) => (
          <li key={k.id} className={cn("flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-sm", !k.enabled && "opacity-50")}>
            <span className="font-medium">{k.term}</span>
            <Badge variant={k.competitorHits > 0 ? "success" : "neutral"} title="Competitors this term surfaced">
              {k.competitorHits}
            </Badge>
            <span className="text-xs text-foreground-muted">
              {k.lastRunAt === null ? "not run yet" : `${k.lastResultCount ?? 0} ads`} · {SOURCE_LABEL[k.source] ?? k.source}
            </span>
            <button type="button" onClick={() => toggle(k)} disabled={busy === k.id} className={cn(BTN_XS, "ml-1")}>
              {k.enabled ? "Pause" : "Resume"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
