"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Below `sm`, clamps its text to two lines with a "More" toggle — shown only when something is
 * actually cut off — so a long page description can't push the page's content off the first
 * screen. From `sm` up it always renders in full. Children must be inline content (they render
 * inside a <p>).
 */
export function ExpandableText({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    // ResizeObserver also fires once right after observe(), which covers the first measurement.
    const observer = new ResizeObserver(() => setClamped(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded]);

  return (
    <div className={className}>
      <p ref={ref} className={cn(!expanded && "max-sm:line-clamp-2")}>
        {children}
      </p>
      {clamped && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="-my-1.5 min-h-9 font-medium text-accent sm:hidden"
        >
          More
        </button>
      )}
    </div>
  );
}
