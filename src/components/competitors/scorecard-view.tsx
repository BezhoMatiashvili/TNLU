"use client";

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton } from "@/components/competitors/copy-button";
import { AdChip } from "@/components/competitors/advisor-markdown";
import type { CheckView } from "@/lib/competitors/checker";

/**
 * A pre-flight check: live steps while it runs (polled every 3.5 s), then the scorecard — verdict and
 * score, truth issues, the top fixes with Georgian before/after lines, every check grouped by area
 * with its evidence (k/n, grade), language fixes, nearest winners, what similar own ads cost, which
 * customer objections the draft answers, and its price against the market.
 */

type Report = NonNullable<CheckView["scorecard"]>["report"];
type Check = Report["checks"][number];

const VERDICT: Record<Report["verdict"], { label: string; variant: "success" | "warning" | "critical" }> = {
  ready: { label: "Ready to run", variant: "success" },
  fix_first: { label: "Fix first", variant: "warning" },
  blocked: { label: "Blocked", variant: "critical" },
};
const STATUS: Record<Check["status"], { label: string; variant: "success" | "critical" | "warning" | "neutral" }> = {
  match: { label: "match", variant: "success" },
  miss: { label: "miss", variant: "critical" },
  risk: { label: "risk", variant: "critical" },
  neutral: { label: "neutral", variant: "neutral" },
  not_applicable: { label: "n/a", variant: "neutral" },
};
const RULE_LABEL: Record<string, string> = {
  R1_truth: "Only claims our facts back",
  R2_unconfirmed_term: "No unconfirmed terms",
  R3_product_by_3s: "Product visible by 3 s",
  R4_vertical: "Vertical format",
  R5_sound_off: "Works with sound off",
  R6_cta_clarity: "Clear next step",
  R7_native_georgian: "Native, error-free Georgian",
  R8_messenger: "Sends people to Messenger",
  R9_policy: "No other brand / unverifiable rating",
};
const CATEGORY_ORDER = ["truth", "policy", "hook", "demo", "message", "offer", "trust", "format", "language", "other"];

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader compact><CardTitle>{title}</CardTitle></CardHeader>
      <CardContent compact className="flex flex-col gap-2">{children}</CardContent>
    </Card>
  );
}

