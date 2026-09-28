import type { PrevalenceRow } from "@/lib/competitors/market";
import type { VoiceShare } from "@/lib/competitors/customerVoice";

/**
 * Plain-HTML bar lists: they wrap long Georgian names, carry their numbers as text (no tooltip
 * needed to read a value), and stay legible on a phone. One hue per series: --chart-1 = all ads,
 * --chart-2 = winners.
 */

function Track({ pct, color, label }: { pct: number; color: string; label: string }) {
  return (
    <div className="h-2 w-full rounded-full bg-border/40" role="img" aria-label={label}>
      <div className="h-2 rounded-full" style={{ width: `${Math.max(pct > 0 ? 2 : 0, Math.min(100, pct))}%`, background: color }} />
    </div>
  );
}

/** One series, e.g. share of voice: name, bar, value at the end. */
export function ShareBars({ rows, empty }: { rows: { key: string; label: string; value: string; pct: number; href?: string }[]; empty: string }) {
  if (!rows.length) return <p className="text-sm text-foreground-muted">{empty}</p>;
  return (
    <ul className="flex flex-col gap-2.5">
      {rows.map((r) => (
        <li key={r.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
          <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
            {r.href ? (
              <a href={r.href} className="text-accent hover:underline">
                {r.label}
              </a>
            ) : (
              r.label
            )}
          </span>
          <span className="text-xs tabular-nums text-foreground-muted">{r.value}</span>
          <div className="col-span-2">
            <Track pct={r.pct} color="var(--chart-1)" label={`${r.label}: ${r.value}`} />
          </div>
        </li>
      ))}
    </ul>
  );
}

export function PrevalenceLegend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-muted">
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2 w-4 rounded-full" style={{ background: "var(--chart-1)" }} aria-hidden /> All analysed ad families
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="h-2 w-4 rounded-full" style={{ background: "var(--chart-2)" }} aria-hidden /> Winner families
      </span>
    </div>
  );
}

/** How common each option is among all families vs winner families, with k/n and advertisers. */
export function PrevalenceList({ rows, empty, max = 8 }: { rows: PrevalenceRow[]; empty: string; max?: number }) {
  if (!rows.length) return <p className="text-sm text-foreground-muted">{empty}</p>;
  return (
    <ul className="flex flex-col gap-3">
      {rows.slice(0, max).map((r) => (
        <li key={r.key} className="flex flex-col gap-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{r.label}</span>
            <span className="text-xs tabular-nums text-foreground-muted">
              all {r.all.k}/{r.all.n} · winners {r.winners.n ? `${r.winners.k}/${r.winners.n}` : "—"} · {r.advertisers} advertiser{r.advertisers === 1 ? "" : "s"}
            </span>
          </div>
          <Track pct={r.all.pct} color="var(--chart-1)" label={`All: ${r.all.pct}%`} />
          {r.winners.n > 0 && <Track pct={r.winners.pct} color="var(--chart-2)" label={`Winners: ${r.winners.pct}%`} />}
        </li>
      ))}
    </ul>
  );
}

/** Customer voice: share of chats raising each label, and the order rate among those chats vs the base. */
export function VoiceList({ rows, baseOrderRatePct, empty, max = 8 }: { rows: VoiceShare[]; baseOrderRatePct: number | null; empty: string; max?: number }) {
  if (!rows.length) return <p className="text-sm text-foreground-muted">{empty}</p>;
  return (
    <ul className="flex flex-col gap-3">
      {rows.slice(0, max).map((r) => {
        const lower = baseOrderRatePct !== null && r.orderRatePct !== null && r.chats >= 10 && r.orderRatePct < baseOrderRatePct * 0.75;
        return (
          <li key={r.key} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{r.label}</span>
              <span className="text-xs tabular-nums text-foreground-muted">
                {r.chats} chats · {r.sharePct}%
                {r.orderRatePct !== null && (
                  <>
                    {" "}
                    · orders when raised <span className={lower ? "font-medium text-critical" : undefined}>{r.orderRatePct}%</span>
                  </>
                )}
              </span>
            </div>
            <Track pct={r.sharePct} color="var(--chart-1)" label={`${r.sharePct}% of chats`} />
          </li>
        );
      })}
    </ul>
  );
}

/** Segment picker as links: our products first (their types), then the families. Works without JS. */
export function SegmentChips({
  current,
  hrefFor,
  ours,
  families,
}: {
  current: string;
  hrefFor: (key: string) => string;
  ours: { key: string; label: string }[];
  families: { key: string; label: string }[];
}) {
  const chip = (key: string, label: string) => (
    <a
      key={key}
      href={hrefFor(key)}
      aria-current={key === current ? "page" : undefined}
      className={
        key === current
          ? "inline-flex min-h-9 items-center rounded-full border border-accent bg-accent/10 px-3 text-sm font-medium text-accent sm:min-h-0 sm:py-1"
          : "inline-flex min-h-9 items-center rounded-full border border-border bg-background px-3 text-sm hover:border-accent sm:min-h-0 sm:py-1"
      }
    >
      {label}
    </a>
  );
  return (
    <nav aria-label="Product segment" className="flex flex-col gap-1.5">
      {ours.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-foreground-muted">Our products:</span>
          {ours.map((o) => chip(o.key, o.label))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-foreground-muted">Families:</span>
        {families.map((f) => chip(f.key, f.label))}
      </div>
    </nav>
  );
}
