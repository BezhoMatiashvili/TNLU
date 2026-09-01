"use client";

import { RouteError } from "@/components/route-error";

export default function LeadsError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return <RouteError error={error} retry={retry} label="leads" />;
}
