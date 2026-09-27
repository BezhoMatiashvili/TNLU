import Link from "next/link";
import { cn } from "@/lib/utils";
import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { Icon } from "@/components/ui/icon";

type Breakpoint = "sm" | "md" | "lg";

// Static strings so Tailwind can see every class it needs to generate.
const HIDE_BELOW: Record<Breakpoint, string> = {
  sm: "hidden sm:table-cell",
  md: "hidden md:table-cell",
  lg: "hidden lg:table-cell",
};
const SHOW_BELOW: Record<Breakpoint, string> = {
  sm: "sm:hidden",
  md: "md:hidden",
  lg: "lg:hidden",
};

/**
 * `className` styles the <table>; `wrapperClassName` styles the scroll container around it — use
 * that one to hide the whole table on phones (`hidden md:block`), since `display` on the <table>
 * itself would break its column layout.
 */
export function Table({
  className,
  wrapperClassName,
  ...props
}: HTMLAttributes<HTMLTableElement> & { wrapperClassName?: string }) {
  return (
    <div className={cn("scroll-shadow-x w-full overflow-x-auto overscroll-x-contain", wrapperClassName)}>
      <table className={cn("w-full border-collapse text-sm", className)} {...props} />
    </div>
  );
}

export function Thead({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <thead className={cn("border-b border-border", className)} {...props} />;
}

export function Tbody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn("divide-y divide-border", className)} {...props} />;
}

export function Tr({ className, ...props }: HTMLAttributes<HTMLTableRowElement>) {
  return <tr className={cn("hover:bg-background/60", className)} {...props} />;
}

/** `hideBelow` drops a secondary column on narrow screens; fold what matters back in with `CellMeta`. */
export function Th({
  hideBelow,
  className,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & { hideBelow?: Breakpoint }) {
  return (
    <th
      className={cn(
        "px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-foreground-muted",
        hideBelow && HIDE_BELOW[hideBelow],
        className,
      )}
      {...props}
    />
  );
}

export function Td({
  numeric,
  mono,
  hideBelow,
  className,
  ...props
}: TdHTMLAttributes<HTMLTableCellElement> & {
  numeric?: boolean;
  mono?: boolean;
  hideBelow?: Breakpoint;
}) {
  return (
    <td
      className={cn(
        "px-3 py-2",
        // nowrap so an amount like "1,250 ₾" never splits across lines in a squeezed column.
        numeric && "tabular-nums text-right whitespace-nowrap",
        mono && "font-mono text-xs",
        hideBelow && HIDE_BELOW[hideBelow],
        className,
      )}
      {...props}
    />
  );
}

/**
 * A muted secondary line inside a cell, shown only below `below` — where it carries the columns
 * hidden with `hideBelow` of the same breakpoint.
 */
export function CellMeta({
  below = "md",
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { below?: Breakpoint }) {
  return (
    <div
      className={cn(
        "mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-normal text-foreground-muted",
        SHOW_BELOW[below],
        className,
      )}
      {...props}
    />
  );
}

/**
 * Classes that turn an editable table (inputs, per-row state) into one card per row below md while
 * the real <table> stays untouched from md up. Such tables must keep a single render path — for
 * read-only lists use MobileList instead. The thead is hidden on phones, so give each input cell
 * a `STACKED.label` caption.
 */
export const STACKED = {
  wrapper: "max-md:overflow-visible max-md:bg-none",
  table: "max-md:block",
  thead: "max-md:hidden",
  tbody: "max-md:block max-md:space-y-3 max-md:divide-y-0",
  tr: "max-md:grid max-md:grid-cols-2 max-md:gap-3 max-md:rounded-lg max-md:border max-md:border-border max-md:p-3",
  td: "max-md:block max-md:p-0",
  /** A cell that spans the full card width on phones (e.g. the product picker). */
  full: "max-md:col-span-2",
  label: "mb-1 block text-xs font-medium text-foreground-muted md:hidden",
} as const;

/**
 * A Th that links to the same page with `?sort=<sortKey>&dir=<toggled>` — server-driven
 * sorting (the page re-fetches/reorders on navigation), no client sort state.
 */
export function SortableTh({
  label,
  sortKey,
  currentSort,
  currentDir,
  hrefBuilder,
  hideBelow,
  className,
}: {
  label: string;
  sortKey: string;
  currentSort?: string;
  currentDir?: "asc" | "desc";
  hrefBuilder: (sortKey: string, dir: "asc" | "desc") => string;
  hideBelow?: Breakpoint;
  className?: string;
}) {
  const isActive = currentSort === sortKey;
  const nextDir: "asc" | "desc" = isActive && currentDir === "desc" ? "asc" : "desc";

  return (
    <Th hideBelow={hideBelow} className={className}>
      <Link
        href={hrefBuilder(sortKey, nextDir)}
        className={cn(
          "inline-flex items-center gap-1 hover:text-foreground",
          isActive && "text-foreground",
        )}
      >
        {label}
        <Icon
          name={isActive ? (currentDir === "asc" ? "chevronUp" : "chevronDown") : "chevronsUpDown"}
          className="opacity-70"
        />
      </Link>
    </Th>
  );
}
