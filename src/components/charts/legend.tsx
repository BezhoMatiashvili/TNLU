import { cn } from "@/lib/utils";

/**
 * Series keys for the Home charts: the legend under a chart and the tooltip card over it. No
 * directive and no hooks, so server HTML charts and recharts (client) charts share them.
 *
 * Text always wears text colours; the coloured mark beside it carries the identity (a pale
 * series hue as text is unreadable). Labels arrive translated from the caller.
 */

export type LegendItem = {
  key?: string;
  label: string;
  /** A CSS colour, normally a TONE_COLOR from ./theme. */
  color: string;
  /** e.g. the period total; primary ink so it reads first. */
  value?: string;
  /** "rect" mirrors bars and areas, "line" mirrors lines. */
  shape?: "rect" | "line";
  /** For a key that stands for a faded mark (e.g. an incomplete figure). */
  opacity?: number;
};

function Swatch({ color, shape = "rect", opacity }: Pick<LegendItem, "color" | "shape" | "opacity">) {
  return (
    <span
      aria-hidden
      className={cn("shrink-0", shape === "line" ? "h-0.5 w-3 rounded-full" : "size-2.5 rounded-sm")}
      style={{ background: color, opacity }}
    />
  );
}

export function ChartLegend({ items, className }: { items: LegendItem[]; className?: string }) {
  if (!items.length) return null;
  return (
    <ul className={cn("flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-muted", className)}>
      {items.map((item) => (
        <li key={item.key ?? item.label} className="inline-flex min-w-0 items-center gap-1.5">
          <Swatch color={item.color} shape={item.shape} opacity={item.opacity} />
          <span className="min-w-0 [overflow-wrap:anywhere]">{item.label}</span>
          {item.value != null && (
            <span className="font-medium whitespace-nowrap text-foreground tabular-nums">{item.value}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

export type TooltipRow = { key: string; label: string; value: string; color: string; opacity?: number };

/**
 * The hover/focus card a recharts chart renders as its tooltip content: every series at that
 * point, the value first (it's what the reader came for), keyed by a short line, not a box.
 */
export function TooltipCard({ title, note, rows }: { title: string; note?: string; rows: TooltipRow[] }) {
  return (
    <div className="max-w-60 min-w-36 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-foreground shadow-md">
      <p className="font-medium [overflow-wrap:anywhere]">{title}</p>
      {note && <p className="text-foreground-muted [overflow-wrap:anywhere]">{note}</p>}
      {rows.length > 0 && (
        <ul className="mt-1 flex flex-col gap-0.5">
          {rows.map((row) => (
            <li key={row.key} className="flex items-center gap-2">
              <span
                aria-hidden
                className="h-0.5 w-3 shrink-0 rounded-full"
                style={{ background: row.color, opacity: row.opacity }}
              />
              <span className="font-semibold whitespace-nowrap tabular-nums">{row.value}</span>
              <span className="min-w-0 text-foreground-muted [overflow-wrap:anywhere]">{row.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
