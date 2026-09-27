import { cn } from "@/lib/utils";
import type { HTMLAttributes } from "react";

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-surface shadow-sm",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  compact,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { compact?: boolean }) {
  return <div className={cn(compact ? "px-4 pt-3 pb-1" : "px-4 pt-4 pb-2 sm:px-5", className)} {...props} />;
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3
      className={cn("text-sm font-medium text-foreground-muted", className)}
      {...props}
    />
  );
}

export function CardContent({
  compact,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { compact?: boolean }) {
  return <div className={cn(compact ? "px-4 pb-4" : "px-4 pb-4 sm:px-5 sm:pb-5", className)} {...props} />;
}
