import { formatNumber, formatPercent } from "@/lib/analytics/format";

export type FunnelStage = { label: string; value: number };

/**
 * Simple 3-stage funnel (impressions -> clicks -> leads). Single hue with an opacity
 * ramp for stage order, not a categorical palette — these are sequential stages of one
 * metric, not separate series.
 */
export function FunnelChart({ stages }: { stages: FunnelStage[] }) {
  const max = Math.max(1, ...stages.map((s) => s.value));

  return (
    <div className="flex flex-col gap-3">
      {stages.map((stage, i) => {
        const widthPct = Math.max(4, Math.round((stage.value / max) * 100));
        const prev = i > 0 ? stages[i - 1] : null;
        const conversionFromPrev = prev && prev.value > 0 ? stage.value / prev.value : null;
        return (
          // Phones: label and numbers share a line above a full-width bar — squeezed between them
          // the bar was ~50px wide and small stages became 2px stubs. From sm, one row as before.
          <div key={stage.label} className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:flex-nowrap">
            <span className="min-w-0 flex-1 text-xs text-foreground-muted sm:w-24 sm:flex-none">{stage.label}</span>
            <div className="order-last h-6 basis-full rounded bg-border/40 sm:order-none sm:flex-1">
              <div
                className="h-6 rounded"
                style={{ width: `${widthPct}%`, backgroundColor: "var(--chart-1)", opacity: 1 - i * 0.25 }}
              />
            </div>
            <span className="shrink-0 text-right text-xs font-medium tabular-nums sm:w-16">
              {formatNumber(stage.value)}
            </span>
            <span className="w-12 shrink-0 text-right text-xs text-foreground-muted tabular-nums">
              {conversionFromPrev != null ? formatPercent(conversionFromPrev) : ""}
            </span>
          </div>
        );
      })}
    </div>
  );
}
