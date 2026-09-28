import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { AdThumb } from "@/components/competitors/ad-card";
import { Filmstrip } from "@/components/competitors/filmstrip";
import { ReanalyzeButton } from "@/components/competitors/reanalyze-button";
import { TeardownButton } from "@/components/competitors/teardown-button";
import { TeardownView } from "@/components/competitors/teardown-view";
import { CreativeSections, JevSections, OfferSections, ReadingSummary } from "@/components/competitors/reading-v2";
import { V1Decisions, V1ReadingView } from "@/components/competitors/reading-v1";
import { Row, pct, secs } from "@/components/competitors/reading-parts";
import { IdeaGenerator } from "@/components/competitors/idea-generator";
import { productChoices } from "@/lib/competitors/ideas";
import { formatNumber } from "@/lib/analytics/format";
import { isUuid } from "@/lib/inventory/images";
import { PLATFORM_LABEL, PRODUCT_LABEL, TIER_LABEL, TIER_VARIANT } from "@/lib/competitors/labels";
import { getAdDetailView } from "@/lib/competitors/adDetailView";
import { isTeardownRunning } from "@/lib/competitors/teardown";
import { mergedCutsPerTenSec, statsFeaturesV2 } from "@/lib/competitors/taxonomy";
import type { StoredAnalysisV2 } from "@/lib/competitors/analyze";

