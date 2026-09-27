"use client";

import { useEffect } from "react";

export function RouteError({
  error,
  retry,
  label = "this page",
}: {
  error: Error & { digest?: string };
  retry: () => void;
  label?: string;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-surface px-4 py-16 text-center">
      <p className="text-sm font-medium">Something went wrong loading {label}.</p>
      {error.digest && (
        <p className="font-mono text-xs text-foreground-muted">Reference: {error.digest}</p>
      )}
      <button
        type="button"
        onClick={() => retry()}
        className="min-h-10 rounded-md border border-border px-4 py-1.5 text-sm text-accent hover:bg-accent/5 sm:min-h-0"
      >
        Try again
      </button>
    </div>
  );
}
