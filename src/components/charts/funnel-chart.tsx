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
          <div key={stage.label} className="flex items-center gap-3">
            <span className="w-24 shrink-0 text-xs text-foreground-muted">{stage.label}</span>
            <div className="h-6 flex-1 rounded bg-border/40">
              <div
                className="h-6 rounded"
                style={{ width: `${widthPct}%`, backgroundColor: "var(--chart-1)", opacity: 1 - i * 0.25 }}
              />
            </div>
            <span className="w-16 shrink-0 text-right text-xs font-medium tabular-nums">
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
