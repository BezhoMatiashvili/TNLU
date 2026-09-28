import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { AdThumb } from "@/components/competitors/ad-card";
import { PriceStripChart, LaunchesChart } from "@/components/competitors/market-charts";
import { PrevalenceLegend, PrevalenceList, SegmentChips, ShareBars, VoiceList } from "@/components/competitors/market-bars";
import { VoiceLabelButton } from "@/components/competitors/voice-label-button";
import { formatNumber } from "@/lib/analytics/format";
import { prisma } from "@/lib/db";
import { getMarketOverview, type MarketOverview } from "@/lib/competitors/market";
import { getCustomerVoice, type CustomerVoiceSummary } from "@/lib/competitors/customerVoice";
import { productTypeOf } from "@/lib/competitors/offerFacts";
import { OUTCOME_LABEL, PRODUCT_LABEL, SEGMENT_FAMILIES, resolveSegment } from "@/lib/competitors/labels";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

/** Questions for the advisor, written from what this page found — so a click asks about the real gap. */
function advisorQuestions(market: MarketOverview, voice: CustomerVoiceSummary, productName: string): string[] {
  const qs = [`What ad should I make for our ${productName} to beat these competitors?`];
  const topObjection = voice.objections.find((o) => o.key !== "other");
  if (topObjection) qs.push(`${topObjection.sharePct}% of our ${productName} chats raise "${topObjection.label}". How should the ad answer it?`);
  const price = market.prices[0];
  const withheld = market.offerTerms.find((t) => t.key === "priceOnRequest");
  if (withheld && withheld.all.k > 0) qs.push(`Should our ${productName} ad show the price, when ${withheld.all.k} of ${withheld.all.n} competitor ad families hide it?`);
  else if (price?.n) qs.push(`How should we position our ${productName} price against competitors (median ${price.medianGel} ₾, n=${price.n})?`);
  const white = market.whitespace[0];
  if (white) qs.push(`Competitors barely use "${white.label}". Is it a good angle for our ${productName} ad?`);
  return qs.slice(0, 4);
}

