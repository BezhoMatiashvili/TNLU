import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { GenerateInsightButton } from "@/components/competitors/generate-insight-button";
import { IdeaGenerator } from "@/components/competitors/idea-generator";
import { latestInsight, MIN_GROUP, type InsightStats } from "@/lib/competitors/insights";
import { productChoices } from "@/lib/competitors/ideas";
import { prisma } from "@/lib/db";

const STRENGTH_VARIANT = { strong: "success", moderate: "accent", weak: "neutral" } as const;

function StatsTable({ stats, title }: { stats: InsightStats; title: string }) {
  const othersLabel = stats.comparison === "winners_vs_losers" ? "Losers" : "Other ads";
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium">
        {title} · {stats.winnersN} winners vs {stats.othersN} {othersLabel.toLowerCase()}
      </p>
      <Table>
        <Thead>
          <Tr>
            <Th>Feature</Th>
            <Th className="text-right">Winners</Th>
            <Th className="text-right">{othersLabel}</Th>
            <Th className="text-right">Difference</Th>
          </Tr>
        </Thead>
        <Tbody>
          {stats.features.slice(0, 25).map((f) => {
            const small = f.winnersN < MIN_GROUP || f.othersN < MIN_GROUP;
            return (
              <Tr key={f.feature}>
                <Td>{f.label}</Td>
                <Td numeric>
                  {Math.round((f.winners / f.winnersN) * 100)}% <span className="text-xs text-foreground-muted">({f.winners}/{f.winnersN})</span>
                </Td>
                <Td numeric>
                  {Math.round((f.others / f.othersN) * 100)}% <span className="text-xs text-foreground-muted">({f.others}/{f.othersN})</span>
                </Td>
                <Td numeric className={small ? "text-foreground-muted" : f.diffPts > 0 ? "text-success" : "text-critical"}>
                  {f.diffPts > 0 ? "+" : ""}
                  {f.diffPts} pts{small ? " *" : ""}
                </Td>
              </Tr>
            );
          })}
        </Tbody>
      </Table>
      <div className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        {stats.medians.map((m) => (
          <div key={m.label} className="flex justify-between gap-2">
            <span className="text-foreground-muted">{m.label} (median)</span>
            <span className="tabular-nums">
              {m.winners ?? "—"} vs {m.others ?? "—"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default async function CompetitorInsightsPage() {
  const [insight, products] = await Promise.all([latestInsight(), productChoices()]);
  const exampleIds = insight ? [...new Set(insight.report.differentiators.flatMap((d) => d.exampleAdIds))] : [];
  const examples = exampleIds.length
    ? await prisma.competitorAd.findMany({ where: { adArchiveId: { in: exampleIds } }, select: { id: true, adArchiveId: true, page: { select: { name: true } } } })
    : [];
  const exampleById = new Map(examples.map((e) => [e.adArchiveId, e]));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title="What makes an ad win"
        description={
          <>
            Every analysed camera ad is broken into features — hook, angle, offer, voice, music, editing pace, footage — and code counts how
            often each appears in winning ads versus the rest. Gemini 2.5 Pro then explains the numbers. Winners are judged by behaviour
            (kept running, duplicated), so treat small groups as hints, not proof.
          </>
        }
        actions={<GenerateInsightButton hasReport={Boolean(insight)} />}
      />

      <Card>
        <CardHeader>
          <CardTitle>Write new ads from what wins</CardTitle>
        </CardHeader>
        <CardContent>
          <IdeaGenerator products={products.map((p) => ({ sku: p.sku, label: `${p.nameKa ?? p.name} — ${p.salePriceGel} ₾` }))} />
          <p className="mt-2 text-xs text-foreground-muted">
            Uses this report plus the top winning competitor ads. Every variant is then scored by Jev on the same scales as competitor ads.{" "}
            <Link href="/competitors/ideas" className="text-accent hover:underline">
              Past ideas
            </Link>
          </p>
        </CardContent>
      </Card>

      {!insight ? (
        <Card>
          <CardContent className="pt-4 text-sm text-foreground-muted">No report yet. It needs a few analysed winners and non-winners — run a scan, then generate.</CardContent>
        </Card>
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle>
                Report · {insight.createdAt.toLocaleString()} · {insight.adCount} analysed ads
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <p className="text-base font-medium">{insight.report.headline}</p>
              <ol className="flex flex-col gap-3">
                {insight.report.differentiators.map((d, i) => (
                  <li key={i} className="rounded-md border border-border p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={STRENGTH_VARIANT[d.strength]}>{d.strength}</Badge>
                      <span className="font-medium">{d.finding}</span>
                    </div>
                    <p className="mt-1 text-sm text-foreground-muted">{d.evidence}</p>
                    {d.exampleAdIds.length > 0 && (
                      <p className="mt-1 flex flex-wrap gap-2 text-xs">
                        {d.exampleAdIds.map((id) => {
                          const ex = exampleById.get(id);
                          return ex ? (
                            <Link key={id} href={`/competitors/ads/${ex.id}`} className="text-accent hover:underline">
                              {ex.page.name} ad
                            </Link>
                          ) : null;
                        })}
                      </p>
                    )}
                  </li>
                ))}
              </ol>
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <p className="mb-1 text-sm font-medium text-success">Do this</p>
                  <ul className="list-disc pl-5 text-sm">{insight.report.copyThis.map((t, i) => <li key={i}>{t}</li>)}</ul>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium text-critical">Avoid this</p>
                  <ul className="list-disc pl-5 text-sm">{insight.report.avoidThis.map((t, i) => <li key={i}>{t}</li>)}</ul>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium text-accent">Openings competitors leave</p>
                  <ul className="list-disc pl-5 text-sm">{insight.report.opportunities.map((t, i) => <li key={i}>{t}</li>)}</ul>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium">Prices</p>
                  <p className="text-sm">{insight.report.pricing}</p>
                </div>
              </div>
              <div>
                <p className="mb-1 text-sm font-medium">Competitors</p>
                <ul className="flex flex-col gap-1 text-sm">
                  {insight.report.competitors.map((c, i) => (
                    <li key={i}>
                      <span className="font-medium">{c.name}</span> — {c.positioning} <span className="text-foreground-muted">Stand-out: {c.standoutTactic}</span>
                    </li>
                  ))}
                </ul>
              </div>
              {insight.report.caveats.length > 0 && (
                <p className="text-xs text-foreground-muted">Caveats: {insight.report.caveats.join(" · ")}</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>The numbers behind it</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
              <StatsTable stats={insight.stats.competitors} title="Competitor ads (judged by how long they run and get duplicated)" />
              {insight.stats.own && <StatsTable stats={insight.stats.own} title="Our own ads (judged by real cost per Messenger conversation)" />}
              <p className="text-xs text-foreground-muted">* fewer than {MIN_GROUP} ads in a group — too few to trust.</p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
