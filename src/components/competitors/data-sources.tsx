import type { CapabilityBadge, CapabilityView } from "@/lib/meta/sources";
import { cn } from "@/lib/utils";
import { timeAgo } from "@/lib/analytics/format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataSourcesRecheck } from "@/components/competitors/data-sources-recheck";

const BADGES: Record<CapabilityBadge, { variant: "success" | "warning" | "critical" | "neutral" | "accent"; label: string }> = {
  ok: { variant: "success", label: "Working" },
  partial: { variant: "warning", label: "Partial" },
  needs_setup: { variant: "accent", label: "Needs setup" },
  not_available: { variant: "neutral", label: "Not available" },
  error: { variant: "critical", label: "Check failed" },
  unchecked: { variant: "neutral", label: "Not checked" },
};

/**
 * What Meta lets the app read right now, per source: status, what it gives us, and the owner steps
 * that unlock it (from lib/meta/sources.ts listCapabilities). Plain list, so it reads the same on a
 * phone; unlock steps stay folded until asked for.
 */
export function DataSources({ sources }: { sources: CapabilityView[] }) {
  const groups = new Map<string, CapabilityView[]>();
  for (const s of sources) groups.set(s.groupLabel, [...(groups.get(s.groupLabel) ?? []), s]);
  const count = (badge: CapabilityBadge) => sources.filter((s) => s.badge === badge).length;
  const served = sources.find((s) => s.apiVersionServed)?.apiVersionServed ?? null;
  const requested = sources.find((s) => s.apiVersionRequested)?.apiVersionRequested ?? null;
  const tally = [
    `${count("ok")} of ${sources.length} working`,
    count("partial") && `${count("partial")} partial`,
    count("needs_setup") && `${count("needs_setup")} need setup`,
    count("not_available") && `${count("not_available")} not available`,
    count("error") && `${count("error")} failed`,
    count("unchecked") && `${count("unchecked")} not checked`,
  ].filter(Boolean);

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle>Meta data sources</CardTitle>
          <p className="mt-1 text-xs text-foreground-muted">{tally.join(" · ")}</p>
        </div>
        <DataSourcesRecheck />
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {served && requested && served !== requested && (
          <p className="rounded-md bg-border/40 px-3 py-2 text-xs text-foreground-muted">
            Meta answers with Graph API {served}; the app asks for {requested}, which Meta has retired and upgrades silently.
          </p>
        )}
        {[...groups].map(([label, items]) => (
          <section key={label} className="flex flex-col">
            <h4 className="text-xs font-medium uppercase tracking-wide text-foreground-muted">{label}</h4>
            <ul className="divide-y divide-border">
              {items.map((s) => (
                <SourceRow key={s.id} source={s} />
              ))}
            </ul>
          </section>
        ))}
      </CardContent>
    </Card>
  );
}

function SourceRow({ source: s }: { source: CapabilityView }) {
  const badge = BADGES[s.badge];
  const showSummary = s.badge !== "ok" || s.group === "access";
  const showSteps = s.badge !== "ok" && s.badge !== "unchecked" && s.howToUnlock.length > 0 && !s.notAvailableReason;
  return (
    <li className="flex flex-col gap-1 py-3">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-sm font-medium">{s.label}</p>
        <Badge variant={badge.variant} className="shrink-0">
          {badge.label}
        </Badge>
      </div>
      <p className="text-xs text-foreground-muted">{s.whatItGives}</p>
      {showSummary && (
        <p className={cn("text-xs wrap-anywhere", s.badge === "error" ? "text-critical" : "text-foreground")}>
          {s.notAvailableReason ?? s.summary}
        </p>
      )}
      {showSteps && (
        <details className="text-xs">
          <summary className="cursor-pointer select-none py-1 text-accent">How to unlock</summary>
          <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5 text-foreground-muted">
            {s.howToUnlock.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          {s.message && (
            <p className="mt-2 text-foreground-muted wrap-anywhere">
              Meta said: “{s.message}”
              {s.code !== null && ` (code ${s.code}${s.subcode !== null ? `/${s.subcode}` : ""})`}
            </p>
          )}
        </details>
      )}
      <p className="text-xs text-foreground-muted" suppressHydrationWarning>
        {s.checkedAt ? `${s.token === null ? "Last scan" : "Checked"} ${timeAgo(new Date(s.checkedAt))}` : "Never checked"}
      </p>
    </li>
  );
}