export default async function MarketPage(props: PageProps<"/competitors/market">) {
  const sp = await props.searchParams;
  const products = await prisma.product.findMany({
    where: { isActive: true, archivedAt: null, kind: "item" },
    select: { sku: true, name: true, nameKa: true, category: true, description: true },
    orderBy: { name: "asc" },
  });
  const ours = products
    .map((p) => ({ sku: p.sku, name: p.name, type: productTypeOf(p) }))
    .filter((p): p is { sku: string; name: string; type: string } => p.type !== null);
  const requested = one(sp.product) ?? ours[0]?.type ?? "all";
  const segment = resolveSegment(requested);
  const [market, voice] = await Promise.all([getMarketOverview({ productType: segment.key }), getCustomerVoice({ productType: segment.key })]);
  const ourProduct = ours.find((o) => o.type === segment.focusType) ?? (segment.types ? ours.find((o) => segment.types!.includes(o.type)) : undefined);
  const productName = ourProduct?.name ?? segment.label;
  const focusPrice = market.prices.find((p) => p.productType === segment.focusType) ?? market.prices[0];
  const questions = advisorQuestions(market, voice, productName);
  const evergreenIds = market.evergreen.map((e) => e.adIds[0]!);
  const withThumb = new Set(
    evergreenIds.length ? (await prisma.competitorAd.findMany({ where: { id: { in: evergreenIds }, thumb: { not: null } }, select: { id: true } })).map((r) => r.id) : [],
  );
  const askHref = (q: string) => `/competitors/advisor?q=${encodeURIComponent(q)}${ourProduct ? `&product=${ourProduct.sku}` : ""}`;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title="Market for my product"
        description={
          <>
            Everything counted from competitor ads and our own chats for one product segment, before you make an ad. Hooks, offers and angles count
            creative families (a relaunched creative counts once); prices compare one product type at a time.
          </>
        }
      />
      <SegmentChips
        current={segment.key}
        hrefFor={(key) => `/competitors/market?product=${key}`}
        ours={[...new Map(ours.map((o) => [o.type, { key: o.type, label: `${o.name} (${PRODUCT_LABEL[o.type] ?? o.type})` }])).values()]}
        families={Object.entries(SEGMENT_FAMILIES).map(([key, f]) => ({ key, label: f.label }))}
      />
      <p className="text-sm text-foreground-muted">
        Segment: <span className="font-medium text-foreground">{market.segment.label}</span>
      </p>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Live competitor ads" value={formatNumber(market.totals.liveAds)} caption={`${formatNumber(market.totals.adsTracked)} tracked in total`} />
        <StatTile label="Advertisers with live ads" value={formatNumber(market.totals.advertisers)} />
        <StatTile
          label="Analysed ad families"
          value={formatNumber(market.totals.families)}
          caption={`${formatNumber(market.totals.winnerFamilies)} winners · ${formatNumber(market.totals.analysedV2)} ads with v2 judgements`}
        />
        <StatTile
          label="Our price vs market"
          value={market.ourProduct ? `${market.ourProduct.priceGel} ₾` : "—"}
          caption={
            focusPrice?.medianGel != null
              ? `competitor median ${focusPrice.medianGel} ₾ (n=${focusPrice.n}, ${focusPrice.label})`
              : focusPrice
                ? (focusPrice.note ?? undefined)
                : "no competitor prices"
          }
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Ask the advisor about this</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-1.5">
            {questions.map((q) => (
              <li key={q}>
                <Link href={askHref(q)} className="text-sm text-accent hover:underline [overflow-wrap:anywhere]">
                  {q} →
                </Link>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>What the market charges (single-camera prices stated in ads)</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {market.prices.length === 0 && <p className="text-sm text-foreground-muted">No competitor ad in this segment states a single-camera price yet.</p>}
          {market.prices.map((p) => {
            const points = p.perAdvertiser.flatMap((a) => a.points.map((price) => ({ name: a.name, price })));
            return (
              <div key={p.productType} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm font-medium">{p.label}</p>
                  <p className="text-xs tabular-nums text-foreground-muted">
                    n={p.n}
                    {p.n > 0 && ` · ${p.minGel}–${p.maxGel} ₾ · median ${p.medianGel} ₾`}
                    {p.n >= 4 && ` · middle half ${p.p25Gel}–${p.p75Gel} ₾`}
                  </p>
                </div>
                {p.note && <p className="rounded-md bg-warning/10 px-2 py-1 text-xs text-warning">{p.note}</p>}
                {points.length > 0 && (
                  <PriceStripChart
                    points={points}
                    advertisers={p.perAdvertiser.map((a) => a.name)}
                    p25={p.p25Gel}
                    median={p.medianGel}
                    p75={p.p75Gel}
                    ours={market.ourProduct && p.productType === (segment.focusType ?? p.productType) ? { label: market.ourProduct.name, priceGel: market.ourProduct.priceGel } : null}
                  />
                )}
                {p.perAdvertiser.length > 0 && (
                  <p className="text-xs text-foreground-muted">
                    {p.perAdvertiser.map((a) => `${a.name}: ${a.points.join(", ")} ₾`).join(" · ")}
                  </p>
                )}
              </div>
            );
          })}
          {market.ourProduct && market.ourProduct.offers.length > 0 && (
            <p className="text-xs text-foreground-muted">Our offers: {market.ourProduct.offers.map((o) => `${o.name} ${o.priceGel} ₾`).join(" · ")}</p>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Share of voice (live camera ads)</CardTitle>
          </CardHeader>
          <CardContent>
            <ShareBars
              empty="No live competitor ads in this segment."
              rows={market.shareOfVoice.slice(0, 10).map((s) => ({
                key: s.pageId,
                label: s.name,
                value: `${s.liveAds} ads · ${s.sharePct}%${s.winners ? ` · ${s.winners} winners` : ""}`,
                pct: s.sharePct,
                href: `/competitors/advertisers/${s.pageId}`,
              }))}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Launches per week (camera ads by start date)</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            {market.launches.byAdvertiser.length ? (
              <LaunchesChart weeks={market.launches.weeks} series={market.launches.byAdvertiser.map((r) => ({ name: r.name, perWeek: r.perWeek }))} />
            ) : (
              <p className="text-sm text-foreground-muted">No launches in the last 8 weeks.</p>
            )}
            <p className="text-xs text-foreground-muted">{market.launches.note}</p>
            {market.launches.scaling.length > 0 && (
              <ul className="text-xs">
                {market.launches.scaling.map((s) => (
                  <li key={s.pageId}>
                    {s.name}: {s.last4} launches in the last 4 weeks vs {s.prev4} before ({s.basis === "page_day" ? "complete daily walks" : "start dates"})
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-2">
          <CardTitle>What competitors do — all ad families vs winners</CardTitle>
          <PrevalenceLegend />
        </CardHeader>
        <CardContent className="grid gap-6 md:grid-cols-2">
          {(
            [
              ["Offer terms", market.offerTerms],
              ["Hook devices (first 1-3 s)", market.hookDevices],
              ["Angles", market.angles],
              ["Emotional drivers", market.emotionalDrivers],
              ["Creative archetypes", market.archetypes],
              ["Where they send buyers", market.channels],
            ] as const
          ).map(([title, rows]) => (
            <div key={title} className="flex flex-col gap-2">
              <p className="text-sm font-medium">{title}</p>
              <PrevalenceList rows={[...rows]} empty="No analysed ads yet." />
            </div>
          ))}
          <div className="flex flex-col gap-1 text-sm md:col-span-2">
            <p className="font-medium">Format</p>
            <p className="text-foreground-muted">
              Video {market.format.video.k}/{market.format.video.n} · vertical (9:16 or 4:5, measured) {market.format.vertical.k}/{market.format.vertical.n}
              {market.format.medianVideoSec !== null && ` · median video ${market.format.medianVideoSec} s (n=${market.format.videoN})`}
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>What our customers ask and object to ({formatNumber(voice.chats)} chats)</CardTitle>
          <VoiceLabelButton pending={voice.coverage.pending} />
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <p className="text-xs text-foreground-muted">
            From TNLU&apos;s Messenger chats {voice.period.from ?? "?"} → {voice.period.to ?? "?"}: {voice.outcomes.map((o) => `${o.chats} ${OUTCOME_LABEL[o.tier]?.toLowerCase()}`).join(", ")}.
            Base order rate {voice.baseOrderRatePct ?? "—"}%. Red = chats raising it order clearly less often.
          </p>
          <div className="grid gap-6 md:grid-cols-2">
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">Objections and questions</p>
              <VoiceList rows={voice.objections} baseOrderRatePct={voice.baseOrderRatePct} empty="No labelled objections for this segment." />
            </div>
            <div className="flex flex-col gap-2">
              <p className="text-sm font-medium">Where they want the camera</p>
              <VoiceList rows={voice.useCases} baseOrderRatePct={voice.baseOrderRatePct} empty="No use cases named." max={6} />
            </div>
          </div>
          {voice.lines.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-sm font-medium">In their words (summarised, anonymised)</p>
              <ul className="flex flex-col gap-1">
                {voice.lines.map((l, i) => (
                  <li key={i} className="text-sm [overflow-wrap:anywhere]">
                    <Badge className="mr-1.5">{l.label}</Badge>“{l.text}”
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium">Which products convert (all chats)</p>
            <Table>
              <Thead>
                <Tr>
                  <Th>Product asked about</Th>
                  <Th className="text-right">Chats</Th>
                  <Th className="text-right">Orders</Th>
                  <Th className="text-right">Order rate</Th>
                </Tr>
              </Thead>
              <Tbody>
                {voice.conversionByProductType.filter((r) => r.productType !== "not_camera").slice(0, 8).map((r) => (
                  <Tr key={r.productType ?? "none"}>
                    <Td className={r.inSegment ? "font-medium" : undefined}>{r.label}</Td>
                    <Td numeric>{formatNumber(r.chats)}</Td>
                    <Td numeric>{formatNumber(r.orders)}</Td>
                    <Td numeric>{r.orderRatePct ?? "—"}%</Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </div>
          {voice.notes.length > 0 && <p className="text-xs text-foreground-muted">{voice.notes.join(" ")}</p>}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>White space — what competitors don&apos;t do</CardTitle>
          </CardHeader>
          <CardContent>
            {market.whitespace.length === 0 ? (
              <p className="text-sm text-foreground-muted">Needs at least 3 analysed competitor ad families in this segment.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {market.whitespace.map((w) => (
                  <li key={`${w.dimension}:${w.key}`} className="text-sm">
                    <span className="font-medium">{w.label}</span> <Badge>{w.dimension.replace("_", " ")}</Badge>
                    <p className="text-xs text-foreground-muted">{w.note}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Where competitors send buyers (landing domains)</CardTitle>
          </CardHeader>
          <CardContent>
            <ShareBars
              empty="No landing pages printed on these ads — they sell through messages."
              rows={market.landingDomains.map((d) => ({
                key: d.domain,
                label: d.domain,
                value: `${d.ads} ads · ${d.advertisers} advertiser${d.advertisers === 1 ? "" : "s"}`,
                pct: (d.ads / Math.max(1, market.totals.adsTracked)) * 100,
              }))}
            />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Evergreen creatives — kept running or relaunched</CardTitle>
        </CardHeader>
        <CardContent>
          {market.evergreen.length === 0 ? (
            <p className="text-sm text-foreground-muted">No live creative has run 30+ days or been relaunched yet in this segment.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {market.evergreen.map((e) => (
                <Link key={e.key} href={`/competitors/ads/${e.adIds[0]}`} className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border p-2 hover:border-accent">
                  <AdThumb id={e.adIds[0]!} hasThumb={withThumb.has(e.adIds[0]!)} />
                  <span className="truncate text-sm font-medium">{e.name}</span>
                  <span className="text-xs text-foreground-muted">
                    {e.spanDays} days · {e.launches} launch{e.launches === 1 ? "" : "es"} · {e.liveAds} live
                  </span>
                  {e.hookDevice && <span className="text-xs [overflow-wrap:anywhere]">{e.hookDevice}</span>}
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {market.caveats.length > 0 && (
        <ul className="list-disc pl-5 text-xs text-foreground-muted">
          {market.caveats.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
