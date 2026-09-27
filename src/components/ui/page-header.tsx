import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ExpandableText } from "@/components/ui/expandable-text";

/**
 * Title block for dashboard pages: optional back link, h1 (with badges beside it), description,
 * and either `actions` or a `toolbar` (a page uses one or the other).
 *
 * - `actions`: compact buttons ("Add order") — they stay on the title row at every width.
 * - `toolbar`: a wide control (a date-range picker) — its own full-width row under the
 *   description on phones, the right-hand column from `sm` up.
 *
 * On phones the description clamps to two lines behind "More" so the page's content starts on
 * the first screen. `description` must be inline content (it renders inside a <p>).
 */
export function PageHeader({
  title,
  badges,
  description,
  actions,
  toolbar,
  back,
  className,
}: {
  title: ReactNode;
  badges?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  toolbar?: ReactNode;
  back?: { href: string; label: ReactNode };
  className?: string;
}) {
  return (
    <div className={cn("grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3", className)}>
      <div className="min-w-0">
        {back && (
          // -my-2 + min-h-10: a thumb-sized target on phones without adding visual height.
          <Link
            href={back.href}
            className="-my-2 inline-flex min-h-10 items-center text-sm text-accent hover:underline sm:my-0 sm:min-h-0"
          >
            ← {back.label}
          </Link>
        )}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* overflow-wrap:anywhere — some real campaign names are 100-char URLs with no break points. */}
          <h1 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">{title}</h1>
          {badges}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}
      {description && (
        <ExpandableText className="col-span-2 -mt-2.5 text-sm text-foreground-muted sm:col-span-1 sm:col-start-1">
          {description}
        </ExpandableText>
      )}
      {toolbar && (
        <div className="col-span-2 sm:col-span-1 sm:col-start-2 sm:row-span-2 sm:row-start-1">{toolbar}</div>
      )}
    </div>
  );
}
