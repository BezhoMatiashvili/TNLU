import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { DateRangePicker } from "@/components/date-range-picker";
import { daysAgo, parseRangeParam } from "@/lib/analytics/dateRange";

const RANGE_OPTIONS = [7, 30, 90];
const DEFAULT_RANGE_DAYS = 30;

export default async function LeadsPage(props: PageProps<"/leads">) {
  const searchParams = await props.searchParams;
  const rangeDays = parseRangeParam(searchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const since = daysAgo(rangeDays - 1);

  // Lead.campaignId is Meta's string campaign id, not a Prisma relation, so attribution
  // is a manual lookup below rather than an `include`.
  const leads = await prisma.lead.findMany({
    where: { createdTime: { gte: since } },
    orderBy: { createdTime: "desc" },
    take: 200,
  });

  const campaignIds = [...new Set(leads.map((l) => l.campaignId).filter((id): id is string => !!id))];
  const campaigns = campaignIds.length
    ? await prisma.campaign.findMany({
        where: { campaignId: { in: campaignIds } },
        select: { campaignId: true, name: true },
      })
    : [];
  const campaignNameById = new Map(campaigns.map((c) => [c.campaignId, c.name]));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Leads</h1>
          <p className="text-sm text-foreground-muted">
            Facebook Leads Center submissions. Many leads carry a name only — that&apos;s expected,
            not a sync error.
          </p>
        </div>
        <DateRangePicker options={RANGE_OPTIONS} value={rangeDays} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Leads in the last {rangeDays} days</CardTitle>
        </CardHeader>
        <CardContent>
          {leads.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No leads in this window. Complete the Meta API setup in Settings, then run a sync,
              or widen the date range.
            </p>
          ) : (
            <Table>
              <Thead>
                <Tr>
                  <Th>Name</Th>
                  <Th>Contact</Th>
                  <Th>Campaign</Th>
                  <Th>Form</Th>
                  <Th>Created</Th>
                  <Th>Status</Th>
                </Tr>
              </Thead>
              <Tbody>
                {leads.map((lead) => (
                  <Tr key={lead.id}>
                    <Td>{lead.fullName ?? "—"}</Td>
                    <Td>
                      {lead.hasContactInfo ? (
                        <span className="text-xs">
                          {[lead.email, lead.phone].filter(Boolean).join(" · ")}
                        </span>
                      ) : (
                        <Badge variant="neutral">No contact info provided</Badge>
                      )}
                    </Td>
                    <Td>{lead.campaignId ? (campaignNameById.get(lead.campaignId) ?? "—") : "—"}</Td>
                    <Td>{lead.formName ?? lead.formId}</Td>
                    <Td>{lead.createdTime.toLocaleDateString()}</Td>
                    <Td>
                      <Badge variant={lead.status === "new" ? "accent" : "neutral"}>
                        {lead.status}
                      </Badge>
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
