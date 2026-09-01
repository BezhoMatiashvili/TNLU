import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type StatTileProps = {
  label: string;
  value: string;
  delta?: { value: string; direction: "up" | "down" | "flat" } | null;
  caption?: string;
  emptyState?: string;
};

export function StatTile({ label, value, delta, caption, emptyState }: StatTileProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{label}</CardTitle>
      </CardHeader>
      <CardContent>
        {emptyState ? (
          <p className="text-sm text-foreground-muted">{emptyState}</p>
        ) : (
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-semibold tabular-nums">{value}</span>
            {delta && (
              <span
                className={cn(
                  "text-xs font-medium tabular-nums",
                  delta.direction === "up" && "text-success",
                  delta.direction === "down" && "text-critical",
                  delta.direction === "flat" && "text-foreground-muted",
                )}
              >
                {delta.direction === "up" ? "↑" : delta.direction === "down" ? "↓" : "→"}{" "}
                {delta.value}
              </span>
            )}
          </div>
        )}
        {caption && <p className="mt-1 text-xs text-foreground-muted">{caption}</p>}
      </CardContent>
    </Card>
  );
}
