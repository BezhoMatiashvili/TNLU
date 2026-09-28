import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/** Small shared building blocks for the ad page's reading, judgement and teardown sections. */

export const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);
export const secs = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v}s`);
export const words = (key: string) => key.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={className}>
      <CardHeader className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <CardTitle>{title}</CardTitle>
        {aside && <span className="text-xs text-foreground-muted">{aside}</span>}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">{children}</CardContent>
    </Card>
  );
}

export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-2 py-1 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
      <dt className="text-foreground-muted">{label}</dt>
      <dd className="[overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function Bar({ value, max = 1 }: { value: number; max?: number }) {
  return (
    <span className="inline-block h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-border align-middle sm:w-20">
      <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.round((Math.max(0, value) / max) * 100)}%` }} />
    </span>
  );
}

export type Tone = "neutral" | "accent" | "success" | "warning" | "critical";
const TONES: Record<Tone, string> = {
  neutral: "bg-border/60 text-foreground-muted",
  accent: "bg-accent/10 text-accent",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  critical: "bg-critical/10 text-critical",
};

export function Chip({ children, tone = "neutral", className }: { children: ReactNode; tone?: Tone; className?: string }) {
  return <span className={cn("inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap", TONES[tone], className)}>{children}</span>;
}

export function Chips({ items, tone }: { items: string[]; tone?: Tone }) {
  if (!items.length) return <span className="text-foreground-muted">—</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {items.map((item, i) => (
        <Chip key={`${item}-${i}`} tone={tone}>
          {words(item)}
        </Chip>
      ))}
    </span>
  );
}

/** Georgian (or any original-script) quote with its English gloss underneath. */
export function Quote({ text, english }: { text: string | null | undefined; english?: string | null }) {
  if (!text && !english) return <span className="text-foreground-muted">—</span>;
  return (
    <span className="flex flex-col">
      {text && <span className="[overflow-wrap:anywhere]">{text}</span>}
      {english && <span className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{english}</span>}
    </span>
  );
}

/** Beat / teardown purpose → colour, so the story's shape reads at a glance. */
export const PURPOSE_TONE: Record<string, Tone> = {
  hook: "accent",
  problem: "critical",
  agitation: "critical",
  solution_reveal: "success",
  demo: "success",
  proof: "success",
  features: "neutral",
  offer: "warning",
  trust: "warning",
  cta: "accent",
  branding: "neutral",
  other: "neutral",
};

export const yesNo = (v: boolean | null | undefined) => (v === null || v === undefined ? "—" : v ? "yes" : "no");
