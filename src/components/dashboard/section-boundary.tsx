"use client";

import { useEffect } from "react";
import { catchError, type ErrorInfo } from "next/error";
import { Icon } from "@/components/ui/icon";
import { HOME_LABELS } from "@/lib/dashboard/labels";

type SectionErrorProps = {
  /** The section's name (Georgian), as in its heading. */
  title: string;
  /** Overrides the dictionary's "„{title}“ ვერ ჩაიტვირთა.". */
  message?: string;
  /** Overrides the dictionary's retry label. */
  retryLabel?: string;
};

/** Next attaches a digest to server errors; it's the one detail worth showing (the message is generic in production). */
function digestOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "digest" in error) {
    const digest = (error as { digest?: unknown }).digest;
    return typeof digest === "string" && digest ? digest : null;
  }
  return null;
}

// Text comes from the dictionary here, in the client: the digest is only known at error time,
// and the dictionary's interpolations are functions, which can't be passed down as props.
function SectionErrorCard({
  title,
  message = HOME_LABELS.common.loadError(title),
  retryLabel = HOME_LABELS.common.retry,
  error,
  retry,
}: SectionErrorProps & ErrorInfo) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  const digest = digestOf(error);
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-xl border border-border bg-surface px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
    >
      <div className="flex min-w-0 items-start gap-2">
        <Icon name="alertCircle" className="mt-0.5 shrink-0 text-critical" />
        <div className="min-w-0">
          <p className="text-sm font-medium [overflow-wrap:anywhere]">{message}</p>
          {digest && (
            <p className="font-mono text-xs text-foreground-muted [overflow-wrap:anywhere]">
              {HOME_LABELS.common.errorCode(digest)}
            </p>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={() => retry()}
        className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-md border border-border px-4 text-sm font-medium text-accent hover:bg-accent/5 active:bg-border/40"
      >
        <Icon name="refresh" className="shrink-0" />
        {retryLabel}
      </button>
    </div>
  );
}

/**
 * catchError calls this with (props, errorInfo) as a plain function, so it renders a component
 * rather than calling hooks itself.
 */
function SectionError(props: SectionErrorProps, info: ErrorInfo) {
  return <SectionErrorCard {...props} {...info} />;
}

/**
 * Error boundary for one Home section, so a failing query blanks only its own card. `retry()`
 * re-fetches the page's server components and re-renders this boundary's children. Put it
 * outside the section's <Suspense>, keyed like it, so a period change also clears an error.
 */
const SectionBoundary = catchError(SectionError);
export default SectionBoundary;
