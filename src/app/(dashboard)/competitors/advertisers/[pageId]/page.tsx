import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { AdCardView } from "@/components/competitors/ad-card";
import { AdvertiserStatus } from "@/components/competitors/advertiser-status";
import { ProfileRefreshButton } from "@/components/competitors/profile-refresh-button";
import { ActiveAdsChart, LaunchesChart } from "@/components/competitors/market-charts";
import { PrevalenceLegend, PrevalenceList } from "@/components/competitors/market-bars";
import { formatNumber } from "@/lib/analytics/format";
import { publicLibraryUrl } from "@/lib/competitors/adLibrary";
import { getCompetitorProfile } from "@/lib/competitors/profiles";
import { listAdCards } from "@/lib/competitors/queries";
import { PRODUCT_LABEL, labelOf } from "@/lib/competitors/labels";

const TIER_RANK: Record<string, number> = { winner: 0, average: 1, new: 2, loser: 3 };

export default async function AdvertiserPage(props: PageProps<"/competitors/advertisers/[pageId]">) {
  const { pageId } = await props.params;
  if (!/^\d{3,25}$/.test(pageId)) notFound();
  const [view, ads] = await Promise.all([getCompetitorProfile(pageId), listAdCards({ pageId }, 60)]);
  if (!view) notFound();
  const { facts, profile } = view;
  const sorted = [...ads].sort((a, b) => (TIER_RANK[a.tier ?? "new"] ?? 2) - (TIER_RANK[b.tier ?? "new"] ?? 2) || b.lifetimeDays - a.lifetimeDays);
  const byArchive = new Map(ads.map((a) => [a.adArchiveId, a]));
  const coverage = facts.coverage;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title={view.name}
        badges={
          <>
            {coverage?.complete === true && <Badge variant="success">every live ad read</Badge>}
            {coverage?.complete === false && <Badge variant="warning">partly read ({coverage.read ?? "?"}/{coverage.total ?? "?"})</Badge>}
            {view.status !== "competitor" && <Badge>{view.status}</Badge>}
          </>
        }
        description={
          <>
            {facts.likes !== null && `${formatNumber(facts.likes)} page likes`}
            {facts.instagram && ` · Instagram @${facts.instagram.username}${facts.instagram.followers !== null ? ` (${formatNumber(facts.instagram.followers)} followers)` : ""}`}
            {facts.landingDomains.length > 0 && ` · sends buyers to ${facts.landingDomains.join(", ")}`}
            {facts.ads.firstSeen && ` · tracked since ${facts.ads.firstSeen}`}
          </>
        }
        actions={
          <>
            <a href={publicLibraryUrl({ kind: "page", pageId })} target="_blank" rel="noreferrer" className="text-sm text-accent hover:underline">
              Ad Library
            </a>
            {view.status !== "self" && <AdvertiserStatus pageId={pageId} status={view.status} />}
          </>
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile label="Live camera ads" value={formatNumber(facts.ads.live)} caption={`${formatNumber(facts.ads.tracked)} tracked`} />
        <StatTile label="Share of voice" value={facts.shareOfVoicePct === null ? "—" : `${facts.shareOfVoicePct}%`} caption="of all live competitor camera ads" />
        <StatTile label="Winners" value={formatNumber(facts.ads.winners)} caption={`${formatNumber(facts.ads.losers)} switched off early`} />
        <StatTile label="Longest running" value={facts.ads.longestRunningDays === null ? "—" : `${formatNumber(facts.ads.longestRunningDays)} d`} />
      </div>

      <Card>
        <CardHeader className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle>
            Profile{view.generatedAt ? ` · written ${new Date(view.generatedAt).toLocaleDateString()}` : ""}
            {view.stale && view.generatedAt ? " · due for a refresh" : ""}
          </CardTitle>
          <ProfileRefreshButton pageId={pageId} running={view.refresh?.status === "running"} hasProfile={Boolean(profile)} />
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {view.refresh?.status === "error" && <p className="text-sm text-critical">Last refresh failed: {view.refresh.error}</p>}
          {!profile ? (
            <p className="text-sm text-foreground-muted">No profile yet. It is written from this advertiser&apos;s analysed ads after each scan, or now with the button.</p>
          ) : (
            <>
              <p className="text-base [overflow-wrap:anywhere]">{profile.positioning}</p>
              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <p className="mb-1 text-sm font-medium">Offers</p>
                  <p className="text-sm text-foreground-muted">{profile.offerStyle}</p>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium">Creatives</p>
                  <p className="text-sm text-foreground-muted">{profile.creativeStyle}</p>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium text-success-text">Strengths</p>
                  <ul className="list-disc pl-5 text-sm">{profile.strengths.map((t, i) => <li key={i}>{t}</li>)}</ul>
                </div>
                <div>
                  <p className="mb-1 text-sm font-medium text-critical">Weaknesses</p>
                  <ul className="list-disc pl-5 text-sm">{profile.weaknesses.map((t, i) => <li key={i}>{t}</li>)}</ul>
                </div>
              </div>
              <div>
                <p className="mb-1 text-sm font-medium text-accent">How TNLU wins against them</p>
                <ul className="list-disc pl-5 text-sm">{profile.howTnluWins.map((t, i) => <li key={i}>{t}</li>)}</ul>
              </div>
              {profile.signatureHooks.length > 0 && (
                <div>
                  <p className="mb-1 text-sm font-medium">Signature hooks</p>
                  <ul className="flex flex-col gap-1.5 text-sm">
                    {profile.signatureHooks.map((h, i) => (
                      <li key={i}>
                        <span className="font-medium">{h.hook}</span> — <span className="text-foreground-muted">{h.why}</span>{" "}
                        <span className="inline-flex flex-wrap gap-x-2">
                          {h.exampleAdIds
                            .map((id) => byArchive.get(id))
                            .filter((ad) => ad !== undefined)
                            .map((ad, n) => (
                              <Link key={ad.id} href={`/competitors/ads/${ad.id}`} className="text-xs text-accent hover:underline">
                                example {n + 1}
                              </Link>
                            ))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-xs text-foreground-muted">
                Rhythm: {profile.cadence.pattern.replace(/_/g, " ")} — {profile.cadence.note}
                {profile.products.length > 0 && ` · Sells: ${profile.products.map((p) => `${labelOf(PRODUCT_LABEL, p.productType)} (${p.what})`).join("; ")}`}
              </p>
            </>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Launches per week</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <LaunchesChart
              weeks={facts.launches.weeks}
              series={[
                { name: "Camera ads (by start date)", perWeek: facts.launches.cameraPerWeek },
                ...(facts.launches.allAdsPerWeek ? [{ name: "All new ads (daily walks)", perWeek: facts.launches.allAdsPerWeek }] : []),
              ]}
            />
            <p className="text-xs text-foreground-muted">
              Observed since {facts.launches.observedSince ?? "—"}: start dates before that only show ads still running when first seen.
            </p>
            {facts.launches.activeAdsByDay.length >= 2 && (
              <>
                <p className="text-sm font-medium">Live ads per day (complete daily walks)</p>
                <ActiveAdsChart days={facts.launches.activeAdsByDay} />
              </>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Products and prices</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {facts.productTypes.length === 0 && <p className="text-foreground-muted">No camera ads classified yet.</p>}
            {facts.productTypes.map((t) => {
              const prices = facts.prices.find((p) => p.productType === t.productType);
              return (
                <div key={t.productType} className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    {t.label} <span className="text-xs text-foreground-muted">· {t.ads} ads, {t.live} live</span>
                  </span>
                  <span className="tabular-nums text-foreground-muted">{prices ? `${prices.points.join(", ")} ₾` : "no price stated"}</span>
                </div>
              );
            })}
            <p className="text-xs text-foreground-muted">
              Format: {facts.format.videoPct ?? "—"}% video · {facts.format.verticalPct ?? "—"}% vertical
              {facts.format.medianVideoSec !== null && ` · median video ${facts.format.medianVideoSec} s`} (over {facts.format.families} analysed ad families)
            </p>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="flex flex-col gap-2">
          <CardTitle>How they advertise</CardTitle>
          <PrevalenceLegend />
        </CardHeader>
        <CardContent className="grid gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Offer terms</p>
            <PrevalenceList rows={facts.offerTerms} empty="No analysed ads yet." />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Hook devices</p>
            <PrevalenceList rows={facts.hookDevices} empty="No analysed ads yet." />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Angles</p>
            <PrevalenceList rows={facts.angles} empty="No analysed ads yet." />
          </div>
          <div className="flex flex-col gap-2">
            <p className="text-sm font-medium">Where they send buyers</p>
            <PrevalenceList rows={facts.channels} empty="No analysed ads yet." />
          </div>
        </CardContent>
      </Card>

      {facts.evergreen.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Evergreen creatives</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col gap-1 text-sm">
              {facts.evergreen.map((e) => (
                <li key={e.adIds[0]}>
                  <Link href={`/competitors/ads/${e.adIds[0]}`} className="text-accent hover:underline">
                    {e.spanDays} days, {e.launches} launch{e.launches === 1 ? "" : "es"}, {e.live} live
                  </Link>{" "}
                  <span className="text-xs text-foreground-muted">({e.adArchiveIds.length} ad{e.adArchiveIds.length === 1 ? "" : "s"})</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Their camera ads (winners first)</CardTitle>
        </CardHeader>
        <CardContent>
          {sorted.length === 0 ? (
            <p className="text-sm text-foreground-muted">No camera ads tracked.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {sorted.map((ad) => (
                <AdCardView key={ad.id} ad={ad} />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
