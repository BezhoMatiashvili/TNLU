"use client";

import { useOptimistic, useTransition, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { HOME_LABELS } from "@/lib/dashboard/labels";

export type SectionNavItem = { id: string; label: string };
export type PeriodOption = { key: string; label: string };

/**
 * Home's sticky bar: the period select first (the one filter, scoping every section below it),
 * then a sideways-scrolling row of chips that jump to each section.
 *
 * Exactly h-14 (56px), sticky under the 56px phone header (top-14) and at the top from lg,
 * where the header is static — HomeSection's scroll margins are worked out from that height,
 * so chips never wrap (whitespace-nowrap, shrink-0). It bleeds to main's edges (-mx-4/-mx-6
 * matches main's padding) and sits below the header (z-10 vs z-20).
 */
export function HomeSectionNav({
  period,
  periods,
  items,
  badges,
  label = HOME_LABELS.navAria,
  periodLabel = HOME_LABELS.periodLabel,
}: {
  period: string;
  periods: PeriodOption[];
  items: SectionNavItem[];
  /** Extra content inside a chip, keyed by section id, e.g. the to-do count streamed in. */
  badges?: Record<string, ReactNode>;
  /** aria-label of the nav; defaults to the dictionary's. */
  label?: string;
  /** aria-label of the period select; defaults to the dictionary's "პერიოდი". */
  periodLabel?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();
  // A controlled select would snap back to the old period until the new page arrives.
  const [shown, setShown] = useOptimistic(period);

  function choose(next: string) {
    startTransition(() => {
      setShown(next);
      // scroll:false keeps the owner's place; sections re-stream into same-height skeletons.
      router.push(`${pathname}?p=${encodeURIComponent(next)}`, { scroll: false });
    });
  }

  return (
    <nav
      aria-label={label}
      aria-busy={pending}
      className="sticky top-14 z-10 -mx-4 flex h-14 items-center gap-2 border-b border-border bg-surface px-4 md:-mx-6 md:px-6 lg:top-0"
    >
      <select
        value={shown}
        onChange={(event) => choose(event.target.value)}
        aria-label={periodLabel}
        className={cn(
          "min-h-10 shrink-0 rounded-md border border-border bg-background px-2 text-sm font-medium transition-opacity outline-none focus:border-accent",
          pending && "opacity-60",
        )}
      >
        {periods.map((p) => (
          <option key={p.key} value={p.key}>
            {p.label}
          </option>
        ))}
      </select>
      <ul className="scroll-shadow-x flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((item) => (
          <li key={item.id} className="shrink-0">
            <a
              href={`#${item.id}`}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-sm whitespace-nowrap hover:border-accent active:bg-border/40"
            >
              {item.label}
              {badges?.[item.id]}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** A count pill for a chip (e.g. open to-dos). Status tones are fine here: it's a badge, not a chart. */
export function NavCountBadge({
  count,
  tone = "neutral",
  srLabel,
}: {
  count: number;
  tone?: "critical" | "warning" | "neutral";
  /** e.g. "3 open items", read instead of the bare number. */
  srLabel?: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-semibold tabular-nums",
        tone === "critical" && "bg-critical/10 text-critical",
        tone === "warning" && "bg-warning/10 text-warning",
        tone === "neutral" && "bg-border/60 text-foreground-muted",
      )}
    >
      <span aria-hidden={srLabel ? true : undefined}>{count}</span>
      {srLabel && <span className="sr-only">{srLabel}</span>}
    </span>
  );
}
