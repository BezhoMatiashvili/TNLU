import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { StatTile } from "@/components/ui/stat-tile";
import { Sparkline } from "@/components/charts/sparkline";
import { KPI_GRID, KpiStripSkeleton } from "@/components/dashboard/skeletons";
import { loadKpiStrip } from "@/lib/dashboard/kpis";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import type { PeriodKey } from "@/lib/dashboard/period";

/**
 * Home's Summary: the eight KPI tiles (design S1) and the footnotes that say what the numbers
 * leave out — backfilled history, test orders, the 24 Oct tracking start. The view model
 * (lib/dashboard/kpis) already formats every value and says "—" for unknown, so nothing here
 * turns a missing figure into 0.
 *
 * Every tile is a link (drill-down to its section or page). Sparklines are decorative and only
 * from sm up: on a two-column phone grid they crowd the value, and the delta already says which
 * way the period went.
 */
export async function KpiStrip({ period }: { period: PeriodKey }) {
  const { tiles, notes } = await loadKpiStrip(period);
  return (
    <div className="flex flex-col gap-3">
      <div className={KPI_GRID}>
        {tiles.map((tile) => (
          <StatTile
            key={tile.key}
            label={tile.label}
            value={tile.value}
            delta={tile.delta}
            caption={tile.caption ?? undefined}
            emptyState={tile.emptyState ?? undefined}
            href={tile.href}
            badge={
              // Not when the label already says it ("მოგება (დაახლ.)" needs no second "დაახლ.").
              tile.badge && !tile.label.includes(tile.badge) ? (
                // "Incomplete" (a cost is unknown) asks for attention; "estimate" is just a tag.
                <Badge variant={tile.badge === HOME_LABELS.common.incomplete ? "warning" : "neutral"}>{tile.badge}</Badge>
              ) : undefined
            }
            // The margin rides on the sparkline itself, so the phone tile (no sparkline) keeps the skeleton's height.
            sparkline={tile.sparkline ? <Sparkline values={tile.sparkline} className="mt-2 hidden sm:block" /> : undefined}
          />
        ))}
      </div>
      <SectionNotes notes={notes} />
    </div>
  );
}

/** The strip's placeholder: the tiles plus two footnote lines, so the notes don't push the page down. */
export function KpiStripFallback() {
  return (
    <div className="flex flex-col gap-3" aria-hidden>
      <KpiStripSkeleton />
      <div className="flex flex-col gap-1">
        {["w-64", "w-48"].map((width) => (
          <div key={width} className="flex h-4 items-center">
            <Skeleton className={cn("h-2.5 max-w-full", width)} />
          </div>
        ))}
      </div>
    </div>
  );
}

// --- Shared by the section cards (this slice may not add files, so they live with the first section) ---

/**
 * A text link sized for a thumb without adding visual height (-my-3 + min-h-10). Kept up to lg,
 * not just sm: a 768px tablet is a touch screen too (the plan's phone audit includes 768).
 */
export const INLINE_LINK =
  "-my-3 inline-flex min-h-10 items-center gap-1 text-accent hover:underline lg:my-0 lg:min-h-0";

/**
 * Footnotes under a section: what a number leaves out and why. Plain text from the view model,
 * always visible (never behind a tooltip), muted so it doesn't compete with the figures.
 */
export function SectionNotes({ notes, className }: { notes: readonly string[]; className?: string }) {
  if (notes.length === 0) return null;
  return (
    <ul className={cn("flex flex-col gap-1 text-xs text-foreground-muted", className)}>
      {notes.map((note, i) => (
        <li key={`${i}:${note}`} className="[overflow-wrap:anywhere]">
          {note}
        </li>
      ))}
    </ul>
  );
}

export type KeyValueItem = { key: string; label: string; valueText: string };

/**
 * Label → value rows (delivery figures, Westore money, ad efficiency). The value may wrap at its
 * spaces on a narrow phone; amounts themselves can't split (formatGel joins "₾" with a no-break
 * space).
 */
export function KeyValueList({ items, className }: { items: readonly KeyValueItem[]; className?: string }) {
  if (items.length === 0) return null;
  return (
    <dl className={cn("flex flex-col divide-y divide-border", className)}>
      {items.map((item) => (
        <div key={item.key} className="flex items-baseline justify-between gap-3 py-2 first:pt-0 last:pb-0">
          <dt className="min-w-0 text-sm text-foreground-muted [overflow-wrap:anywhere]">{item.label}</dt>
          <dd className="max-w-[60%] text-right text-sm font-medium tabular-nums">{item.valueText}</dd>
        </div>
      ))}
    </dl>
  );
}
