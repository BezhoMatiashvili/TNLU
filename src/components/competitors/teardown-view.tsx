import type { StoredTeardown } from "@/lib/competitors/teardown";
import { CopyButton } from "@/components/competitors/copy-button";
import { Chip, PURPOSE_TONE, Row, Section, pct, words, type Tone } from "@/components/competitors/reading-parts";

/** A written teardown: why the ad wins, what to steal, and a truth-checked remake for our product. */

const ACTION_TONE: Record<string, Tone> = { steal: "success", adapt: "accent", skip: "neutral" };
const WE_CAN_TONE: Record<string, Tone> = { yes: "success", partly: "warning", no: "critical", needs_owner_confirmation: "warning" };
const CONFIDENCE_TONE: Record<string, Tone> = { high: "success", medium: "accent", low: "neutral" };

export function TeardownView({ state }: { state: StoredTeardown }) {
  const r = state.result;
  if (!r) {
    return (
      <Section title="Why it wins — teardown">
        <p className="text-sm text-foreground-muted">
          {state.status === "error" ? `The last attempt failed: ${state.error}` : "Being written — the steps appear under the button."}
        </p>
      </Section>
    );
  }
  const t = r.teardown;
  const remake = t.remake;
  return (
    <>
      <Section
        title="Why it wins — teardown"
        aside={`${r.models.analysis}${r.sawVideo ? " + deep re-watch" : ""} · ${r.frames} frames · $${r.costUsd.toFixed(3)}${state.status === "error" ? " · latest rewrite failed" : ""}`}
      >
        <p className="rounded-md bg-accent/10 p-3 font-medium text-accent [overflow-wrap:anywhere]">{t.creativeDna}</p>
        <p className="text-sm">{t.verdict}</p>
        {r.tier && <p className="text-xs text-foreground-muted">Written while the ad was a {r.tier}.</p>}
        <ol className="flex flex-col gap-2">
          {t.mechanisms.map((m, i) => (
            <li key={i} className="flex flex-col gap-0.5 text-sm">
              <span className="flex flex-wrap items-center gap-1">
                <Chip tone="accent">{words(m.lever)}</Chip>
                <Chip tone={CONFIDENCE_TONE[m.confidence] ?? "neutral"}>{m.confidence}</Chip>
                <span className="font-medium">{m.mechanism}</span>
              </span>
              <span className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{m.evidence}</span>
            </li>
          ))}
        </ol>
        <dl>
          <Row label="First second">{t.hook.first1s}</Row>
          <Row label="First 3 s">{t.hook.first3s}</Row>
          <Row label="Why it stops">{t.hook.whyItStops}</Row>
          <Row label="Who self-selects">{t.hook.whoItQualifies}</Row>
          <Row label="Offer stack">{t.offer.stack.join(" → ") || "—"}</Row>
          <Row label="Risk reversal">{t.offer.riskReversal ?? "none"}</Row>
          {t.offer.gaps.length > 0 && <Row label="Offer gaps">{t.offer.gaps.join(" · ")}</Row>}
        </dl>
      </Section>

      {t.beats.length > 0 && (
        <Section title="Beat by beat — steal, adapt or skip">
          <ol className="flex flex-col divide-y divide-border">
            {t.beats.map((b, i) => (
              <li key={i} className="flex flex-col gap-0.5 py-2 text-sm first:pt-0 last:pb-0">
                <span className="flex flex-wrap items-center gap-1">
                  {b.startSec !== null && (
                    <span className="w-20 text-xs text-foreground-muted tabular-nums">
                      {b.startSec}–{b.endSec}s
                    </span>
                  )}
                  <Chip tone={PURPOSE_TONE[b.purpose] ?? "neutral"}>{words(b.purpose)}</Chip>
                  <Chip tone={ACTION_TONE[b.action] ?? "neutral"}>{b.action}</Chip>
                </span>
                <span>{b.whatHappens}</span>
                <span className="text-xs text-success">{b.whyItWorks}</span>
                {b.weakness && <span className="text-xs text-warning">{b.weakness}</span>}
              </li>
            ))}
          </ol>
        </Section>
      )}

      <Section title="What to steal, and do better">
        <ul className="flex flex-col gap-2 text-sm">
          {t.steal.map((s, i) => (
            <li key={i} className="flex flex-col gap-0.5">
              <span className="font-medium">{s.pattern}</span>
              <span>{s.howForTnlu}</span>
              {s.assetsNeeded.length > 0 && <span className="text-xs text-foreground-muted">Needs: {s.assetsNeeded.join(" · ")}</span>}
            </li>
          ))}
        </ul>
        {t.improve.length > 0 && (
          <ul className="list-disc border-t border-border pt-2 pl-4 text-sm">
            {t.improve.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        )}
        {t.risks.length > 0 && (
          <ul className="list-disc rounded-md bg-warning/10 p-2 pl-6 text-sm text-warning">
            {t.risks.map((x, i) => (
              <li key={i}>{x}</li>
            ))}
          </ul>
        )}
      </Section>

      {t.truthCheck.length > 0 && (
        <Section title="Can we say it? (checked against our product facts)" aside={r.factsSku ? `facts: ${r.factsSku}` : "no product facts available"}>
          <ul className="flex flex-col gap-1.5 text-sm">
            {t.truthCheck.map((c, i) => (
              <li key={i} className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-1">
                  <Chip tone={WE_CAN_TONE[c.weCan] ?? "neutral"}>{words(c.weCan)}</Chip>
                  <span>{c.theirClaim}</span>
                </span>
                {c.ourVersion && (
                  <span className="text-xs text-foreground-muted">
                    Ours: {c.ourVersion} ({words(c.source)})
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`Our remake — ${remake.title}`} aside={`${remake.productSku} · ${remake.lengthSec}s · ${remake.aspect} · ${words(remake.archetype)} · hook: ${words(remake.hookDevice)}`}>
        {r.truth && (
          <p className={`rounded-md p-2 text-xs ${r.truth.flagged ? "bg-critical/10 text-critical" : "bg-success/10 text-success"}`}>
            {r.truth.flagged
              ? "Truth check still fails after one rewrite — do not publish as is."
              : `Truth check passed${r.truth.regenerated ? " after one rewrite" : ""}.`}{" "}
            Unsupported claim {pct(r.truth.unsupportedClaim)} · other product&apos;s feature {pct(r.truth.borrowsOtherProduct)} · unconfirmed term {pct(r.truth.unconfirmedTerm)}
          </p>
        )}
        <ol className="flex flex-col divide-y divide-border">
          {remake.beats.map((b, i) => (
            <li key={i} className="flex flex-col gap-0.5 py-2 text-sm first:pt-0 last:pb-0">
              <span className="flex flex-wrap items-center gap-1">
                <span className="w-20 text-xs text-foreground-muted tabular-nums">
                  {b.startSec}–{b.endSec}s
                </span>
                <Chip tone={PURPOSE_TONE[b.purpose] ?? "neutral"}>{words(b.purpose)}</Chip>
              </span>
              <span>{b.visual}</span>
              {b.onScreenTextKa && <span className="text-xs">▭ {b.onScreenTextKa}</span>}
              {b.voKa && (
                <span className="text-xs">
                  🎙 {b.voKa}
                  {b.voEn && <span className="block text-foreground-muted">{b.voEn}</span>}
                </span>
              )}
              {b.audio && <span className="text-xs text-foreground-muted">♪ {b.audio}</span>}
              {b.asset && <span className="text-xs text-warning">Asset: {b.asset}</span>}
            </li>
          ))}
        </ol>
        <div className="flex flex-col gap-1 rounded-md bg-border/40 p-3 text-sm">
          <span className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground-muted">Primary text</span>
            <CopyButton text={remake.primaryTextKa} />
          </span>
          <p className="whitespace-pre-line">{remake.primaryTextKa}</p>
          <span className="mt-1 text-xs text-foreground-muted">
            Headline: <span className="text-foreground">{remake.headlineKa}</span> · button {remake.cta} · offer {remake.offerUsed ?? "none"}
          </span>
        </div>
        <ul className="flex flex-col gap-1 text-xs">
          {remake.claimsUsed.map((c, i) => (
            <li key={i} className="flex flex-wrap items-center gap-1">
              <Chip tone={c.needsConfirmation ? "warning" : "success"}>{c.needsConfirmation ? "confirm first" : words(c.source)}</Chip>
              <span>{c.claim}</span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-foreground-muted">{remake.productionNotes}</p>
      </Section>
    </>
  );
}
