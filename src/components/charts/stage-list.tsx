import Link from "next/link";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { TONE_COLOR, countText } from "@/components/charts/theme";
import { HOME_LABELS } from "@/lib/dashboard/labels";

/** One stage of a pipeline, e.g. "waiting to send", with what is in it right now. */
export type StageRow = {
  key: string;
  label: string;
  count: number;
  /** Formatted count; defaults to the plain number. */
  countText?: string;
  /** Formatted money in the stage, e.g. "750 ₾". */
  amountText?: string;
  /** Muted line under the label, e.g. "oldest 3 days". */
  note?: string;
  /** Drill-down; the whole row becomes a ≥40px tap target. */
  href?: string;
};

/**
 * A pipeline as server HTML (delivery: needs details → not sent → checking → at Westore → on the
 * way → returning): label, count and money as text, plus a bar proportional to the count.
 *
 * One hue for every bar. The rows' order already says the sequence, and an ordinal ramp across
 * six steps can't keep both its palest step ≥2:1 on the surface and its steps apart, so colour is
 * not asked to carry order here. Zero stages stay listed: an empty stage is information.
 */
export function StageList({
  stages,
  empty = HOME_LABELS.common.empty,
  ariaLabel,
  className,
}: {
  stages: StageRow[];
  /** Shown instead of the list when there are no stages at all; defaults to the dictionary's. */
  empty?: string;
  ariaLabel?: string;
  className?: string;
}) {
  if (!stages.length) return <p className={cn("text-sm text-foreground-muted", className)}>{empty}</p>;
  const max = Math.max(1, ...stages.map((s) => s.count));
  return (
    <ol aria-label={ariaLabel} className={cn("flex flex-col gap-1", className)}>
      {stages.map((stage) => {
        const pct = stage.count > 0 ? Math.max(2, Math.round((stage.count / max) * 100)) : 0;
        const body = (
          <>
            <span className="min-w-0 flex-1">
              <span className="block text-sm [overflow-wrap:anywhere]">{stage.label}</span>
              {stage.note && (
                <span className="block text-xs text-foreground-muted [overflow-wrap:anywhere]">{stage.note}</span>
              )}
            </span>
            <span className="shrink-0 text-right text-sm whitespace-nowrap tabular-nums">
              <span className="font-medium">{stage.countText ?? countText(stage.count)}</span>
              {stage.amountText && <span className="ml-2 text-xs text-foreground-muted">{stage.amountText}</span>}
            </span>
            {stage.href && <Icon name="chevronRight" className="shrink-0 text-foreground-muted" />}
            <span aria-hidden className="h-2 basis-full rounded-full bg-border/40">
              <span className="block h-2 rounded-full" style={{ width: `${pct}%`, background: TONE_COLOR.primary }} />
            </span>
          </>
        );
        const rowClass = "flex flex-wrap items-center gap-x-3 gap-y-1.5 py-1.5";
        return (
          <li key={stage.key}>
            {stage.href ? (
              <Link
                href={stage.href}
                className={cn(rowClass, "-mx-2 min-h-10 rounded-lg px-2 hover:bg-background active:bg-border/40")}
              >
                {body}
              </Link>
            ) : (
              <div className={rowClass}>{body}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}
