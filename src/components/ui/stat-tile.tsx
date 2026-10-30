import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";

/**
 * Whether a change is good news. Not the same as its direction: rising ad spend or cost per sale
 * is up but bad. Without a tone the tile keeps its old colouring (up green, down red).
 */
type DeltaTone = "good" | "bad" | "neutral";

type StatTileDelta = {
  value: string;
  direction: "up" | "down" | "flat";
  tone?: DeltaTone;
  /** Read instead of the arrow, e.g. "up 12% on the previous 30 days, good". */
  srLabel?: string;
};

type StatTileProps = {
  label: string;
  value: string;
  delta?: StatTileDelta | null;
  caption?: string;
  emptyState?: string;
  /** Grid placement, e.g. letting an odd last tile span a two-column phone row. */
  className?: string;
  /** Makes the whole tile a drill-down link, with a chevron. */
  href?: string;
  /** Beside the label, e.g. an "estimate" badge. Must not be interactive when `href` is set. */
  badge?: ReactNode;
  /**
   * Under the value, e.g. a <Sparkline className="mt-2" />. It brings its own top spacing, so one
   * hidden on phones (`hidden sm:block`) leaves no empty gap there.
   */
  sparkline?: ReactNode;
};

// --success is too light for small text on white; --success-text exists for exactly this.
const DELTA_TONE: Record<DeltaTone, string> = {
  good: "text-success-text",
  bad: "text-critical",
  neutral: "text-foreground-muted",
};

export function StatTile({ label, value, delta, caption, emptyState, className, href, badge, sparkline }: StatTileProps) {
  // The plain header is kept as it always was; only a badge or a link needs the flex row (and a
  // shrinkable, wrapping title beside the chevron).
  const header =
    badge || href ? (
      <CardHeader className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <CardTitle className="min-w-0 [overflow-wrap:anywhere]">{label}</CardTitle>
          {badge}
        </div>
        {href && <Icon name="chevronRight" className="mt-0.5 shrink-0 text-foreground-muted" />}
      </CardHeader>
    ) : (
      <CardHeader>
        <CardTitle>{label}</CardTitle>
      </CardHeader>
    );

  const card = (
    <Card
      className={
        href ? "h-full transition-colors group-hover:border-accent/40 group-active:bg-border/40 motion-reduce:transition-none" : className
      }
    >
      {header}
      <CardContent>
        {emptyState ? (
          // A half-width phone tile is ~124px inside: one long word (Georgian runs long) must
          // break rather than spill past the card and widen the page.
          <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{emptyState}</p>
        ) : (
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-xl font-semibold tabular-nums sm:text-2xl">{value}</span>
            {delta && (
              <span
                className={cn(
                  "text-xs font-medium whitespace-nowrap tabular-nums",
                  delta.tone
                    ? DELTA_TONE[delta.tone]
                    : [
                        delta.direction === "up" && "text-success",
                        delta.direction === "down" && "text-critical",
                        delta.direction === "flat" && "text-foreground-muted",
                      ],
                )}
              >
                {delta.srLabel ? (
                  <>
                    <span aria-hidden>
                      {delta.direction === "up" ? "↑" : delta.direction === "down" ? "↓" : "→"} {delta.value}
                    </span>
                    <span className="sr-only">{delta.srLabel}</span>
                  </>
                ) : (
                  <>
                    {delta.direction === "up" ? "↑" : delta.direction === "down" ? "↓" : "→"}{" "}
                    {delta.value}
                  </>
                )}
              </span>
            )}
          </div>
        )}
        {caption && <p className="mt-1 text-xs text-foreground-muted [overflow-wrap:anywhere]">{caption}</p>}
        {sparkline}
      </CardContent>
    </Card>
  );

  if (!href) return card;
  return (
    // The tile's grid placement moves to the link, which is now the grid item.
    <Link
      href={href}
      className={cn(
        "group block rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        className,
      )}
    >
      {card}
    </Link>
  );
}
