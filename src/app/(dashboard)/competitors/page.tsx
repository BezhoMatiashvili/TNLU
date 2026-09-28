import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { Icon, type IconName } from "@/components/ui/icon";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { ScanNow, type RunSummary } from "@/components/competitors/scan-now";
import { AdvertiserStatus } from "@/components/competitors/advertiser-status";
import { KeywordManager } from "@/components/competitors/keyword-manager";
import { AdCardView } from "@/components/competitors/ad-card";
import { CoverageCard, coveragePct } from "@/components/competitors/coverage-card";
import { DataSources } from "@/components/competitors/data-sources";
import { CreditNotice } from "@/components/competitors/credit-notice";
import { formatNumber } from "@/lib/analytics/format";
import { FOCUS_LABEL, PRODUCT_LABEL } from "@/lib/competitors/labels";
import { publicLibraryUrl } from "@/lib/competitors/adLibrary";
import { getCoverageSummary } from "@/lib/competitors/coverage";
import { listCapabilities } from "@/lib/meta/sources";
import { latestRuns, listAdCards, listCompetitors, overviewCounts, type CompetitorRow } from "@/lib/competitors/queries";

function sellsLine(row: CompetitorRow) {
  return row.sells.map((s) => PRODUCT_LABEL[s] ?? s).join(", ") || "—";
}

const ENTRY: { href: string; icon: IconName; title: string; body: string }[] = [
  { href: "/competitors/advisor", icon: "sparkles", title: "Ask the advisor", body: "“What ad should I make for our solar camera?” — a concrete guide from the winners, our results and our customers." },
  { href: "/competitors/check", icon: "checkCircle", title: "Check a draft", body: "Paste your text or upload the video before spending: scored against what wins, with fixes in Georgian." },
  { href: "/competitors/market", icon: "radar", title: "Market for my product", body: "Prices, offers, hooks, who is launching, and what our customers object to — per product." },
];