export function ScorecardView({ initial, featureLabels }: { initial: CheckView; featureLabels: Record<string, string> }) {
  const [check, setCheck] = useState(initial);
  const running = check.status === "running";

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/competitors/check/${check.id}`, { cache: "no-store" }).catch(() => null);
      if (res?.ok) setCheck(((await res.json()) as { check: CheckView }).check);
    }, 3_500);
    return () => clearInterval(timer);
  }, [running, check.id]);

  const label = (key: string) => RULE_LABEL[key] ?? featureLabels[key] ?? key;
  const card = check.scorecard;
  const r = card?.report;

  return (
    <div className="flex flex-col gap-4">
      <Block title="Draft">
        <div className="flex flex-col gap-3 sm:flex-row">
          {check.frames > 0 && (
            <div className="flex shrink-0 gap-1.5">
              {Array.from({ length: Math.min(check.frames, 3) }, (_, i) => (
                // eslint-disable-next-line @next/next/no-img-element -- session-protected bytes route
                <img key={i} src={`/api/competitors/check/${check.id}/media?frame=${i}`} alt={`Frame ${i + 1}`} className="h-28 w-auto rounded-md border border-border object-cover" />
              ))}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1 text-sm">
            <span className="text-xs text-foreground-muted">{check.productSku} · {check.mediaKind ?? "text only"} · {new Date(check.createdAt).toLocaleString()}</span>
            {check.headline && <span className="font-medium [overflow-wrap:anywhere]" lang="ka">{check.headline}</span>}
            {check.primaryText && <p className="line-clamp-6 whitespace-pre-line [overflow-wrap:anywhere]" lang="ka">{check.primaryText}</p>}
          </div>
        </div>
      </Block>

      {(running || check.status === "error") && (
        <Block title={running ? "Checking…" : "The check failed"}>
          <ul className="flex flex-col gap-1 font-mono text-xs text-foreground-muted">
            {check.steps.map((s, i) => (
              <li key={i} className="flex gap-2 [overflow-wrap:anywhere]">
                <span className={cn(s.status === "running" && "animate-pulse text-accent", s.status === "done" && "text-success", s.status === "error" && "text-critical")}>
                  {s.status === "running" ? "●" : s.status === "error" ? "✕" : "✓"}
                </span>
                {s.label}
                {s.ms !== undefined ? ` (${Math.round(s.ms / 1000)}s)` : ""}
              </li>
            ))}
          </ul>
          {check.error && <p className="text-sm text-critical [overflow-wrap:anywhere]">{check.error}</p>}
        </Block>
      )}

      {card && r && (
        <>
          <Card>
            <CardContent className="flex flex-col gap-2 pt-4">
              <div className="flex flex-wrap items-center gap-3">
                <Badge variant={VERDICT[r.verdict].variant} className="px-3 py-1 text-sm">{VERDICT[r.verdict].label}</Badge>
                <span className="text-2xl font-semibold tabular-nums">{r.scorePct}%</span>
                <span className="text-xs text-foreground-muted">of weighted checks matched · segment {card.segment}</span>
              </div>
              <p className="text-base font-medium [overflow-wrap:anywhere]">{r.headline}</p>
              {card.facts.needsOwnerConfirmation.length > 0 && (
                <p className="text-xs text-warning">Not confirmed yet (never promise): {card.facts.needsOwnerConfirmation.join(" · ")}</p>
              )}
            </CardContent>
          </Card>

          {r.truthIssues.length > 0 && (
            <Block title="Truth issues — fix before spending">
              {r.truthIssues.map((t, i) => (
                <div key={i} className="flex flex-col gap-1 rounded-md bg-critical/10 p-2 text-sm">
                  <span className="text-critical [overflow-wrap:anywhere]" lang="ka">“{t.quote}”</span>
                  <span className="text-xs [overflow-wrap:anywhere]">{t.problem}</span>
                  <span className="[overflow-wrap:anywhere]" lang="ka">→ {t.fix}</span>
                  <CopyButton text={t.fix} label="Copy fix" />
                </div>
              ))}
            </Block>
          )}

          {r.topFixes.length > 0 && (
            <Block title="Top fixes">
              <ol className="flex flex-col gap-3">
                {r.topFixes.map((f, i) => (
                  <li key={i} className="flex flex-col gap-1 rounded-md border border-border p-2.5 text-sm">
                    <span className="font-medium [overflow-wrap:anywhere]">{i + 1}. {f.change}</span>
                    {f.beforeKa && <span className="text-foreground-muted line-through decoration-critical/60 [overflow-wrap:anywhere]" lang="ka">{f.beforeKa}</span>}
                    {f.afterKa && (
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="[overflow-wrap:anywhere]" lang="ka">{f.afterKa}</span>
                        <CopyButton text={f.afterKa} label="Copy" />
                      </span>
                    )}
                    <span className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{f.expectedEffect}</span>
                  </li>
                ))}
              </ol>
            </Block>
          )}

          <Block title="Checks">
            {CATEGORY_ORDER.map((cat) => {
              const rows = r.checks.filter((c) => c.category === cat);
              if (!rows.length) return null;
              return (
                <div key={cat} className="flex flex-col gap-1">
                  <p className="text-xs font-semibold tracking-wide text-foreground-muted uppercase">{cat}</p>
                  <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
                    {rows.map((c) => (
                      <li key={c.statKey} className="flex flex-col gap-1 p-2 text-sm">
                        <span className="flex flex-wrap items-center gap-2">
                          <Badge variant={STATUS[c.status].variant}>{STATUS[c.status].label}</Badge>
                          <span className="font-medium">{label(c.statKey)}</span>
                          {c.priority === "p1" && (c.status === "miss" || c.status === "risk") && <Badge variant="critical">fix first</Badge>}
                          <Badge variant={c.evidenceGrade === "rule" ? "accent" : "neutral"}>{c.evidenceGrade}</Badge>
                        </span>
                        <span className="text-foreground-muted [overflow-wrap:anywhere]">{c.ours}</span>
                        {c.winnersN !== null && (
                          <span className="text-xs text-foreground-muted">
                            competitor winners {c.winnersK}/{c.winnersN} vs others {c.othersK}/{c.othersN}
                          </span>
                        )}
                        {c.ownEvidence && <span className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{c.ownEvidence}</span>}
                        {c.fix && <span className="text-sm text-accent [overflow-wrap:anywhere]">Fix: {c.fix}</span>}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </Block>

          {r.languageFixes.length > 0 && (
            <Block title="Georgian language fixes">
              <ul className="flex flex-col gap-2">
                {r.languageFixes.map((f, i) => (
                  <li key={i} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-critical line-through [overflow-wrap:anywhere]" lang="ka">{f.original}</span>→
                    <span className="font-medium [overflow-wrap:anywhere]" lang="ka">{f.corrected}</span>
                    <CopyButton text={f.corrected} label="Copy" />
                    <span className="w-full text-xs text-foreground-muted">{f.why}</span>
                  </li>
                ))}
              </ul>
            </Block>
          )}

          <div className="grid gap-4 md:grid-cols-2">
            <Block title="Nearest winners">
              {card.nearest.length === 0 && <p className="text-sm text-foreground-muted">No judged winners with comparable features yet.</p>}
              {card.nearest.map((n) => (
                <div key={n.id} className="flex flex-col gap-1 text-sm">
                  <span className="flex flex-wrap items-center gap-2">
                    <AdChip refId={n.id} info={{ id: n.id, adArchiveId: n.adArchiveId, advertiser: n.advertiser, tier: n.tier, source: n.source }} />
                    <Badge>{n.similarityPct}% similar</Badge>
                  </span>
                  <span className="text-xs text-foreground-muted [overflow-wrap:anywhere]">
                    Shares: {n.shared.map(label).join(", ") || "—"} · Differs: {n.differs.map(label).join(", ") || "—"}
                  </span>
                </div>
              ))}
            </Block>
            <Block title="What similar own ads cost">
              <p className="text-sm">
                {r.comparableOwnAds.n} own ad families · {r.comparableOwnAds.costPerConversationRange ?? "no cost data"}
                {r.comparableOwnAds.costIndexMedian !== null ? ` · median cost index ${r.comparableOwnAds.costIndexMedian}` : ""}
              </p>
              <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{r.comparableOwnAds.note}</p>
            </Block>
            <Block title={`Customer objections it answers (${card.voiceChats} chats)`}>
              <ul className="flex flex-col gap-1 text-sm">
                {card.voice.map((v) => (
                  <li key={v.key} className="flex items-center justify-between gap-2">
                    <span className={cn(v.answered ? "text-success" : "text-foreground-muted")}>{v.answered ? "✓" : "○"} {v.label}</span>
                    <span className="text-xs text-foreground-muted tabular-nums">{v.sharePct}% · {v.chats} chats</span>
                  </li>
                ))}
              </ul>
            </Block>
            <Block title="Price against the market">
              <p className="text-sm">
                {card.price.ourPriceGel} ₾ {card.price.stated ? "(stated in the draft)" : "(catalog price, not in the draft)"} ·{" "}
                {card.price.marketMedianGel !== null ? `market median ${card.price.marketMedianGel} ₾ (n=${card.price.n}, ${card.price.marketMinGel}–${card.price.marketMaxGel} ₾) · ${card.price.position}` : "no market price yet"}
              </p>
              {card.price.note && <p className="text-xs text-foreground-muted">{card.price.note}</p>}
            </Block>
          </div>

          <Block title="Test next">
            <p className="text-sm [overflow-wrap:anywhere]">{r.testNext}</p>
          </Block>

          {card.warnings.length > 0 && <p className="text-xs text-warning [overflow-wrap:anywhere]">{card.warnings.join(" · ")}</p>}
          <p className="text-xs text-foreground-muted">
            {check.model ?? ""}
            {check.costUsd !== null ? ` · $${check.costUsd.toFixed(3)}` : ""}
          </p>
        </>
      )}
    </div>
  );
}
