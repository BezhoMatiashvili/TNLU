import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { GenerateInsightButton } from "@/components/competitors/generate-insight-button";
import { SegmentChips } from "@/components/competitors/market-bars";
import { computeSegmentStatsPair, latestInsight, type InsightStats, type InsightView, type LegacyInsightStats } from "@/lib/competitors/insights";
import { GRADE_LABEL, GRADE_VARIANT, PRODUCT_LABEL, SEGMENT_FAMILIES, resolveSegment, type EvidenceGrade } from "@/lib/competitors/labels";
import { prisma } from "@/lib/db";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
const LEGACY_STRENGTH = { strong: "success", moderate: "accent", weak: "neutral" } as const;

function Grade({ grade }: { grade: EvidenceGrade }) {
  return <Badge variant={GRADE_VARIANT[grade]}>{GRADE_LABEL[grade]}</Badge>;
}

function StatsV2({ stats, title }: { stats: InsightStats; title: string }) {
  const others = stats.comparison === "winners_vs_losers" ? "Losers" : "Everyone else";
  const who = stats.source === "own" ? "families" : "advertisers";
  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-foreground-muted">
          {stats.winnersN} winner families{stats.source === "ad_library" ? ` from ${stats.winnerAdvertisers} advertisers` : ""} vs {stats.othersN}{" "}
          {others.toLowerCase()} · {stats.adsAnalysed} ads with Jev v2{stats.adsSkipped ? `, ${stats.adsSkipped} not yet` : ""} · tiers by{" "}
          {stats.tierBasis === "behaviour" ? "advertiser behaviour" : stats.tierBasis === "cost_index" ? "period-relative cost index" : "raw cost per conversation"}
        </p>
      </div>
      {stats.features.length === 0 ? (
        <p className="text-sm text-foreground-muted">No feature could be compared yet (too few judged families, or nothing varied).</p>
      ) : (
        <>
          <MobileList>
            {stats.features.map((f) => (
              <MobileListItem key={f.key} title={f.label} titleClassName="line-clamp-2" trailing={<Grade grade={f.grade} />}>
                <MobileListMeta>
                  <span>
                    winners {f.winnersK}/{f.winnersN}
                  </span>
                  <span>
                    {others.toLowerCase()} {f.othersK}/{f.othersN}
                  </span>
                  <span className={f.direction === "no_difference" ? undefined : f.diffPts > 0 ? "text-success-text" : "text-critical"}>
                    {f.diffPts > 0 ? "+" : ""}
                    {f.diffPts} pts
                  </span>
                  <span>p={f.p}</span>
                  <span>
                    {f.distinctSources} {who}
                  </span>
                </MobileListMeta>
              </MobileListItem>
            ))}
          </MobileList>
          <Table wrapperClassName="hidden md:block">
            <Thead>
              <Tr>
                <Th>Feature</Th>
                <Th className="text-right">Winners</Th>
                <Th className="text-right">{others}</Th>
                <Th className="text-right">Difference</Th>
                <Th className="text-right">p</Th>
                <Th className="text-right">Behind it</Th>
                <Th className="text-right">Evidence</Th>
              </Tr>
            </Thead>
            <Tbody>
              {stats.features.map((f) => (
                <Tr key={f.key}>
                  <Td>
                    {f.label}
                    <span className="block font-mono text-[11px] text-foreground-muted">{f.key}</span>
                  </Td>
                  <Td numeric>
                    {f.winnersK}/{f.winnersN} <span className="text-xs text-foreground-muted">(~{Math.round(f.winnersRate * 100)}%)</span>
                  </Td>
                  <Td numeric>
                    {f.othersK}/{f.othersN} <span className="text-xs text-foreground-muted">(~{Math.round(f.othersRate * 100)}%)</span>
                  </Td>
                  <Td numeric className={f.direction === "no_difference" ? "text-foreground-muted" : f.diffPts > 0 ? "text-success-text" : "text-critical"}>
                    {f.diffPts > 0 ? "+" : ""}
                    {f.diffPts} pts
                  </Td>
                  <Td numeric>{f.p}</Td>
                  <Td numeric>
                    {f.distinctSources} {who}
                  </Td>
                  <Td className="text-right">
                    <Grade grade={f.grade} />
                  </Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        </>
      )}
      {stats.medians.length > 0 && (
        <div className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {stats.medians.map((m) => (
            <div key={m.key} className="flex justify-between gap-2">
              <span className="min-w-0 text-foreground-muted">{m.label}</span>
              <span className="shrink-0 tabular-nums">
                {m.winners ?? "—"} vs {m.others ?? "—"} <span className="text-xs text-foreground-muted">(n {m.winnersN}/{m.othersN})</span>
              </span>
            </div>
          ))}
        </div>
      )}
      {stats.dropped.length > 0 && (
        <p className="text-xs text-foreground-muted">
          Not compared: {stats.dropped.map((d) => `${d.label} (${d.reason === "coverage" ? "measured on too few ads" : d.reason === "zero_variance" ? "never varies" : "not measured"})`).join(" · ")}
        </p>
      )}
      {stats.notes.length > 0 && <p className="text-xs text-foreground-muted">{stats.notes.join(" ")}</p>}
    </div>
  );
}

function LegacyStats({ stats, title }: { stats: LegacyInsightStats; title: string }) {
  const othersLabel = stats.comparison === "winners_vs_losers" ? "Losers" : "Other ads";
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">
        {title} · {stats.winnersN} winners vs {stats.othersN} {othersLabel.toLowerCase()} (first-version statistics, per ad)
      </p>
      <ul className="flex flex-col gap-1 text-sm">
        {stats.features.slice(0, 15).map((f) => (
          <li key={f.feature} className="flex justify-between gap-2">
            <span className="min-w-0">{f.label}</span>
            <span className="shrink-0 tabular-nums text-foreground-muted">
              {f.winners}/{f.winnersN} vs {f.others}/{f.othersN} ({f.diffPts > 0 ? "+" : ""}
              {f.diffPts} pts)
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

async function ReportCard({ insight }: { insight: InsightView }) {
  const r = insight.report;
  const exampleIds = [...new Set(r.differentiators.flatMap((d) => d.exampleAdIds))];
  const examples = exampleIds.length
    ? await prisma.competitorAd.findMany({ where: { adArchiveId: { in: exampleIds } }, select: { id: true, adArchiveId: true, page: { select: { name: true } } } })
    : [];
  const byId = new Map(examples.map((e) => [e.adArchiveId, e]));
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          Report · {insight.createdAt.toLocaleString()} · {insight.adCount} analysed ads · {insight.model}
          {insight.version === 1 ? " · first version (per ad, no evidence grades)" : ""}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-base font-medium">{r.headline}</p>
        <ol className="flex flex-col gap-3">
          {insight.version === 2
            ? insight.report.differentiators.map((d, i) => (
                <li key={i} className="rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Grade grade={d.strength} />
                    <span className="font-medium">{d.finding}</span>
                  </div>
                  <p className="mt-1 text-xs text-foreground-muted [overflow-wrap:anywhere]">
                    <span className="font-mono">{d.statKey}</span> · {d.evidence}
                  </p>
                  {d.exampleAdIds.length > 0 && (
                    <p className="mt-1 flex flex-wrap gap-2 text-xs">
                      {d.exampleAdIds.map((id) => {
                        const ex = byId.get(id);
                        return ex ? (
                          <Link key={id} href={`/competitors/ads/${ex.id}`} className="text-accent hover:underline">
                            {ex.page.name} ad
                          </Link>
                        ) : null;
                      })}
                    </p>
                  )}
                </li>
              ))
            : insight.report.differentiators.map((d, i) => (
                <li key={i} className="rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={LEGACY_STRENGTH[d.strength]}>{d.strength}</Badge>
                    <span className="font-medium">{d.finding}</span>
                  </div>
                  <p className="mt-1 text-sm text-foreground-muted">{d.evidence}</p>
                </li>
              ))}
        </ol>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-1 text-sm font-medium text-success-text">Do this</p>
            <ul className="list-disc pl-5 text-sm">{r.copyThis.map((t, i) => <li key={i}>{t}</li>)}</ul>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-critical">Avoid this</p>
            <ul className="list-disc pl-5 text-sm">{r.avoidThis.map((t, i) => <li key={i}>{t}</li>)}</ul>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-accent">Openings competitors leave</p>
            <ul className="list-disc pl-5 text-sm">{r.opportunities.map((t, i) => <li key={i}>{t}</li>)}</ul>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium">Prices</p>
            <p className="text-sm">{r.pricing}</p>
            {insight.version === 2 && insight.report.priceFacts.length > 0 && (
              <p className="mt-1 text-xs text-foreground-muted">
                {insight.report.priceFacts.map((p) => `${p.label}: n=${p.n}${p.n ? `, ${p.minGel}–${p.maxGel} ₾, median ${p.medianGel} ₾` : ""}`).join(" · ")}
              </p>
            )}
          </div>
        </div>
        <div>
          <p className="mb-1 text-sm font-medium">Competitors</p>
          <ul className="flex flex-col gap-1 text-sm">
            {r.competitors.map((c, i) => (
              <li key={i}>
                <span className="font-medium">{c.name}</span> — {c.positioning} <span className="text-foreground-muted">Stand-out: {c.standoutTactic}</span>
              </li>
            ))}
          </ul>
        </div>
        {r.caveats.length > 0 && <p className="text-xs text-foreground-muted">Caveats: {r.caveats.join(" · ")}</p>}
      </CardContent>
    </Card>
  );
}

export default async function CompetitorInsightsPage(props: PageProps<"/competitors/insights">) {
  const sp = await props.searchParams;
  const segment = resolveSegment(one(sp.segment) ?? "all");
  const [pair, insight] = await Promise.all([computeSegmentStatsPair(segment.key), latestInsight(segment.key)]);
  const typeChips = ["solar_4g", "sim_4g", "solar_wifi", "wifi_outdoor", "wifi_indoor", "dash_cam"].map((t) => ({ key: t, label: PRODUCT_LABEL[t]! }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title="What makes an ad win"
        description={
          <>
            Each analysed ad is reduced to the same 22 yes/no features (Jev&apos;s judgements and measured format only) and grouped into creative families.
            Code counts winners vs the rest, with a Fisher test, the number of different advertisers behind each finding, and an evidence grade that caps
            what the written report may claim.
          </>
        }
        actions={<GenerateInsightButton hasReport={Boolean(insight)} segment={segment.key} />}
      />
      <SegmentChips
        current={segment.key}
        hrefFor={(key) => `/competitors/insights?segment=${key}`}
        ours={typeChips}
        families={Object.entries(SEGMENT_FAMILIES).map(([key, f]) => ({ key, label: f.label }))}
      />

      <Card>
        <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-4 text-sm">
          <span className="text-foreground-muted">Turn this into an ad:</span>
          <Link href="/competitors/advisor" className="text-accent hover:underline">
            Ask the advisor
          </Link>
          <Link href="/competitors/check" className="text-accent hover:underline">
            Check a draft
          </Link>
          <Link href={`/competitors/market?product=${segment.key}`} className="text-accent hover:underline">
            Market for this segment
          </Link>
          <Link href="/competitors/ideas" className="text-accent hover:underline">
            Past ideas
          </Link>
        </CardContent>
      </Card>

      {insight ? (
        <ReportCard insight={insight} />
      ) : (
        <Card>
          <CardContent className="pt-4 text-sm text-foreground-muted">No report for {segment.label} yet — generate one; it takes about a minute.</CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>The numbers — {segment.label} (live)</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <StatsV2 stats={pair.competitors} title="Competitor ads — winners judged by how long advertisers keep, relaunch and copy them" />
          <StatsV2 stats={pair.own} title="Our own ads — winners judged by real cost per Messenger conversation" />
          <p className="text-xs text-foreground-muted">
            Grades: anecdotal = a group under 4 families or one advertiser behind it; weak = a difference without enough data; moderate = 8+ per group,
            25+ pts, p &lt; 0.10; strong = 12+ per group, 30+ pts, p &lt; 0.05 and competitors and our own ads agree. (~%) = smoothed rate (k+1)/(n+2).
          </p>
        </CardContent>
      </Card>

      {insight?.version === 1 && (
        <Card>
          <CardHeader>
            <CardTitle>Numbers behind that first-version report</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <LegacyStats stats={insight.stats.competitors} title="Competitor ads" />
            {insight.stats.own && <LegacyStats stats={insight.stats.own} title="Our own ads" />}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