export default async function CompetitorsPage() {
  const [counts, competitors, ignored, runs, winners, coverage, sources] = await Promise.all([
    overviewCounts(),
    listCompetitors(["competitor"]),
    listCompetitors(["ignored"]),
    latestRuns(1),
    listAdCards({ tier: "winner" }, 8),
    getCoverageSummary(),
    listCapabilities(),
  ]);
  const run = runs[0];
  const initialRun: RunSummary | null = run
    ? {
        id: run.id,
        status: run.status,
        startedAt: run.startedAt.toISOString(),
        finishedAt: run.finishedAt?.toISOString() ?? null,
        error: run.error,
        log: run.log,
        requests: run.requests,
        stats: run.stats,
      }
    : null;
  const complete = coveragePct(coverage);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Competitors"
        description={
          <>
            Every advertiser selling security cameras on Facebook and Instagram in Georgia, read from Meta&apos;s Ad Library. Each camera ad is watched and
            judged the same way as ours, and ranked by how its advertiser treats it — kept running, relaunched, or switched off — because Meta publishes no
            spend for Georgian ads.
          </>
        }
        actions={
          <>
            <Link href="/competitors/insights" className={BTN_SECONDARY}>
              What wins
            </Link>
            <Link href="/competitors/ads" className={BTN_SECONDARY}>
              All ads
            </Link>
            <Link href="/competitors/ads?source=own" className={BTN_SECONDARY}>
              Our ads
            </Link>
          </>
        }
      />

      <CreditNotice />

      <section aria-labelledby="before-ad" className="flex flex-col gap-2">
        <h2 id="before-ad" className="text-base font-semibold">
          Before you make an ad
        </h2>
        <div className="grid gap-3 md:grid-cols-3">
          {ENTRY.map((e) => (
            <Link key={e.href} href={e.href} className="group flex gap-3 rounded-xl border border-border bg-surface p-4 shadow-sm transition-colors hover:border-accent">
              <Icon name={e.icon} className="mt-0.5 size-5 shrink-0 text-accent" />
              <span className="flex min-w-0 flex-col gap-1">
                <span className="font-medium group-hover:text-accent">{e.title}</span>
                <span className="text-sm text-foreground-muted">{e.body}</span>
              </span>
            </Link>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatTile label="Competitors" value={formatNumber(counts.competitors)} caption={`${formatNumber(counts.ignored)} advertisers ruled out`} />
        <StatTile label="Camera ads tracked" value={formatNumber(counts.cameraAds)} caption={`${formatNumber(counts.liveCameraAds)} live now`} />
        <StatTile
          label="Coverage complete"
          value={complete === null ? "—" : `${complete}%`}
          caption={`${formatNumber(coverage.totals.completeCompetitors)} of ${formatNumber(coverage.totals.competitors)} competitors fully read`}
        />
        <StatTile label="Analysed (v2)" value={formatNumber(counts.analysedV2)} caption={`${formatNumber(counts.analysed)} analysed in total`} />
        <StatTile label="Winning ads" value={formatNumber(counts.winners)} className="col-span-2 lg:col-span-1" />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Coverage — did we read every live ad?</CardTitle>
          </CardHeader>
          <CardContent>
            <CoverageCard coverage={coverage} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Data sources</CardTitle>
          </CardHeader>
          <CardContent>
            <DataSources sources={sources} />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Scan</CardTitle>
        </CardHeader>
        <CardContent>
          <ScanNow initialRun={initialRun} />
        </CardContent>
      </Card>

      {winners.length > 0 && (
        <Card>
          <CardHeader className="flex items-center justify-between gap-2">
            <CardTitle>Winning ads right now</CardTitle>
            <Link href="/competitors/ads?tier=winner" className="text-sm text-accent hover:underline">
              See all
            </Link>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {winners.map((ad) => (
                <AdCardView key={ad.id} ad={ad} />
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Competitors</CardTitle>
        </CardHeader>
        <CardContent>
          {competitors.length === 0 ? (
            <p className="text-sm text-foreground-muted">No competitors yet — run a scan.</p>
          ) : (
            <>
              <MobileList>
                {competitors.map((c) => (
                  <MobileListItem
                    key={c.pageId}
                    href={`/competitors/advertisers/${c.pageId}`}
                    title={c.name}
                    titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                    trailing={<Badge variant={c.winners ? "success" : "neutral"}>{c.winners} winners</Badge>}
                  >
                    <div>{sellsLine(c)}</div>
                    <MobileListMeta>
                      <span>{formatNumber(c.liveCameraAds)} live camera ads</span>
                      {c.longestRunningDays !== null && <span>longest {formatNumber(c.longestRunningDays)} d</span>}
                      {c.igUsername && <span>@{c.igUsername}</span>}
                      {c.coverageComplete === false && <span className="text-warning">partly read</span>}
                    </MobileListMeta>
                  </MobileListItem>
                ))}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>Advertiser</Th>
                    <Th>Sells</Th>
                    <Th className="text-right">Live camera ads</Th>
                    <Th className="text-right">Winners</Th>
                    <Th className="text-right" hideBelow="lg">
                      Longest running
                    </Th>
                    <Th className="text-right" hideBelow="lg">
                      Likes / Instagram
                    </Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {competitors.map((c) => (
                    <Tr key={c.pageId}>
                      <Td>
                        <Link href={`/competitors/advertisers/${c.pageId}`} className="font-medium text-accent hover:underline [overflow-wrap:anywhere]">
                          {c.name}
                        </Link>
                        <p className="text-xs text-foreground-muted">
                          {FOCUS_LABEL[c.focus ?? ""] ?? "—"}
                          {c.statusSource === "manual" ? " · set by you" : ""}
                          {c.coverageComplete === true ? " · every live ad read" : c.coverageComplete === false ? " · partly read" : ""}
                        </p>
                      </Td>
                      <Td className="text-foreground-muted">{sellsLine(c)}</Td>
                      <Td numeric>{formatNumber(c.liveCameraAds)}</Td>
                      <Td numeric>{formatNumber(c.winners)}</Td>
                      <Td numeric hideBelow="lg">
                        {c.longestRunningDays === null ? "—" : `${formatNumber(c.longestRunningDays)} d`}
                      </Td>
                      <Td numeric hideBelow="lg">
                        {c.likeCount === null ? "—" : formatNumber(c.likeCount)}
                        {c.igFollowers !== null && <span className="block text-xs text-foreground-muted">IG {formatNumber(c.igFollowers)}</span>}
                      </Td>
                      <Td>
                        <div className="flex flex-wrap justify-end gap-2">
                          <a href={publicLibraryUrl({ kind: "page", pageId: c.pageId })} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                            Ad Library
                          </a>
                          <AdvertiserStatus pageId={c.pageId} status={c.status} />
                        </div>
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </>
          )}
          {ignored.length > 0 && (
            <details className="mt-4">
              <summary className="cursor-pointer text-sm text-foreground-muted">
                {ignored.length} advertisers Jev ruled out (phone shops, drones, fridge “chambers”…) — check them
              </summary>
              <ul className="mt-2 flex flex-col divide-y divide-border">
                {ignored.map((c) => (
                  <li key={c.pageId} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                    <span className="min-w-0 truncate">
                      {c.name} <span className="text-xs text-foreground-muted">· {FOCUS_LABEL[c.focus ?? ""] ?? "—"}</span>
                    </span>
                    <AdvertiserStatus pageId={c.pageId} status={c.status} />
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Search terms</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="text-sm text-foreground-muted">
            Each scan searches the Ad Library with these; new ones are proposed from the wording of real competitor ads. The green number is how many
            competitors a term has surfaced.
          </p>
          <KeywordManager
            keywords={coverage.keywords.map((k) => ({
              id: k.id,
              term: k.term,
              source: k.source,
              enabled: k.enabled,
              competitorHits: k.competitorHits,
              lastRunAt: k.lastRunAt?.toISOString() ?? null,
              total: k.total,
              read: k.read,
              complete: k.complete,
              advertisers: k.advertisers,
            }))}
          />
        </CardContent>
      </Card>
    </div>
  );
}
