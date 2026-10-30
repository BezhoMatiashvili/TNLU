import { cn } from "@/lib/utils";
import { MUTED_LINE, TONE_COLOR } from "@/components/charts/theme";

const W = 100;
const H = 24;
const PAD = 3; // keeps the stroke and the end dot inside the box at the extremes

/**
 * A tiny trend line for a stat tile: the history in the quiet grey, the latest point as a dot in
 * the main hue. Server-rendered SVG, so it costs no JavaScript.
 *
 * The SVG stretches to its box (preserveAspectRatio="none") with a non-scaling stroke; the dot is
 * an HTML element on top, because an SVG circle would stretch into an ellipse. A null value
 * (no data that day) breaks the line rather than drawing it down to zero.
 *
 * Without `ariaLabel` it is decorative and hidden from screen readers: the tile already says the
 * number.
 */
export function Sparkline({
  values,
  ariaLabel,
  className,
}: {
  values: readonly (number | null)[];
  ariaLabel?: string;
  className?: string;
}) {
  const finite = values.flatMap((v, i) => (typeof v === "number" && Number.isFinite(v) ? [{ v, i }] : []));
  if (values.length < 2 || finite.length === 0) return null;

  const min = Math.min(...finite.map((p) => p.v));
  const max = Math.max(...finite.map((p) => p.v));
  const x = (i: number) => (i / (values.length - 1)) * W;
  // A flat series sits in the middle instead of on the floor.
  const y = (v: number) => (max === min ? H / 2 : PAD + (1 - (v - min) / (max - min)) * (H - 2 * PAD));

  let d = "";
  let penDown = false;
  values.forEach((v, i) => {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      penDown = false;
      return;
    }
    d += `${penDown ? "L" : "M"}${x(i).toFixed(2)} ${y(v).toFixed(2)}`;
    penDown = true;
  });
  const end = finite[finite.length - 1];

  return (
    <div
      className={cn("relative h-6 w-full", className)}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-visible"
        aria-hidden
      >
        <path
          d={d}
          fill="none"
          stroke={MUTED_LINE}
          strokeWidth={1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <span
        aria-hidden
        className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
        style={{
          left: `${x(end.i)}%`,
          top: `${(y(end.v) / H) * 100}%`,
          background: TONE_COLOR.primary,
          // The surface ring keeps the dot legible where it sits on the line.
          boxShadow: "0 0 0 2px var(--surface)",
        }}
      />
    </div>
  );
}
