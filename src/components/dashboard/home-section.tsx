import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * One Home section: an anchor target for the sticky chip nav, with its heading.
 *
 * Scroll offset: html already has scroll-padding-top 4rem (globals.css). On phones the sticky
 * header (56px) plus the sticky nav (56px) cover 112px = 64 + scroll-mt-12 (48). From lg the
 * header scrolls away and only the nav (56px) sticks, so the 64px alone lands just below it.
 */
export function HomeSection({
  id,
  title,
  action,
  children,
  className,
}: {
  id: string;
  title: string;
  /** Right-aligned extra beside the heading, e.g. a link or an "as of" note. */
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = `${id}-heading`;
  return (
    <section id={id} aria-labelledby={headingId} className={cn("flex scroll-mt-12 flex-col gap-3 lg:scroll-mt-0", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">
          {title}
        </h2>
        {action && <div className="min-w-0 text-sm text-foreground-muted">{action}</div>}
      </div>
      {children}
    </section>
  );
}
