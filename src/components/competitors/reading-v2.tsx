import type { CopyMetrics, CreativeReading, OfferCopyReading, StatsFeatureKey } from "@/lib/competitors/taxonomy";
import { JEV_CREATIVE, JEV_MESSAGE, JEV_OFFER, STATS_FEATURES } from "@/lib/competitors/taxonomy";
import type { DecisionQuestion } from "@/lib/competitors/models";
import type { MarketContext, StoredAnalysisV2 } from "@/lib/competitors/analyze";
import { Bar, Chip, Chips, PURPOSE_TONE, Quote, Row, Section, pct, secs, words, yesNo } from "@/components/competitors/reading-parts";

/** Taxonomy-v2 reading of an ad: Gemini's facts (call A creative, call B offer/copy), code metrics and Jev's judgements. */

export function ReadingSummary({ v2 }: { v2: StoredAnalysisV2 }) {
  const usage = v2.usage?.creative;
  const saw = v2.sawMedia === "text" ? "text only — no watchable creative" : `watched the ${v2.sawMedia}`;
  return (
    <Section title={`What Gemini saw (${saw})`} aside={`$${v2.costUsd?.toFixed(3) ?? "?"}`}>
      {v2.creative && <p className="text-sm">{v2.creative.summary}</p>}
      {v2.offerCopy && <p className="text-sm text-foreground-muted">{v2.offerCopy.summary}</p>}
      {(v2.warnings ?? []).length > 0 && (
        <ul className="flex flex-col gap-1 rounded-md bg-warning/10 p-2 text-xs text-warning">
          {v2.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      <p className="text-xs text-foreground-muted">
        {[v2.models.vision && `${v2.models.vision} watched`, v2.models.reader && `${v2.models.reader} read the offer`, `${v2.models.decisions} judged`]
          .filter(Boolean)
          .join(" · ")}
        {usage && usage.videoTokens > 0 && ` · ${usage.videoTokens} video + ${usage.audioTokens} audio tokens seen`}
      </p>
    </Section>
  );
}

export function CreativeSections({ c }: { c: CreativeReading }) {
  const ff = c.hook.firstFrame;
  const video = c.format.kind === "video";
  return (
    <>
      <Section title="Hook anatomy" aside={`${words(c.format.kind)} · ${words(c.format.orientation)}${c.format.durationSec ? ` · ${c.format.durationSec}s` : ""}${c.format.reframed ? " · reframed" : ""}`}>
        <div className="flex flex-col gap-1 rounded-md bg-border/40 p-3">
          <p className="text-xs font-medium text-foreground-muted">First second</p>
          <p className="text-sm">{ff.description}</p>
          <span className="flex flex-wrap gap-1">
            <Chip tone="accent">{words(ff.shotType)}</Chip>
            {ff.securityFootage && <Chip tone="critical">security-camera footage</Chip>}
            {ff.faceVisible && <Chip tone="success">face</Chip>}
            {ff.personVisible && !ff.faceVisible && <Chip>person / hands</Chip>}
            {ff.productVisible ? <Chip tone="success">product visible</Chip> : <Chip>no product yet</Chip>}
          </span>
          <dl>
            <Row label="Caption (for viewer)">{ff.captionText ?? "—"}</Row>
            <Row label="In the footage">{ff.diegeticText ?? "—"}</Row>
          </dl>
        </div>
        <dl>
          <Row label="First 3 s — said">
            <Quote text={c.hook.first3s.spoken} english={c.hook.first3s.spokenEnglish} />
          </Row>
          <Row label="First 3 s — shown">
            <Quote text={c.hook.first3s.caption} english={c.hook.first3s.captionEnglish} />
          </Row>
          <Row label="What happens">{c.hook.first3s.whatHappens}</Row>
          <Row label="Pattern interrupts">
            <span className="flex flex-wrap items-center gap-1">
              <Chips items={c.hook.patternInterrupts} tone="critical" />
              {c.hook.interruptAtSec !== null && <span className="text-xs text-foreground-muted">at {c.hook.interruptAtSec}s</span>}
            </span>
          </Row>
        </dl>
      </Section>

      {c.beats.length > 0 && (
        <Section title={video ? `Beats (${c.beats.length})` : "The image"}>
          <ol className="flex flex-col divide-y divide-border">
            {c.beats.map((b, i) => (
              <li key={i} className="flex flex-col gap-1 py-2 text-sm first:pt-0 last:pb-0">
                <span className="flex flex-wrap items-center gap-1">
                  {b.startSec !== null && (
                    <span className="w-20 text-xs text-foreground-muted tabular-nums">
                      {b.startSec}–{b.endSec}s
                    </span>
                  )}
                  <Chip tone={PURPOSE_TONE[b.purpose] ?? "neutral"}>{words(b.purpose)}</Chip>
                  <Chip>{words(b.shotType)}</Chip>
                  {b.cameraMove !== "unknown" && <Chip>{words(b.cameraMove)}</Chip>}
                  {b.footageSource !== "original_filmed" && b.footageSource !== "unknown" && <Chip tone="warning">{words(b.footageSource)}</Chip>}
                  {b.productVisible && <Chip tone="success">product</Chip>}
                  {b.shotCount && b.shotCount > 1 ? <span className="text-xs text-foreground-muted">{b.shotCount} shots</span> : null}
                </span>
                <span>{b.visual}</span>
                {b.onScreenText && <span className="text-xs">▭ {b.onScreenText}</span>}
                {b.speech && <span className="text-xs text-foreground-muted">“{b.speech}”</span>}
              </li>
            ))}
          </ol>
        </Section>
      )}

      {c.textElements.length > 0 && (
        <Section title="Text on the creative" aside={`${words(c.textStyle.density)} · captions of speech: ${words(c.textStyle.captionsOfSpeech)}${c.textStyle.kineticWordByWord ? " · word by word" : ""}`}>
          <ul className="flex flex-col gap-1.5 text-sm">
            {c.textElements.map((t, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                {t.atSec !== null && <span className="w-12 text-xs text-foreground-muted tabular-nums">{t.atSec}s</span>}
                <Chip tone={t.kind === "price_or_badge" || t.kind === "offer_or_terms" ? "warning" : t.kind === "cta" ? "accent" : "neutral"}>{words(t.kind)}</Chip>
                <span className="min-w-0 [overflow-wrap:anywhere]">{t.text}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {(c.demonstrations.length > 0 || c.proof.length > 0) && (
        <Section title="Shown working · proof">
          {c.demonstrations.length > 0 && (
            <ul className="flex flex-col gap-1.5 text-sm">
              {c.demonstrations.map((d, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="w-12 text-xs text-foreground-muted tabular-nums">{secs(d.atSec)}</span>
                  <Chip tone="success">{words(d.feature)}</Chip>
                  <span className="min-w-0">{d.how}</span>
                  <span className="text-xs text-foreground-muted">({words(d.evidence)})</span>
                </li>
              ))}
            </ul>
          )}
          {c.proof.length > 0 && (
            <ul className="flex flex-col gap-1.5 border-t border-border pt-2 text-sm">
              {c.proof.map((p, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="w-12 text-xs text-foreground-muted tabular-nums">{secs(p.atSec)}</span>
                  <Chip tone={p.form === "shown" ? "success" : "warning"}>{words(p.type)}</Chip>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{p.detail}</span>
                  <span className="text-xs text-foreground-muted">{p.form === "shown" ? "shown" : "only stated"}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {video && (
        <Section title="Sound">
          <dl>
            <Row label="Voice">
              {words(c.audio.voiceType)}
              {c.audio.voiceType !== "none" && ` · ${words(c.audio.voiceGender)} · ${words(c.audio.voiceAge)} · ${words(c.audio.voiceEnergy)} · ${words(c.audio.voiceLanguage)}`}
              {c.audio.speakerOnCamera && " · on camera"}
            </Row>
            <Row label="First word">{secs(c.audio.firstSpeechSec)}</Row>
            <Row label="Music">
              {words(c.audio.musicMood)}
              {c.audio.musicTempo !== "none" && ` · ${c.audio.musicTempo}`}
            </Row>
            <Row label="Sound effects">
              <Chips items={c.audio.soundEffects} />
            </Row>
            {c.audio.notes && <Row label="Notes">{c.audio.notes}</Row>}
          </dl>
          {c.audio.transcript && (
            <details className="rounded-md bg-border/40 p-2 text-sm">
              <summary className="cursor-pointer text-xs font-medium text-foreground-muted">Transcript</summary>
              <p className="mt-2 whitespace-pre-line">{c.audio.transcript}</p>
              {c.audio.transcriptEnglish && <p className="mt-2 text-foreground-muted">{c.audio.transcriptEnglish}</p>}
            </details>
          )}
        </Section>
      )}

      <Section title="People, place and product">
        <dl>
          <Row label="People">
            {words(c.people.presence)} · {words(c.people.presenterType)}
            {c.people.description && <span className="block text-foreground-muted">{c.people.description}</span>}
          </Row>
          <Row label="Face in 2 s / to camera">
            {yesNo(c.people.faceInFirst2s)} / {yesNo(c.people.speaksToCamera)}
          </Row>
          <Row label="Looks">{words(c.people.lookLocal)}{c.people.ageGroups.length > 0 && ` · ${c.people.ageGroups.join(", ")}`}</Row>
          <Row label="Setting">
            {words(c.setting.primary)}
            {c.setting.others.length > 0 && ` (+ ${c.setting.others.map(words).join(", ")})`}
          </Row>
          {c.setting.localCues.length > 0 && <Row label="Georgian cues">{c.setting.localCues.join(" · ")}</Row>}
          {c.setting.foreignCues.length > 0 && <Row label="Foreign cues">{c.setting.foreignCues.join(" · ")}</Row>}
          <Row label="Product shown">
            {c.product.shown}
            {c.product.modelOrBrandVisible && ` — ${c.product.modelOrBrandVisible}`}
            <span className="mt-0.5 flex flex-wrap gap-1">
              <Chip>{words(c.product.form)}</Chip>
              {c.product.solarPanelVisible && <Chip tone="success">solar panel</Chip>}
              {c.product.simCardShown && <Chip tone="success">SIM card</Chip>}
              <Chip>on screen {words(c.product.screenShare)}</Chip>
            </span>
          </Row>
          <Row label="Moments">
            device {secs(c.product.firstVisibleSec)} · its footage {secs(c.product.firstFootageSec)} · problem {secs(c.moments.problemSec)} · offer {secs(c.moments.offerSec)} · price{" "}
            {secs(c.moments.priceSec)} · call to action {secs(c.moments.ctaSec)}
          </Row>
          <Row label="Seller identity">
            {c.branding.sellerFirstSec !== null ? `from ${c.branding.sellerFirstSec}s · ` : "never · "}
            <Chips items={c.branding.forms} />
          </Row>
          {(c.branding.otherBrands.length > 0 || c.branding.sourceSignals.length > 0) && (
            <Row label="Someone else's footage?">
              {c.branding.otherBrands.length > 0 && <span className="block">Other brands: {c.branding.otherBrands.join(", ")}</span>}
              <Chips items={c.branding.sourceSignals} tone="warning" />
            </Row>
          )}
          <Row label="Look">
            {words(c.visualStyle.cameraWork)} · {words(c.visualStyle.lighting)}
            {c.visualStyle.endCard && " · end card"}
            {c.visualStyle.layoutDevices.length > 0 && (
              <span className="mt-0.5 block">
                <Chips items={c.visualStyle.layoutDevices} />
              </span>
            )}
            <span className="block text-xs text-foreground-muted">{c.visualStyle.productionNotes}</span>
          </Row>
        </dl>
      </Section>
    </>
  );
}

const PRICE_TONE: Record<string, "warning" | "neutral" | "accent"> = { current: "warning", old_crossed_out: "neutral", monthly_installment: "accent" };

export function OfferSections({ o, metrics, market }: { o: OfferCopyReading; metrics: CopyMetrics; market: MarketContext | null }) {
  const s = o.specs;
  const spec: [string, string | null][] = [
    ["Resolution", s.resolution.join(" / ") || null],
    ["Night vision", s.nightVision === "not_stated" ? null : words(s.nightVision)],
    ["Battery", s.batteryMah ? `${s.batteryMah} mAh` : null],
    ["Solar panel", s.solarPanelWatts ? `${s.solarPanelWatts} W` : null],
    ["Memory card", [s.sdMaxGb && `up to ${s.sdMaxGb} GB`, s.cardIncludedGb && `${s.cardIncludedGb} GB included`].filter(Boolean).join(" · ") || null],
    ["Cloud", s.cloudStorage === null ? null : yesNo(s.cloudStorage)],
    ["App", s.appName],
    ["Zoom", s.zoom],
    ["Pan / tilt", s.panTilt],
    ["Auto-tracking", s.autoTracking === null ? null : yesNo(s.autoTracking)],
    ["Detection", s.detection.length ? s.detection.map(words).join(", ") : null],
    ["Two-way audio", s.twoWayAudio === null ? null : yesNo(s.twoWayAudio)],
    ["Siren / light", s.sirenOrSpotlight === null ? null : yesNo(s.sirenOrSpotlight)],
    ["Weatherproof", s.weatherproof],
    ["Range", s.rangeMeters ? `${s.rangeMeters} m` : null],
    ["Temperature", s.operatingTemp],
  ];
  const f = o.offer;
  return (
    <>
      <Section title="Offer and call to action" aside={market && market.n > 0 ? `market ${market.productType ? words(market.productType) : ""}: median ${market.medianGel} ₾ (${market.minGel}–${market.maxGel}, n=${market.n})` : undefined}>
        <dl>
          <Row label="Product">
            {o.product.name}
            {o.product.modelOrBrand && ` — ${o.product.modelOrBrand}`}
            <span className="mt-0.5 flex flex-wrap gap-1">
              <Chip>{words(o.product.connectivity)}</Chip>
              <Chip>{words(o.product.power)}</Chip>
              {o.product.rotates !== null && <Chip>{o.product.rotates ? "rotates" : "fixed"}</Chip>}
              {o.product.lensCount !== null && <Chip>{o.product.lensCount} lens</Chip>}
            </span>
          </Row>
          <Row label="Prices">
            {f.prices.length ? (
              <span className="flex flex-col gap-0.5">
                {f.prices.map((p, i) => (
                  <span key={i} className="flex flex-wrap items-baseline gap-1.5">
                    <Chip tone={PRICE_TONE[p.kind] ?? "neutral"} className={p.kind === "old_crossed_out" ? "line-through" : undefined}>
                      {p.amountGel} ₾
                    </Chip>
                    <span>{p.item}</span>
                    <span className="text-xs text-foreground-muted">
                      {words(p.kind)} · {p.where}
                    </span>
                  </span>
                ))}
              </span>
            ) : (
              <span className="text-foreground-muted">no price{f.priceOnRequest ? ` — “${f.priceOnRequest}”` : ""}</span>
            )}
            {f.discountPercent !== null && <span className="block">−{f.discountPercent}%</span>}
          </Row>
          {(f.included.length > 0 || f.gifts.length > 0) && (
            <Row label="In the box / gifts">
              {f.included.join(", ") || "—"}
              {f.gifts.length > 0 && <span className="block text-success">Gift: {f.gifts.join(", ")}</span>}
            </Row>
          )}
          <Row label="Delivery">
            {f.freeDelivery === null ? "not mentioned" : f.freeDelivery ? "free" : "paid"}
            {f.deliveryTime && ` · ${f.deliveryTime}`} · {words(f.deliveryArea)}
          </Row>
          <Row label="Payment">
            <Chips items={f.payment} tone="success" />
          </Row>
          <Row label="Warranty / returns">
            {f.warrantyMonths ? `${f.warrantyMonths} months` : "—"}
            {f.warrantyText && <span className="block text-xs">{f.warrantyText}</span>}
            {f.returns && <span className="block text-xs">{f.returns}</span>}
          </Row>
          <Row label="Installation">{words(f.installation)}</Row>
          <Row label="Urgency">
            {words(f.urgency)}
            {f.urgencyText && <span className="block text-xs">{f.urgencyText}</span>}
          </Row>
          {f.otherTerms.length > 0 && <Row label="Other terms">{f.otherTerms.join(" · ")}</Row>}
          <Row label="Call to action">
            <Quote text={o.cta.text} english={o.cta.english} />
            <span className="mt-0.5 flex flex-wrap gap-1">
              <Chips items={o.cta.channels} tone="accent" />
              {o.cta.phoneShown && <Chip>phone shown</Chip>}
              {o.cta.linkShown && <Chip>link shown</Chip>}
              {o.cta.keywordToSend && <Chip tone="accent">write “{o.cta.keywordToSend}”</Chip>}
            </span>
            <span className="block text-xs text-foreground-muted">
              asked {o.cta.asks ?? 0}× · {o.cta.positions.map(words).join(", ") || "—"}
            </span>
          </Row>
        </dl>
      </Section>

      <Section title={`Claims (${o.claims.length}) and specs`}>
        {o.claims.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm">
            {o.claims.map((c, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-1.5">
                <Chip>{words(c.category)}</Chip>
                <span className="min-w-0">{c.claim}</span>
                <span className="text-xs text-foreground-muted">{words(c.source)}</span>
              </li>
            ))}
          </ul>
        )}
        <dl className="grid gap-x-6 sm:grid-cols-2">
          {spec
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <Row key={k} label={k}>
                {v}
              </Row>
            ))}
        </dl>
        {s.conflicts.length > 0 && (
          <div className="rounded-md bg-critical/10 p-2 text-sm text-critical">
            <p className="text-xs font-medium">Contradicting specs</p>
            <ul className="list-disc pl-4">
              {s.conflicts.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      {(o.objections.length > 0 || o.useCases.length > 0) && (
        <Section title="Doubts it answers · who it is for">
          {o.objections.length > 0 && (
            <ul className="flex flex-col gap-1.5 text-sm">
              {o.objections.map((x, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-1.5">
                  <Chip tone="success">{words(x.objection)}</Chip>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{x.quote}</span>
                  <span className="text-xs text-foreground-muted">{words(x.source)}</span>
                </li>
              ))}
            </ul>
          )}
          {o.useCases.length > 0 && (
            <dl>
              <Row label="Use cases">
                <Chips items={o.useCases} tone="accent" />
              </Row>
            </dl>
          )}
        </Section>
      )}

      <Section title="The copy" aside={`${metrics.words} words · ${metrics.lines} lines · ${metrics.emojis} emoji`}>
        <dl>
          {o.copy.firstLineEnglish && <Row label="First line (EN)">{o.copy.firstLineEnglish}</Row>}
          <Row label="Outline">{o.copy.outline.join(" → ") || "—"}</Row>
          <Row label="Address / languages">
            {words(o.copy.addressForm)} · {o.copy.languages.join(", ") || "—"}
          </Row>
          <Row label="Measured">
            first line {metrics.firstLineWords} words · {metrics.bulletLines} bullet lines · {metrics.hashtags} hashtags · {metrics.exclamations}! {metrics.questions}? ·{" "}
            {metrics.priceMentions} prices · phone {yesNo(metrics.hasPhone)} · link {yesNo(metrics.hasLink)} · Latin {Math.round(metrics.latinShare * 100)}% ·{" "}
            {metrics.avgSentenceWords ?? "—"} words/sentence
          </Row>
        </dl>
        {o.copy.languageIssues.length > 0 && (
          <div className="rounded-md bg-warning/10 p-2 text-sm">
            <p className="text-xs font-medium text-warning">Georgian language issues</p>
            <ul className="flex flex-col gap-1">
              {o.copy.languageIssues.map((l, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-1.5">
                  <span className="line-through decoration-critical">{l.quote}</span>
                  {l.correction && <span>→ {l.correction}</span>}
                  <span className="text-xs text-foreground-muted">{words(l.issue)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>
    </>
  );
}

type AnyAnswer = { type: string; choice?: string; confidence?: number; probabilities?: Record<string, number>; noul?: number; score?: number };

function DecisionRow({ name, q, a }: { name: string; q: DecisionQuestion; a: AnyAnswer | undefined }) {
  if (!a) return null;
  if (q.type === "choice") {
    const alternatives = Object.entries(a.probabilities ?? {})
      .filter(([k, p]) => k !== a.choice && p >= 0.15)
      .sort((x, y) => y[1] - x[1])
      .slice(0, 2);
    return (
      <div className="flex flex-col py-1 text-sm">
        <span className="flex items-baseline justify-between gap-2">
          <span className="text-foreground-muted">{words(name)}</span>
          <span className="text-right">
            {words(a.choice ?? "—")} <span className="text-xs text-foreground-muted">{pct(a.confidence)}</span>
          </span>
        </span>
        {alternatives.length > 0 && (
          <span className="text-right text-[11px] text-foreground-muted">or {alternatives.map(([k, p]) => `${words(k)} ${pct(p)}`).join(", ")}</span>
        )}
      </div>
    );
  }
  if (q.type === "score") {
    const level = q.criteria[Math.round(a.score ?? 0)]?.split(":")[0];
    return (
      <div className="flex items-center justify-between gap-2 py-1 text-sm">
        <span className="text-foreground-muted">{words(name)}</span>
        <span className="flex items-center gap-2">
          <span className="text-right text-xs text-foreground-muted">{level}</span>
          <Bar value={a.score ?? 0} max={q.criteria.length - 1} />
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-2 py-1 text-sm">
      <span className="text-foreground-muted">{words(name)}</span>
      <span className="flex items-center gap-2">
        <span className="w-9 text-right text-xs tabular-nums">{pct(a.noul)}</span>
        <Bar value={a.noul ?? 0} />
      </span>
    </div>
  );
}

const GROUPS = [
  { title: "J1 · hook and creative", questions: JEV_CREATIVE as Record<string, DecisionQuestion>, key: "creative" },
  { title: "J2 · message and persuasion", questions: JEV_MESSAGE as Record<string, DecisionQuestion>, key: "message" },
  { title: "J3 · offer and conversion", questions: JEV_OFFER as Record<string, DecisionQuestion>, key: "offer" },
] as const;

export function JevSections({ v2, stats }: { v2: StoredAnalysisV2; stats: Partial<Record<StatsFeatureKey, boolean>> }) {
  const entries = Object.entries(stats) as [StatsFeatureKey, boolean][];
  return (
    <>
      <Section title="What counts in the winner statistics" aside="yes/no features — same judge and measurements for every ad">
        <div className="flex flex-wrap gap-1.5">
          {entries.map(([k, v]) => (
            <Chip key={k} tone={v ? "success" : "neutral"} className={v ? undefined : "line-through opacity-70"}>
              {STATS_FEATURES[k].label}
            </Chip>
          ))}
        </div>
      </Section>
      {GROUPS.map((g) => {
        const answers = v2.decisions[g.key] as unknown as Record<string, AnyAnswer>;
        return (
          <Section key={g.key} title={`Jev ${g.title}`}>
            <div className="grid gap-x-6 sm:grid-cols-2">
              {Object.entries(g.questions).map(([name, q]) => (
                <DecisionRow key={name} name={name} q={q} a={answers[name]} />
              ))}
            </div>
          </Section>
        );
      })}
    </>
  );
}