export default async function CompetitorAdPage(props: PageProps<"/competitors/ads/[adId]">) {
  const { adId } = await props.params;
  const [ad, products] = await Promise.all([isUuid(adId) ? getAdDetailView(adId) : null, productChoices()]);
  if (!ad) notFound();
  const parsed = ad.parsed;
  const v2 = parsed?.version === 2 ? (parsed.v2 as StoredAnalysisV2) : null;
  const m = ad.measurements;
  const own = ad.source === "own";
  const teardown = ad.teardownState;
  const stats = v2
    ? statsFeaturesV2({
        displayFormat: ad.displayFormat,
        ctaType: ad.ctaType,
        measurements: m ? { aspect: m.aspect, durationSec: m.durationSec, cuts: m.cuts } : null,
        thumbAspect: ad.thumbAspect,
        v2: v2.creative && v2.offerCopy ? { creative: v2.creative, offerCopy: v2.offerCopy } : null,
        v1: v2.v1Reading,
        jev: v2.decisions,
      })
    : null;
  const cs = ad.competitorScore;
  const os = ad.ownScore;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: own ? "/competitors/ads?source=own" : "/competitors/ads", label: own ? "Our ads" : "Competitor ads" }}
        title={ad.page.name}
        badges={
          <>
            {ad.tier && <Badge variant={TIER_VARIANT[ad.tier] ?? "neutral"}>{TIER_LABEL[ad.tier] ?? ad.tier}</Badge>}
            {ad.score !== null && <Badge>score {Math.round(ad.score)}</Badge>}
            {ad.productType && <Badge>{PRODUCT_LABEL[ad.productType] ?? ad.productType}</Badge>}
            <Badge variant={ad.isActive ? "success" : "neutral"}>{ad.isActive ? "running" : "stopped"}</Badge>
            {parsed && <Badge>{parsed.version === 2 ? (v2?.creative ? "v2 reading" : "v2 judgements") : "v1 reading"}</Badge>}
          </>
        }
        actions={
          <>
            {parsed && <TeardownButton adId={ad.id} hasTeardown={Boolean(teardown?.result)} initiallyRunning={isTeardownRunning(teardown)} />}
            <ReanalyzeButton adId={ad.id} label={parsed ? "Re-analyse" : "Analyse now"} />
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <Card>
            <CardContent className="flex flex-col gap-3 pt-4">
              <Filmstrip adId={ad.id} hasVideo={ad.archivedVideo} hasImage={ad.archivedImage} hasThumb={ad.hasThumb} frames={ad.frames.map((f) => ({ atSec: f.atSec }))} />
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
              <CardTitle>{own ? "Why this tier" : "Delivery (observed)"}</CardTitle>
            </CardHeader>
            <CardContent>
              <dl>
                <Row label="Started">{ad.startDate.toLocaleDateString()}</Row>
                <Row label={ad.isActive ? "Running for" : "Ran for"}>{formatNumber(ad.lifetime)} days</Row>
                {!own && <Row label="Copies">{ad.collationCount ?? 1}× (same creative + text)</Row>}
                <Row label="Placements">{ad.platforms.map((p) => PLATFORM_LABEL[p] ?? p).join(", ") || "—"}</Row>
                <Row label="Format">{ad.displayFormat?.toLowerCase() ?? "—"}</Row>
                <Row label="Button">{ad.ctaText ?? ad.ctaType ?? "—"}</Row>
                {(ad.landingDomain || ad.linkUrl) && <Row label="Link">{ad.landingDomain ?? ad.linkUrl}</Row>}
              </dl>
              {cs && (
                <p className="mt-2 rounded-md bg-border/40 p-2 text-sm">
                  {cs.reason}
                  {cs.lifetimePct !== null && cs.lifetimePct !== undefined && (
                    <span className="mt-1 block text-xs text-foreground-muted">
                      vs {cs.cohort === "page" ? "this advertiser's" : "all competitors'"} ads — lifetime {pct(cs.lifetimePct)}, copies {pct(cs.duplicationPct)}, placements{" "}
                      {pct(cs.placementPct)}
                      {cs.conceptSpanPct != null && `, creative span ${pct(cs.conceptSpanPct)}, relaunches ${pct(cs.launchesPct)}`} percentile
                    </span>
                  )}
                </p>
              )}
              {os && (
                <div className="mt-2 flex flex-col gap-1 rounded-md bg-border/40 p-2 text-sm">
                  <p>{os.reason}</p>
                  {os.costIndex !== null && (
                    <p className="text-xs text-foreground-muted">
                      Cost index {os.costIndex} ({os.window}, {os.windowFrom ?? "—"} → {os.windowTo ?? "—"}; {os.referenceAds} ads from {os.referenceFamilies} other families)
                    </p>
                  )}
                  <details className="text-xs text-foreground-muted">
                    <summary className="cursor-pointer">How the index works</summary>
                    <p className="mt-1">{os.definition}</p>
                  </details>
                </div>
              )}
            </CardContent>
          </Card>

          {ad.concept && (ad.concept.adCount > 1 || ad.concept.launches > 1) && (
            <Card>
              <CardHeader>
                <CardTitle>{own ? "Creative family" : "The same creative in other ads"}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-2">
                <p className="text-sm">
                  {ad.concept.adCount} ads, launched on {ad.concept.launches} different days over {ad.concept.spanDays} days
                  {ad.concept.activeAdCount > 0 ? ` — ${ad.concept.activeAdCount} still running` : ""}.
                </p>
                {ad.siblings.length > 0 && (
                  <ul className="grid grid-cols-3 gap-2">
                    {ad.siblings.map((s) => (
                      <li key={s.id}>
                        <Link href={`/competitors/ads/${s.id}`} className="flex flex-col gap-0.5 text-[11px] text-foreground-muted hover:text-accent">
                          <AdThumb id={s.id} hasThumb={s.hasThumb} className="aspect-square w-full rounded border border-border object-cover" />
                          <span>
                            {s.startDate.toLocaleDateString()} {s.isActive ? "· live" : ""}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}

          {m && (
            <Card>
              <CardHeader>
                <CardTitle>Video file (measured)</CardTitle>
              </CardHeader>
              <CardContent>
                <dl>
                  <Row label="Length">{secs(m.durationSec)}</Row>
                  <Row label="Frame">
                    {m.width && m.height ? `${m.width}×${m.height} (${m.aspect})` : "—"}
                    {m.fps ? ` · ${m.fps} fps` : ""}
                  </Row>
                  <Row label="Cuts">
                    {m.cuts.length} hard cuts · {mergedCutsPerTenSec(m.cuts, m.durationSec) ?? "—"} per 10 s after merging flurries
                  </Row>
                  <Row label="Loudness">{m.loudnessLufs === null ? (m.hasAudio ? "—" : "no audio track") : `${m.loudnessLufs} LUFS`}</Row>
                  <Row label="Silent start">{secs(m.silentStartSec)}</Row>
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

          {teardown && <TeardownView state={teardown} />}

          {!parsed ? (
            <Card>
              <CardContent className="pt-4 text-sm text-foreground-muted">
                {ad.analysisError ? `Last analysis failed: ${ad.analysisError}` : "Not analysed yet — it will be in the next scan, or press Analyse now."}
              </CardContent>
            </Card>
          ) : parsed.version === 1 ? (
            <>
              <V1ReadingView reading={parsed.v1.reading} sawMedia={parsed.v1.sawMedia} />
              <V1Decisions analysis={parsed.v1} />
            </>
          ) : (
            v2 && (
              <>
                <ReadingSummary v2={v2} />
                {v2.creative ? (
                  <CreativeSections c={v2.creative} />
                ) : (
                  v2.v1Reading && <V1ReadingView reading={v2.v1Reading} sawMedia={v2.sawMedia} note="judged with the v2 questions; not re-watched yet" />
                )}
                {v2.offerCopy && <OfferSections o={v2.offerCopy} metrics={v2.copyMetrics} market={v2.marketContext ?? null} />}
                {stats && <JevSections v2={v2} stats={stats} />}
              </>
            )
          )}
          {ad.analysisError && parsed && <p className="text-xs text-warning">The latest re-analysis failed: {ad.analysisError}</p>}
        </div>
      </div>
    </div>
  );
}
