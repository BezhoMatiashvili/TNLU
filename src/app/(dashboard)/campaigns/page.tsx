import Link from "next/link";
import type { ReactNode } from "react";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, SortableTh, CellMeta } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { DateRangePicker } from "@/components/date-range-picker";
import { parseRangeOrAllParam } from "@/lib/analytics/dateRange";
import { cn } from "@/lib/utils";
import { formatCurrency, formatNumber, formatPercent } from "@/lib/analytics/format";
import { getCampaignRollup, isCampaignInScope } from "@/lib/analytics/metrics";

const RANGE_OPTIONS = [7, 14, 30, 90];
const DEFAULT_RANGE_DAYS = 30;
const SORT_KEYS = ["name", "spend", "leads", "ctr", "costPerLead"] as const;
type SortKey = (typeof SORT_KEYS)[number];

function buildHref(params: URLSearchParams, overrides: Record<string, string>): string {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(overrides)) next.set(key, value);
  return `/campaigns?${next.toString()}`;
}

/** "$120 · 4 leads · $30/lead" — a campaign row's numbers on one phone line. */
function metricsLine(
  metrics: { spend: number; leads: number; costPerLead: number | null },
  currency: string,
): string {
  return [
    formatCurrency(metrics.spend, currency),
    `${formatNumber(metrics.leads)} ${metrics.leads === 1 ? "lead" : "leads"}`,
    metrics.costPerLead != null ? `${formatCurrency(metrics.costPerLead, currency)}/lead` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function FilterPill({ href, active, children }: { href: string; active: boolean; children: ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "true" : undefined}
      className={cn(
        // nowrap: squeezed onto a phone row, "All campaigns" used to fold into a two-line pill. The
        // hover tint never shows on touch, so on phones the unselected pills are outlined instead.
        "inline-flex min-h-9 items-center whitespace-nowrap rounded-full px-3 py-1 font-medium sm:min-h-0 sm:px-2",
        active
          ? "bg-accent text-accent-foreground"
          : "text-foreground-muted ring-1 ring-border ring-inset hover:bg-border/40 active:bg-border/40 sm:ring-0",
      )}
    >
      {children}
    </Link>
  );
}

export default async function CampaignsPage(props: PageProps<"/campaigns">) {
  const rawSearchParams = await props.searchParams;
  const rangeDays = parseRangeOrAllParam(rawSearchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const sortParam = Array.isArray(rawSearchParams.sort) ? rawSearchParams.sort[0] : rawSearchParams.sort;
  const sort: SortKey = SORT_KEYS.includes(sortParam as SortKey) ? (sortParam as SortKey) : "spend";
  const dir = rawSearchParams.dir === "asc" ? "asc" : "desc";
  const scopeFilter = rawSearchParams.scope === "all" ? "all" : "in";
  const statusFilter = rawSearchParams.status === "active" ? "active" : "all";

  const [campaigns, rollup, lifetimeRollup] = await Promise.all([
    prisma.campaign.findMany({ include: { adAccount: true } }),
    getCampaignRollup(rangeDays),
    rangeDays === "all" ? Promise.resolve(null) : getCampaignRollup("all"),
  ]);

  const rows = campaigns
    .map((c) => {
      const inScope = isCampaignInScope(c);
      const metrics = rollup.get(c.campaignId) ?? {
        spend: 0,
        impressions: 0,
        clicks: 0,
        leads: 0,
        ctr: null,
        costPerLead: null,
      };
      // A paused/inactive campaign can show $0 for the selected window while still
      // holding real historical spend — surface that instead of letting it read as
      // a dead/broken campaign.
      const lifetimeSpend = lifetimeRollup?.get(c.campaignId)?.spend ?? 0;
      const showLifetimeHint = metrics.spend === 0 && lifetimeSpend > 0;
      return { campaign: c, inScope, metrics, lifetimeSpend, showLifetimeHint };
    })
    .filter((row) => scopeFilter === "all" || row.inScope)
    .filter((row) => statusFilter === "all" || row.campaign.status === "ACTIVE");

  rows.sort((a, b) => {
    let cmp = 0;
    if (sort === "name") cmp = a.campaign.name.localeCompare(b.campaign.name);
    else if (sort === "spend") cmp = a.metrics.spend - b.metrics.spend;
    else if (sort === "leads") cmp = a.metrics.leads - b.metrics.leads;
    else if (sort === "ctr") cmp = (a.metrics.ctr ?? -1) - (b.metrics.ctr ?? -1);
    else if (sort === "costPerLead") cmp = (a.metrics.costPerLead ?? -1) - (b.metrics.costPerLead ?? -1);
    if (cmp === 0) cmp = a.campaign.name.localeCompare(b.campaign.name);
    return dir === "asc" ? cmp : -cmp;
  });

  const baseParams = new URLSearchParams({
    range: String(rangeDays),
    scope: scopeFilter,
    status: statusFilter,
  });
  const hrefBuilder = (nextSort: string, nextDir: "asc" | "desc") =>
    buildHref(baseParams, { sort: nextSort, dir: nextDir });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Campaigns"
        description={
          <>
            Across both the dedicated TNLU ad account and TNLU-named campaigns in the shared
            account. Scope (Auto-matched / Manual override) is editable once campaigns are synced.
          </>
        }
        toolbar={<DateRangePicker options={RANGE_OPTIONS} value={rangeDays} allowAll />}
      />

      {/* Each label stays with its pills; on a phone the two groups stack. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm sm:text-xs">
        <div className="flex items-center gap-2">
          <span className="text-foreground-muted">Scope:</span>
          <FilterPill href={buildHref(baseParams, { scope: "in" })} active={scopeFilter === "in"}>
            In scope
          </FilterPill>
          <FilterPill href={buildHref(baseParams, { scope: "all" })} active={scopeFilter === "all"}>
            All campaigns
          </FilterPill>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-foreground-muted">Status:</span>
          <FilterPill href={buildHref(baseParams, { status: "all" })} active={statusFilter === "all"}>
            All
          </FilterPill>
          <FilterPill href={buildHref(baseParams, { status: "active" })} active={statusFilter === "active"}>
            Active only
          </FilterPill>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            Campaign performance ({rangeDays === "all" ? "all time" : `last ${rangeDays} days`})
          </CardTitle>
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No campaigns match this filter. Complete the Meta API setup in Settings, then run a
              sync.
            </p>
          ) : (
            <>
              {/* No sort headers on phones: the list keeps whatever order the URL asks for
                  (spend, highest first, by default). */}
              <MobileList>
                {rows.map(({ campaign: c, inScope, metrics, lifetimeSpend, showLifetimeHint }) => (
                  <MobileListItem
                    key={c.id}
                    href={`/campaigns/${c.campaignId}`}
                    title={c.name}
                    titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                    trailing={<Badge variant={c.status === "ACTIVE" ? "success" : "neutral"}>{c.status}</Badge>}
                  >
                    <p>{metricsLine(metrics, c.adAccount.currency)}</p>
                    {(!inScope || showLifetimeHint) && (
                      <MobileListMeta>
                        {!inScope && <Badge variant="neutral">Excluded</Badge>}
                        {showLifetimeHint && (
                          <span>all-time {formatCurrency(lifetimeSpend, c.adAccount.currency)}</span>
                        )}
                      </MobileListMeta>
                    )}
                  </MobileListItem>
                ))}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <SortableTh label="Name" sortKey="name" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                    <Th>Status</Th>
                    <Th hideBelow="lg">Scope</Th>
                    <SortableTh
                      label="Spend"
                      sortKey="spend"
                      currentSort={sort}
                      currentDir={dir}
                      hrefBuilder={hrefBuilder}
                      className="text-right"
                    />
                    <SortableTh
                      label="Leads"
                      sortKey="leads"
                      currentSort={sort}
                      currentDir={dir}
                      hrefBuilder={hrefBuilder}
                      className="text-right"
                    />
                    <SortableTh
                      label="CTR"
                      sortKey="ctr"
                      currentSort={sort}
                      currentDir={dir}
                      hrefBuilder={hrefBuilder}
                      className="text-right"
                    />
                    <SortableTh
                      label="Cost / lead"
                      sortKey="costPerLead"
                      currentSort={sort}
                      currentDir={dir}
                      hrefBuilder={hrefBuilder}
                      className="text-right"
                    />
                  </Tr>
                </Thead>
                <Tbody>
                  {rows.map(({ campaign: c, inScope, metrics, lifetimeSpend, showLifetimeHint }) => (
                    <Tr key={c.id}>
                      <Td>
                        {/* A 100-char URL name wraps instead of stretching the table; min-w stops
                            a squeezed column from breaking it one character per line. */}
                        <div className="min-w-40 [overflow-wrap:anywhere]">
                          <Link href={`/campaigns/${c.campaignId}`} className="font-medium text-accent hover:underline">
                            {c.name}
                          </Link>
                          <p className="hidden text-xs text-foreground-muted lg:block">{c.adAccount.name}</p>
                          {/* The Scope column only shows from lg; on a portrait tablet an excluded
                              campaign still says so here. */}
                          {!inScope && (
                            <CellMeta below="lg">
                              <Badge variant="neutral">Excluded</Badge>
                            </CellMeta>
                          )}
                        </div>
                      </Td>
                      <Td>
                        <Badge variant={c.status === "ACTIVE" ? "success" : "neutral"}>{c.status}</Badge>
                      </Td>
                      <Td hideBelow="lg">
                        <Badge variant={inScope ? "accent" : "neutral"}>{inScope ? "In scope" : "Excluded"}</Badge>
                      </Td>
                      <Td numeric mono>
                        {formatCurrency(metrics.spend, c.adAccount.currency)}
                        {showLifetimeHint && (
                          <p className="text-xs font-normal text-foreground-muted">
                            all-time {formatCurrency(lifetimeSpend, c.adAccount.currency)}
                          </p>
                        )}
                      </Td>
                      <Td numeric mono>{metrics.leads}</Td>
                      <Td numeric mono>{metrics.ctr != null ? formatPercent(metrics.ctr) : "—"}</Td>
                      <Td numeric mono>
                        {metrics.costPerLead != null ? formatCurrency(metrics.costPerLead, c.adAccount.currency) : "—"}
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
