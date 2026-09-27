import Link from "next/link";
import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";

/**
 * Phone-only list (hidden from md up) standing in for a table that's too wide for a phone. Render
 * it from the same rows as the table and hide that with `<Table wrapperClassName="hidden md:block">`.
 *
 * A row with `href` is one big link, so it must hold nothing interactive — no buttons, inputs or
 * client components (row actions belong on the detail page). A row without `href` is plain content
 * and may carry simple links such as tel:/mailto:.
 */
export function MobileList({ className, ...props }: HTMLAttributes<HTMLUListElement>) {
  return <ul className={cn("divide-y divide-border md:hidden", className)} {...props} />;
}

export function MobileListItem({
  href,
  leading,
  title,
  titleClassName,
  trailing,
  children,
  className,
}: {
  href?: string;
  /** e.g. a thumbnail, vertically centred on the left. */
  leading?: ReactNode;
  title: ReactNode;
  /** Defaults to a single truncated line; pass e.g. `line-clamp-2 [overflow-wrap:anywhere]`. */
  titleClassName?: string;
  /** Right-aligned on the title line — an amount or a status badge. */
  trailing?: ReactNode;
  /** Secondary lines under the title (muted, text-sm). */
  children?: ReactNode;
  className?: string;
}) {
  const body = (
    <>
      {leading && <div className="shrink-0 self-center">{leading}</div>}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-3">
          <div className={cn("min-w-0 flex-1 font-medium", titleClassName ?? "truncate")}>{title}</div>
          {trailing && (
            <div className="shrink-0 whitespace-nowrap text-right tabular-nums">{trailing}</div>
          )}
        </div>
        {children && <div className="mt-1 space-y-1 text-sm text-foreground-muted">{children}</div>}
      </div>
      {href && (
        <Icon name="chevronRight" className="size-4 shrink-0 self-center text-foreground-muted" />
      )}
    </>
  );
  const rowClass = "-mx-2 flex min-h-14 gap-3 rounded-md px-2 py-3";

  return (
    <li className={className}>
      {href ? (
        <Link href={href} className={cn(rowClass, "active:bg-border/40")}>
          {body}
        </Link>
      ) : (
        <div className={rowClass}>{body}</div>
      )}
    </li>
  );
}

/** A wrapping row of small muted facts (badge · time · source) inside a MobileListItem. */
export function MobileListMeta({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-xs", className)}
      {...props}
    />
  );
}
