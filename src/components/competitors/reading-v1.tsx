import type { AdReading, StoredAdAnalysis } from "@/lib/competitors/schemas";
import { AD_QUESTIONS } from "@/lib/competitors/schemas";
import type { NoulAnswer, ScoreAnswer } from "@/lib/competitors/models";
import { Bar, Row, Section, pct, secs, words } from "@/components/competitors/reading-parts";

/** The original (v1) reading — for ads whose creative has not been re-watched with taxonomy v2. */
export function V1ReadingView({ reading: r, sawMedia, note }: { reading: AdReading; sawMedia: string; note?: string }) {
  return (
    <>
      <Section title={`What Gemini saw (older reading — ${sawMedia === "text" ? "text only" : `watched the ${sawMedia}`})`} aside={note}>
        <p className="text-sm">{r.summary}</p>
        <dl>
          <Row label="Product">
            {r.productShown}
            {r.productModel ? ` — ${r.productModel}` : ""}
          </Row>
          <Row label="Hook">
            <span className="block">{r.hook.verbatim}</span>
            <span className="block text-foreground-muted">{r.hook.english}</span>
            <span className="block text-xs text-foreground-muted">Seen: {r.hook.visual}</span>
          </Row>
          <Row label="Offer">
            {r.offer.pricesGel.length ? `${r.offer.pricesGel.join(" / ")} ₾` : "no price"}
            {r.offer.oldPriceGel ? ` (was ${r.offer.oldPriceGel} ₾)` : ""}
            {r.offer.discountPercent ? ` · −${r.offer.discountPercent}%` : ""}
            {r.offer.terms.length > 0 && <span className="block text-foreground-muted">{r.offer.terms.join(" · ")}</span>}
          </Row>
          <Row label="Asks viewer to">{r.offer.callToAction ?? "—"}</Row>
          <Row label="Claims">{r.claims.join(" · ") || "—"}</Row>
          <Row label="Timing">
            product {secs(r.timing.productFirstSeenSec)} · price {secs(r.timing.priceFirstShownSec)} · call to action {secs(r.timing.callToActionSec)} · brand{" "}
            {secs(r.timing.brandOrLogoSec)}
          </Row>
          <Row label="Voice">{r.audio.hasVoiceover ? (r.audio.voice ?? "yes") : "no voiceover"}</Row>
          {r.audio.voiceoverEnglish && <Row label="Voiceover (EN)">{r.audio.voiceoverEnglish}</Row>}
          <Row label="Music">{r.audio.music ?? "none"}</Row>
          <Row label="Camera footage">
            {r.visuals.showsCameraFootage ? "shown" : "not shown"}
            {r.visuals.showsPhoneApp ? " · phone app shown" : ""}
          </Row>
          <Row label="People">{r.visuals.people ?? "nobody"}</Row>
          <Row label="Setting">{r.visuals.setting}</Row>
          <Row label="Production">{r.visuals.productionNotes}</Row>
        </dl>
      </Section>
      {r.timeline.length > 1 && (
        <Section title="Scene by scene (older reading)">
          <ol className="flex flex-col divide-y divide-border text-sm">
            {r.timeline.map((s, i) => (
              <li key={i} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 py-1.5">
                <span className="text-xs text-foreground-muted tabular-nums">
                  {s.startSec ?? "?"}–{s.endSec ?? "?"}s
                </span>
                <span>
                  {s.shot}
                  {s.onScreenText && <span className="block text-xs">▭ {s.onScreenText}</span>}
                  {s.speech && <span className="block text-xs text-foreground-muted">“{s.speech}”</span>}
                </span>
              </li>
            ))}
          </ol>
        </Section>
      )}
    </>
  );
}

/** The original Jev judgements (v1 question set). */
export function V1Decisions({ analysis: a }: { analysis: StoredAdAnalysis }) {
  const d = a.decisions as unknown as Record<string, { choice?: string; confidence?: number; noul?: number; score?: number }>;
  return (
    <Section title="Jev's judgements (older question set)" aside={`${a.visionModel} + ${a.decisionModel} · $${a.costUsd?.toFixed(4) ?? "?"}`}>
      <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {(["hookType", "primaryAngle", "tone", "voiceStyle", "creativeStyle"] as const).map((k) => (
          <div key={k} className="flex items-center justify-between gap-2 text-sm">
            <span className="text-foreground-muted">{words(k)}</span>
            <span>
              {words(d[k]?.choice ?? "—")} <span className="text-xs text-foreground-muted">{pct(d[k]?.confidence)}</span>
            </span>
          </div>
        ))}
        {(["hookStrength", "offerClarity", "productionQuality", "pacing", "musicEnergy"] as const).map((k) => {
          const ans = d[k] as ScoreAnswer | undefined;
          const levels = AD_QUESTIONS[k].criteria;
          return (
            <div key={k} className="flex items-center justify-between gap-2 text-sm">
              <span className="text-foreground-muted">{words(k)}</span>
              <span className="flex items-center gap-2">
                <span className="text-xs text-foreground-muted">{ans ? levels[Math.round(ans.score)]?.split(":")[0] : "—"}</span>
                {ans && <Bar value={ans.score} max={levels.length - 1} />}
              </span>
            </div>
          );
        })}
        {Object.entries(AD_QUESTIONS)
          .filter(([, q]) => q.type === "noul")
          .map(([k]) => {
            const ans = d[k] as NoulAnswer | undefined;
            return (
              <div key={k} className="flex items-center justify-between gap-2 text-sm">
                <span className="text-foreground-muted">{words(k)}</span>
                <span className="flex items-center gap-2">
                  <span className="w-9 text-right text-xs tabular-nums">{pct(ans?.noul)}</span>
                  {ans && <Bar value={ans.noul} />}
                </span>
              </div>
            );
          })}
      </div>
    </Section>
  );
}
