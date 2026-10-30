import { getSyncStatusByType, SYNC_TYPES } from "@/lib/analytics/metrics";
import { timeAgo } from "@/lib/analytics/format";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";

const STALE_AFTER_HOURS = 48;
// A regular poll's jobs finish in seconds; `sync:backfill-history` is the one
// legitimate case that can run long. An hour comfortably covers a real backfill
// while still catching a crashed/killed process well before STALE_AFTER_HOURS
// would otherwise hide it — "running" forever, since finishedAt never gets set.
const RUNNING_TOO_LONG_HOURS = 1;
const LABELS: Record<string, string> = {
  page: "Page",
  ads: "Ads",
  leads: "Leads",
  conversations: "Conversations",
  comments: "Comments",
  westore: "Westore",
};
// Westore syncs every 10 minutes, so an hour without a run already means it has stopped.
const STALE_AFTER_HOURS_BY_TYPE: Record<string, number> = { westore: 1 };
// Which problem the one-line phone summary names first; 0 = not a problem (a sync still inside
// RUNNING_TOO_LONG_HOURS is fine).
const SEVERITY = { error: 3, stale: 2, never: 1, running: 0, fresh: 0 } as const;

export async function FreshnessBanner() {
  const statuses = await getSyncStatusByType();
  const now = new Date();

  const allRows = statuses.map((s, i) => {
    const type = SYNC_TYPES[i];
    if (!s) return { type, state: "never" as const, run: null };
    const hoursOld = (now.getTime() - s.startedAt.getTime()) / 3_600_000;
    if (s.status === "error") return { type, state: "error" as const, run: s };
    if (s.status === "running") {
      if (hoursOld > RUNNING_TOO_LONG_HOURS) return { type, state: "stale" as const, run: s };
      return { type, state: "running" as const, run: s };
    }
    if (hoursOld > (STALE_AFTER_HOURS_BY_TYPE[type] ?? STALE_AFTER_HOURS)) return { type, state: "stale" as const, run: s };
    return { type, state: "fresh" as const, run: s };
  });

  // Westore is optional: a sync that has never run just means it isn't connected, not a problem.
  const rows = allRows.filter((r) => r.type !== "westore" || r.run !== null);

  const issues = rows
    .filter((r) => SEVERITY[r.state] > 0)
    .sort((a, b) => SEVERITY[b.state] - SEVERITY[a.state]);
  const hasIssue = issues.length > 0;
  const worst = issues[0];

  const statusIcon = (
    <Icon name={hasIssue ? "alertCircle" : "checkCircle"} className={hasIssue ? "text-warning" : "text-success"} />
  );
  const stateBadge = (r: (typeof rows)[number]) => (
    <>
      {r.state === "never" && <Badge variant="neutral">never synced</Badge>}
      {r.state === "running" && <Badge variant="accent">syncing…</Badge>}
      {r.state === "error" && (
        <Badge variant="critical">error · {r.run ? timeAgo(r.run.startedAt, now) : ""}</Badge>
      )}
      {r.state === "stale" && (
        <Badge variant="warning">stale · {r.run ? timeAgo(r.run.startedAt, now) : ""}</Badge>
      )}
      {r.state === "fresh" && (
        <Badge variant="success">{r.run ? timeAgo(r.run.startedAt, now) : ""}</Badge>
      )}
    </>
  );

  return (
    <div>
      {/* On a phone the five sources wrapped into 3-4 ragged lines above the numbers. Instead:
          one line — the worst source, or all clear — that opens to the full list. */}
      <details className="group rounded-lg border border-border bg-surface text-xs sm:hidden">
        <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
          {/* The row is an inner span: older WebKit won't make a <summary> itself a flex container. */}
          <span className="flex min-h-10 items-center gap-2 px-4">
            {statusIcon}
            <span className="sr-only">Data freshness:</span>
            <span className="min-w-0 flex-1 truncate">
              {worst ? (
                <>
                  <span className="text-foreground-muted">{LABELS[worst.type]}:</span> {stateBadge(worst)}
                  {issues.length > 1 && <span className="text-foreground-muted"> +{issues.length - 1} more</span>}
                </>
              ) : (
                <span className="font-medium text-foreground-muted">All data fresh</span>
              )}
            </span>
            <Icon
              name="chevronDown"
              className="shrink-0 text-foreground-muted transition-transform group-open:rotate-180 motion-reduce:transition-none"
            />
          </span>
        </summary>
        <ul className="flex flex-col gap-2 border-t border-border px-4 py-3">
          {rows.map((r) => (
            <li key={r.type} className="flex items-center justify-between gap-3">
              <span className="text-foreground-muted">{LABELS[r.type]}</span>
              {stateBadge(r)}
            </li>
          ))}
        </ul>
      </details>

      <div className="hidden flex-wrap items-center gap-3 rounded-lg border border-border bg-surface px-4 py-2 text-xs sm:flex">
        <span className="flex items-center gap-1 font-medium text-foreground-muted">
          {statusIcon}
          Data freshness
        </span>
        {rows.map((r) => (
          <span key={r.type} className="flex items-center gap-1">
            <span className="text-foreground-muted">{LABELS[r.type]}:</span>
            {stateBadge(r)}
          </span>
        ))}
      </div>
    </div>
  );
}
