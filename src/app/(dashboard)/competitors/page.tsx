import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { ScanNow, type RunSummary } from "@/components/competitors/scan-now";
import { AdvertiserStatus } from "@/components/competitors/advertiser-status";
import { KeywordManager } from "@/components/competitors/keyword-manager";
import { AdCardView } from "@/components/competitors/ad-card";
import { formatNumber } from "@/lib/analytics/format";
import { FOCUS_LABEL, PRODUCT_LABEL } from "@/lib/competitors/labels";
import { publicLibraryUrl } from "@/lib/competitors/adLibrary";
import { latestRuns, listAdCards, listCompetitors, listKeywords, overviewCounts, type CompetitorRow } from "@/lib/competitors/queries";

function sellsLine(row: CompetitorRow) {
  return row.sells.map((s) => PRODUCT_LABEL[s] ?? s).join(", ") || "—";
}

export default async function CompetitorsPage() {
  const [counts, competitors, ignored, runs, winners, keywords] = await Promise.all([
    overviewCounts(),
    listCompetitors(["competitor"]),
    listCompetitors(["ignored"]),
    latestRuns(1),
    listAdCards({ tier: "winner" }, 8),
    listKeywords(),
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
      }
    : null;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Competitors"
        description={
          <>
            Everyone selling security cameras with Facebook and Instagram ads in Georgia, found in Meta&apos;s Ad Library. Jev
            (TypeSafe) sorts camera ads from everything else, Gemini 2.5 watches every camera ad — scenes, voice, music, offer —
            and ads are ranked by how their advertisers treat them: kept running, duplicated, or switched off. Meta publishes no
            spend or likes for Georgian ads, so behaviour is the performance signal.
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

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Competitors" value={formatNumber(counts.competitors)} caption={`${formatNumber(counts.ignored)} advertisers ruled out`} />
        <StatTile label="Camera ads tracked" value={formatNumber(counts.cameraAds)} />
        <StatTile label="Analysed by Gemini + Jev" value={formatNumber(counts.analysed)} />
        <StatTile label="Winning ads" value={formatNumber(counts.winners)} />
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
                    href={`/competitors/ads?pageId=${c.pageId}`}
                    title={c.name}
                    trailing={<Badge variant={c.winners ? "success" : "neutral"}>{c.winners} winners</Badge>}
                  >
                    <div>{sellsLine(c)}</div>
                    <MobileListMeta>
                      <span>{FOCUS_LABEL[c.focus ?? ""] ?? "—"}</span>
                      <span>{formatNumber(c.liveCameraAds)} live camera ads</span>
                      {c.longestRunningDays !== null && <span>longest {formatNumber(c.longestRunningDays)} d</span>}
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
                      Page likes
                    </Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {competitors.map((c) => (
                    <Tr key={c.pageId}>
                      <Td>
                        <Link href={`/competitors/ads?pageId=${c.pageId}`} className="font-medium text-accent hover:underline">
                          {c.name}
                        </Link>
                        <p className="text-xs text-foreground-muted">
                          {FOCUS_LABEL[c.focus ?? ""] ?? "—"}
                          {c.statusSource === "manual" ? " · set by you" : ""}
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
                      </Td>
                      <Td>
                        <div className="flex flex-wrap justify-end gap-2">
                          <a href={publicLibraryUrl({ kind: "page", pageId: c.pageId })} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                            Ad Library
                          </a>
                          {c.profileUrl && (
                            <a href={c.profileUrl} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                              Page
                            </a>
                          )}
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
            Each scan searches the Ad Library with these. Gemini adds new ones from the wording of real competitor ads; the green number is how many
            competitors a term has surfaced.
          </p>
          <KeywordManager
            keywords={keywords.map((k) => ({
              id: k.id,
              term: k.term,
              source: k.source,
              enabled: k.enabled,
              lastResultCount: k.lastResultCount,
              competitorHits: k.competitorHits,
              lastRunAt: k.lastRunAt?.toISOString() ?? null,
            }))}
          />
        </CardContent>
      </Card>
    </div>
  );
}
