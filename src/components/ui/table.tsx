import Link from "next/link";
import { cn } from "@/lib/utils";
import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { Icon } from "@/components/ui/icon";

export function Table({ className, ...props }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-x-auto">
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

export function Th({ className, ...props }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      className={cn(
        "px-3 py-2 text-left text-xs font-medium uppercase tracking-wide text-foreground-muted",
        className,
      )}
      {...props}
    />
  );
}

export function Td({
  numeric,
  mono,
  className,
  ...props
}: TdHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean; mono?: boolean }) {
  return (
    <td
      className={cn(
        "px-3 py-2",
        numeric && "tabular-nums text-right",
        mono && "font-mono text-xs",
        className,
      )}
      {...props}
    />
  );
}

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
  className,
}: {
  label: string;
  sortKey: string;
  currentSort?: string;
  currentDir?: "asc" | "desc";
  hrefBuilder: (sortKey: string, dir: "asc" | "desc") => string;
  className?: string;
}) {
  const isActive = currentSort === sortKey;
  const nextDir: "asc" | "desc" = isActive && currentDir === "desc" ? "asc" : "desc";

  return (
    <Th className={className}>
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
