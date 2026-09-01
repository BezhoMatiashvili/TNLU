"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";

export function DateRangePicker({
  options = [7, 14, 30, 90],
  value,
  paramName = "range",
  allowAll = false,
}: {
  options?: number[];
  value: number | "all";
  paramName?: string;
  /** Show an "All" button that removes the date lower-bound entirely (`?range=all`). */
  allowAll?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  function setRange(days: number | "all") {
    const params = new URLSearchParams(searchParams.toString());
    params.set(paramName, String(days));
    params.delete("page");
    router.push(`${pathname}?${params.toString()}`);
  }

  return (
    <div className="flex items-center gap-1 rounded-md border border-border bg-surface p-0.5">
      <Icon name="calendar" className="ml-1.5 text-foreground-muted" />
      {options.map((days) => (
        <button
          key={days}
          onClick={() => setRange(days)}
          className={cn(
            "rounded px-2 py-1 text-xs font-medium tabular-nums",
            days === value
              ? "bg-accent text-accent-foreground"
              : "text-foreground-muted hover:bg-border/40 hover:text-foreground",
          )}
        >
          {days}d
        </button>
      ))}
      {allowAll && (
        <button
          onClick={() => setRange("all")}
          className={cn(
            "rounded px-2 py-1 text-xs font-medium",
            value === "all"
              ? "bg-accent text-accent-foreground"
              : "text-foreground-muted hover:bg-border/40 hover:text-foreground",
          )}
        >
          All
        </button>
      )}
    </div>
  );
}
