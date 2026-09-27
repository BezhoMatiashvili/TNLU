"use client";

import { useTransition } from "react";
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
  // The page re-renders on the server for a new range; on a slow phone connection that can take a
  // moment, so dim the control meanwhile rather than leave the tap looking ignored.
  const [pending, startTransition] = useTransition();

  function setRange(days: number | "all") {
    const params = new URLSearchParams(searchParams.toString());
    params.set(paramName, String(days));
    params.delete("page");
    startTransition(() => router.push(`${pathname}?${params.toString()}`));
  }

  const choices: (number | "all")[] = allowAll ? [...options, "all"] : options;

  return (
    // A full-width segmented control on phones; the compact pill row from sm up.
    <div
      aria-busy={pending}
      className={cn(
        "flex w-full items-center gap-1 rounded-md border border-border bg-surface p-0.5 transition-opacity sm:w-auto",
        pending && "opacity-60",
      )}
    >
      <Icon name="calendar" className="ml-1.5 hidden shrink-0 text-foreground-muted sm:block" />
      {choices.map((choice) => (
        <button
          key={choice}
          type="button"
          aria-pressed={choice === value}
          onClick={() => setRange(choice)}
          className={cn(
            "min-h-9 flex-1 rounded px-2 py-1 text-sm font-medium tabular-nums sm:min-h-0 sm:flex-none sm:text-xs",
            choice === value
              ? "bg-accent text-accent-foreground"
              : "text-foreground-muted hover:bg-border/40 hover:text-foreground active:bg-border/40",
          )}
        >
          {choice === "all" ? "All" : `${choice}d`}
        </button>
      ))}
    </div>
  );
}
