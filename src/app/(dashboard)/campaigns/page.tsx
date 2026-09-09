import Link from "next/link";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, SortableTh } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { DateRangePicker } from "@/components/date-range-picker";
import { parseRangeOrAllParam } from "@/lib/analytics/dateRange";
import { cn } from "@/lib/utils";
import { formatCurrency, formatPercent } from "@/lib/analytics/format";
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
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Campaigns</h1>
          <p className="text-sm text-foreground-muted">
            Across both the dedicated TNLU ad account and TNLU-named campaigns in the shared
            account. Scope (Auto-matched / Manual override) is editable once campaigns are synced.
          </p>
        </div>
        <DateRangePicker options={RANGE_OPTIONS} value={rangeDays} allowAll />
      </div>

      <div className="flex items-center gap-2 text-xs">
        <span className="text-foreground-muted">Scope:</span>
        <Link
          href={buildHref(baseParams, { scope: "in" })}
          className={cn(
            "rounded-full px-2 py-1 font-medium",
            scopeFilter === "in" ? "bg-accent text-accent-foreground" : "text-foreground-muted hover:bg-border/40",
          )}
        >
          In scope
        </Link>
        <Link
          href={buildHref(baseParams, { scope: "all" })}
          className={cn(
            "rounded-full px-2 py-1 font-medium",
            scopeFilter === "all" ? "bg-accent text-accent-foreground" : "text-foreground-muted hover:bg-border/40",
          )}
        >
          All campaigns
        </Link>
        <span className="ml-2 text-foreground-muted">Status:</span>
        <Link
          href={buildHref(baseParams, { status: "all" })}
          className={cn(
            "rounded-full px-2 py-1 font-medium",
            statusFilter === "all" ? "bg-accent text-accent-foreground" : "text-foreground-muted hover:bg-border/40",
          )}
        >
          All
        </Link>
        <Link
          href={buildHref(baseParams, { status: "active" })}
          className={cn(
            "rounded-full px-2 py-1 font-medium",
            statusFilter === "active" ? "bg-accent text-accent-foreground" : "text-foreground-muted hover:bg-border/40",
          )}
        >
          Active only
        </Link>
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
            <Table>
              <Thead>
                <Tr>
                  <SortableTh label="Name" sortKey="name" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                  <Th>Status</Th>
                  <Th>Scope</Th>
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
                      <Link href={`/campaigns/${c.campaignId}`} className="font-medium text-accent hover:underline">
                        {c.name}
                      </Link>
                      <p className="text-xs text-foreground-muted">{c.adAccount.name}</p>
                    </Td>
                    <Td>
                      <Badge variant={c.status === "ACTIVE" ? "success" : "neutral"}>{c.status}</Badge>
                    </Td>
                    <Td>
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
          )}
        </CardContent>
      </Card>
    </div>
  );
}
