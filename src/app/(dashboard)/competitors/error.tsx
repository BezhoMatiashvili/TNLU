"use client";

import { RouteError } from "@/components/route-error";

export default function CompetitorsError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return <RouteError error={error} retry={retry} label="competitors" />;
}
