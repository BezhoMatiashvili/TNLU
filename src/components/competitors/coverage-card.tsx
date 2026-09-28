import { Badge } from "@/components/ui/badge";
import { formatNumber } from "@/lib/analytics/format";

/** The coverage contract (lib/competitors/coverage.ts, collector-owned), restated structurally. */
export type CoverageView = {
  pages: { pageId: string; name: string; total: number | null; read: number | null; complete: boolean | null; lastCompleteAt: Date | string | null }[];
  keywords: { id: string; term: string; total: number | null; read: number | null; complete: boolean | null; advertisers: number | null; competitorHits: number }[];
  totals: { competitors: number; completeCompetitors: number; liveCompetitorAds: number; advertisersDiscovered: number };
};

export function coveragePct(c: CoverageView): number | null {
  return c.totals.competitors ? Math.round((c.totals.completeCompetitors / c.totals.competitors) * 100) : null;
}

function Status({ complete }: { complete: boolean | null }) {
  if (complete === null) return <Badge>not walked yet</Badge>;
  return complete ? <Badge variant="success">complete</Badge> : <Badge variant="warning">partial</Badge>;
}

/** Did we read EVERY live ad of each competitor and search term? Losers are only trusted from complete reads. */
export function CoverageCard({ coverage }: { coverage: CoverageView }) {
  const pages = [...coverage.pages].sort((a, b) => Number(a.complete ?? -1) - Number(b.complete ?? -1) || (b.total ?? 0) - (a.total ?? 0));
  const keywords = [...coverage.keywords].sort((a, b) => b.competitorHits - a.competitorHits).slice(0, 8);
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-foreground-muted">
        {formatNumber(coverage.totals.completeCompetitors)} of {formatNumber(coverage.totals.competitors)} competitors fully read ·{" "}
        {formatNumber(coverage.totals.liveCompetitorAds)} live competitor ads · {formatNumber(coverage.totals.advertisersDiscovered)} advertisers discovered
      </p>
      <ul className="flex flex-col divide-y divide-border">
        {pages.slice(0, 12).map((p) => (
          <li key={p.pageId} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
            <a href={`/competitors/advertisers/${p.pageId}`} className="min-w-0 text-accent hover:underline [overflow-wrap:anywhere]">
              {p.name}
            </a>
            <span className="flex items-center gap-2 text-xs tabular-nums text-foreground-muted">
              {p.read ?? "—"} / {p.total ?? "—"} ads read <Status complete={p.complete} />
            </span>
          </li>
        ))}
      </ul>
      {keywords.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-medium text-foreground-muted">Search terms</p>
          <ul className="flex flex-wrap gap-1.5">
            {keywords.map((k) => (
              <li key={k.id}>
                <Badge variant={k.complete ? "success" : k.complete === false ? "warning" : "neutral"}>
                  {k.term} · {k.read ?? "—"}/{k.total ?? "—"}
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
