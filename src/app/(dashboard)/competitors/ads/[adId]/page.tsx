import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { AdThumb } from "@/components/competitors/ad-card";
import { ReanalyzeButton } from "@/components/competitors/reanalyze-button";
import { IdeaGenerator } from "@/components/competitors/idea-generator";
import { productChoices } from "@/lib/competitors/ideas";
import { formatNumber } from "@/lib/analytics/format";
import { isUuid } from "@/lib/inventory/images";
import { PLATFORM_LABEL, PRODUCT_LABEL, TIER_LABEL, TIER_VARIANT, humanize } from "@/lib/competitors/labels";
import { getAdDetail } from "@/lib/competitors/queries";
import { AD_QUESTIONS } from "@/lib/competitors/schemas";
import type { NoulAnswer, ScoreAnswer } from "@/lib/competitors/models";

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);
const sec = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v}s`);

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[9rem_minmax(0,1fr)] gap-2 py-1 text-sm">
      <dt className="text-foreground-muted">{label}</dt>
      <dd className="[overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Bar({ value, max = 1 }: { value: number; max?: number }) {
  return (
    <span className="inline-block h-1.5 w-20 overflow-hidden rounded-full bg-border align-middle">
      <span className="block h-full rounded-full bg-accent" style={{ width: `${Math.round((value / max) * 100)}%` }} />
    </span>
  );
}

const NOUL_GROUPS: { title: string; keys: string[] }[] = [
  { title: "Offer", keys: ["showsPrice", "showsDiscount", "freeDelivery", "payOnDelivery", "warranty", "giftOrBundle", "installments", "urgency"] },
  { title: "Persuasion", keys: ["socialProof", "specsList", "appControl", "nightVision", "noWifiNeeded", "productInFirst3s", "localFeel", "messageCta"] },
];

export default async function CompetitorAdPage(props: PageProps<"/competitors/ads/[adId]">) {
  const { adId } = await props.params;
  const [ad, products] = await Promise.all([isUuid(adId) ? getAdDetail(adId) : null, productChoices()]);
  if (!ad) notFound();
  const a = ad.analysis;
  const r = a?.reading;
  const d = a?.decisions as Record<string, { type: string; choice?: string; confidence?: number; noul?: number; score?: number }> | undefined;
  const m = ad.measurements;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors/ads", label: "Competitor ads" }}
        title={ad.page.name}
        badges={
          <>
            {ad.tier && <Badge variant={TIER_VARIANT[ad.tier] ?? "neutral"}>{TIER_LABEL[ad.tier] ?? ad.tier}</Badge>}
            {ad.score !== null && <Badge>score {ad.score}</Badge>}
            {ad.productType && <Badge>{PRODUCT_LABEL[ad.productType] ?? ad.productType}</Badge>}
            <Badge variant={ad.isActive ? "success" : "neutral"}>{ad.isActive ? "running" : "stopped"}</Badge>
          </>
        }
        actions={<ReanalyzeButton adId={ad.id} label={a ? "Re-analyse" : "Analyse now"} />}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <Card>
            <CardContent className="flex flex-col gap-3 pt-4">
              <AdThumb id={ad.id} hasThumb={ad.hasThumb} className="w-full rounded-md border border-border" />
              {ad.frames.length > 0 && (
                <div className="grid grid-cols-3 gap-1">
                  {ad.frames.map((f, i) => (
                    <figure key={i} className="flex flex-col gap-0.5">
                      {/* eslint-disable-next-line @next/next/no-img-element -- session-protected bytes route */}
                      <img src={`/api/competitors/media/${ad.id}?frame=${i}`} alt="" className="rounded border border-border" />
                      <figcaption className="text-center text-[11px] text-foreground-muted">{f.atSec}s</figcaption>
                    </figure>
                  ))}
                </div>
              )}
              {ad.source === "ad_library" && (
                <a href={`https://www.facebook.com/ads/library/?id=${ad.adArchiveId}`} target="_blank" rel="noreferrer" className="text-sm text-accent hover:underline">
                  Open in Meta Ad Library ↗
                </a>
              )}
            </CardContent>
          </Card>
          {ad.realMetrics && (
            <Card>
              <CardHeader>
                <CardTitle>Real results (our ad)</CardTitle>
              </CardHeader>
              <CardContent>
                <dl>
                  <Row label="Spend">
                    {ad.realMetrics.spend} {ad.realMetrics.currency}
                  </Row>
                  <Row label="Conversations">
                    {formatNumber(ad.realMetrics.conversations)}
                    {ad.realMetrics.costPerConversation !== null && ` · ${ad.realMetrics.costPerConversation} ${ad.realMetrics.currency} each`}
                  </Row>
                  <Row label="Impressions">{formatNumber(ad.realMetrics.impressions)}</Row>
                  <Row label="Clicks">
                    {formatNumber(ad.realMetrics.clicks)}
                    {ad.realMetrics.ctr !== null && ` · CTR ${ad.realMetrics.ctr}%`}
                  </Row>
                  {ad.realMetrics.videoViews > 0 && <Row label="Video views">{formatNumber(ad.realMetrics.videoViews)}</Row>}
                  <Row label="Engagement">
                    {ad.realMetrics.reactions ?? "—"} reactions · {ad.realMetrics.comments ?? "—"} comments · {ad.realMetrics.shares ?? "—"} shares
                  </Row>
                  <Row label="Ran">
                    {ad.realMetrics.firstDay} → {ad.realMetrics.lastDay}
                  </Row>
                </dl>
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader>
              <CardTitle>{ad.realMetrics ? "Delivery" : "Delivery (observed)"}</CardTitle>
            </CardHeader>
            <CardContent>
              <dl>
                <Row label="Started">{ad.startDate.toLocaleDateString()}</Row>
                <Row label={ad.isActive ? "Running for" : "Ran for"}>{formatNumber(ad.lifetime)} days</Row>
                <Row label="Copies">{ad.collationCount ?? 1}× (same creative + text)</Row>
                <Row label="Placements">{ad.platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(", ") || "—"}</Row>
                <Row label="Format">{ad.displayFormat?.toLowerCase() ?? "—"}</Row>
                <Row label="Button">{ad.ctaText ?? "—"}</Row>
                {ad.linkUrl && <Row label="Link">{ad.linkUrl}</Row>}
                <Row label="First seen by us">{ad.firstSeenAt.toLocaleDateString()}</Row>
              </dl>
              {ad.scoreDetail && (
                <p className="mt-2 rounded-md bg-border/40 p-2 text-sm">
                  {ad.scoreDetail.reason}
                  {ad.scoreDetail.lifetimePct !== null && ad.scoreDetail.lifetimePct !== undefined && (
                    <span className="mt-1 block text-xs text-foreground-muted">
                      vs {ad.scoreDetail.cohort === "page" ? "this advertiser's" : "all competitors'"} ads — lifetime {pct(ad.scoreDetail.lifetimePct)}, copies{" "}
                      {pct(ad.scoreDetail.duplicationPct)}, placements {pct(ad.scoreDetail.placementPct)} percentile
                    </span>
                  )}
                </p>
              )}
            </CardContent>
          </Card>
          {m && (
            <Card>
              <CardHeader>
                <CardTitle>Video file (measured)</CardTitle>
              </CardHeader>
              <CardContent>
                <dl>
                  <Row label="Length">{sec(m.durationSec)}</Row>
                  <Row label="Frame">{m.width && m.height ? `${m.width}×${m.height} (${m.aspect})` : "—"}{m.fps ? ` · ${m.fps} fps` : ""}</Row>
                  <Row label="Cuts">
                    {m.cuts.length} ({m.cutsPerTenSec ?? "—"} per 10s, avg shot {sec(m.avgShotSec)})
                  </Row>
                  <Row label="Loudness">{m.loudnessLufs === null ? (m.hasAudio ? "—" : "no audio track") : `${m.loudnessLufs} LUFS`}</Row>
                  <Row label="Silent start">{sec(m.silentStartSec)}</Row>
                </dl>
              </CardContent>
            </Card>
          )}
        </div>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Recreate or improve it for our product</CardTitle>
            </CardHeader>
            <CardContent>
              <IdeaGenerator sourceAdId={ad.id} products={products.map((p) => ({ sku: p.sku, label: `${p.nameKa ?? p.name} — ${p.salePriceGel} ₾` }))} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Ad text</CardTitle>
            </CardHeader>
            <CardContent>
              {ad.title && <p className="mb-2 font-medium">{ad.title}</p>}
              <p className="text-sm whitespace-pre-line [overflow-wrap:anywhere]">{ad.body ?? "—"}</p>
            </CardContent>
          </Card>

          {!a ? (
            <Card>
              <CardContent className="pt-4 text-sm text-foreground-muted">
                {ad.analysisError ? `Last analysis failed: ${ad.analysisError}` : "Not analysed yet — it will be in the next scan, or press Analyse now."}
              </CardContent>
            </Card>
          ) : (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>What Gemini saw ({a.sawMedia === "text" ? "text only — the media link had expired" : `watched the ${a.sawMedia}`})</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  <p className="text-sm">{r!.summary}</p>
                  <dl>
                    <Row label="Product">{r!.productShown}{r!.productModel ? ` — ${r!.productModel}` : ""}</Row>
                    <Row label="Hook">
                      <span className="block">{r!.hook.verbatim}</span>
                      <span className="block text-foreground-muted">{r!.hook.english}</span>
                      <span className="block text-xs text-foreground-muted">Seen: {r!.hook.visual}</span>
                    </Row>
                    <Row label="Offer">
                      {r!.offer.pricesGel.length ? `${r!.offer.pricesGel.join(" / ")} ₾` : "no price"}
                      {r!.offer.oldPriceGel ? ` (was ${r!.offer.oldPriceGel} ₾)` : ""}
                      {r!.offer.discountPercent ? ` · −${r!.offer.discountPercent}%` : ""}
                      {r!.offer.terms.length > 0 && <span className="block text-foreground-muted">{r!.offer.terms.join(" · ")}</span>}
                    </Row>
                    <Row label="Asks viewer to">{r!.offer.callToAction ?? "—"}</Row>
                    <Row label="Claims">{r!.claims.join(" · ") || "—"}</Row>
                    <Row label="Timing">
                      product {sec(r!.timing.productFirstSeenSec)} · price {sec(r!.timing.priceFirstShownSec)} · call to action {sec(r!.timing.callToActionSec)} · brand{" "}
                      {sec(r!.timing.brandOrLogoSec)}
                    </Row>
                  </dl>
                </CardContent>
              </Card>

              {r!.timeline.length > 1 && (
                <Card>
                  <CardHeader>
                    <CardTitle>Scene by scene</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ol className="flex flex-col divide-y divide-border text-sm">
                      {r!.timeline.map((s, i) => (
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
                  </CardContent>
                </Card>
              )}

              <Card>
                <CardHeader>
                  <CardTitle>Sound &amp; look</CardTitle>
                </CardHeader>
                <CardContent>
                  <dl>
                    <Row label="Voice">{r!.audio.hasVoiceover ? r!.audio.voice ?? "yes" : "no voiceover"}</Row>
                    {r!.audio.voiceoverEnglish && <Row label="Voiceover (EN)">{r!.audio.voiceoverEnglish}</Row>}
                    <Row label="Music">{r!.audio.music ?? "none"}</Row>
                    <Row label="Sound effects">{r!.audio.soundEffects ?? "none"}</Row>
                    <Row label="Subtitles">{r!.audio.subtitles ? "yes" : "no"}</Row>
                    <Row label="Camera footage">{r!.visuals.showsCameraFootage ? "shown" : "not shown"}{r!.visuals.showsPhoneApp ? " · phone app shown" : ""}</Row>
                    <Row label="People">{r!.visuals.people ?? "nobody"}</Row>
                    <Row label="Setting">{r!.visuals.setting}</Row>
                    <Row label="Production">{r!.visuals.productionNotes}</Row>
                    <Row label="Text on creative">{r!.visuals.textDensity} · {r!.visuals.orientation}</Row>
                  </dl>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Jev&apos;s judgements (probability)</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                    {(["hookType", "primaryAngle", "tone", "voiceStyle", "creativeStyle"] as const).map((k) => (
                      <div key={k} className="flex items-center justify-between gap-2 text-sm">
                        <span className="text-foreground-muted">{humanize(k.replace(/([A-Z])/g, " $1").toLowerCase())}</span>
                        <span>
                          {humanize(d?.[k]?.choice)} <span className="text-xs text-foreground-muted">{pct(d?.[k]?.confidence)}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                    {(["hookStrength", "offerClarity", "productionQuality", "pacing", "musicEnergy"] as const).map((k) => {
                      const ans = d?.[k] as ScoreAnswer | undefined;
                      const levels = AD_QUESTIONS[k].criteria;
                      return (
                        <div key={k} className="flex items-center justify-between gap-2 text-sm">
                          <span className="text-foreground-muted">{humanize(k.replace(/([A-Z])/g, " $1").toLowerCase())}</span>
                          <span className="flex items-center gap-2">
                            <span className="text-xs text-foreground-muted">{ans ? levels[Math.round(ans.score)]?.split(":")[0] : "—"}</span>
                            {ans && <Bar value={ans.score} max={levels.length - 1} />}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {NOUL_GROUPS.map((g) => (
                    <div key={g.title}>
                      <p className="mb-1 text-xs font-medium text-foreground-muted">{g.title}</p>
                      <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
                        {g.keys.map((k) => {
                          const ans = d?.[k] as NoulAnswer | undefined;
                          return (
                            <div key={k} className="flex items-center justify-between gap-2 text-sm">
                              <span className="text-foreground-muted">{humanize(k.replace(/([A-Z0-9]+)/g, " $1").toLowerCase())}</span>
                              <span className="flex items-center gap-2">
                                <span className="w-9 text-right text-xs tabular-nums">{pct(ans?.noul)}</span>
                                {ans && <Bar value={ans.noul} />}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  <p className="text-xs text-foreground-muted">
                    {a.visionModel} read the creative, {a.decisionModel} judged it · cost ${a.costUsd?.toFixed(4) ?? "?"}
                  </p>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
