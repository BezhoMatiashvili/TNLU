import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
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
  const campaignNameOf = (campaignId: string | null) =>
    campaignId ? (campaignNameById.get(campaignId) ?? "—") : "—";

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Leads"
        description={
          <>
            Facebook Leads Center submissions. Many leads carry a name only — that&apos;s expected,
            not a sync error.
          </>
        }
        toolbar={<DateRangePicker options={RANGE_OPTIONS} value={rangeDays} />}
      />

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
            <>
              {/* Plain rows (there is no page per lead), so the phone number and email can be
                  their own tap-to-call / tap-to-mail links. */}
              <MobileList>
                {leads.map((lead) => (
                  <MobileListItem
                    key={lead.id}
                    title={lead.fullName ?? "—"}
                    trailing={<Badge variant={lead.status === "new" ? "accent" : "neutral"}>{lead.status}</Badge>}
                  >
                    {!lead.hasContactInfo ? (
                      <Badge variant="neutral">No contact info provided</Badge>
                    ) : lead.phone || lead.email ? (
                      <div className="flex flex-wrap gap-x-4">
                        {lead.phone && (
                          <a
                            href={`tel:${lead.phone.replace(/\s+/g, "")}`}
                            className="inline-flex min-h-10 items-center text-accent hover:underline"
                          >
                            {lead.phone}
                          </a>
                        )}
                        {lead.email && (
                          <a
                            href={`mailto:${lead.email}`}
                            className="inline-flex min-h-10 min-w-0 items-center break-all text-accent hover:underline"
                          >
                            {lead.email}
                          </a>
                        )}
                      </div>
                    ) : null}
                    <p className="line-clamp-2 [overflow-wrap:anywhere]">
                      {campaignNameOf(lead.campaignId)} · {lead.formName ?? lead.formId}
                    </p>
                    <p className="text-xs">{lead.createdTime.toLocaleDateString()}</p>
                  </MobileListItem>
                ))}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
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
                      <Td>
                        {/* A 100-char URL name wraps instead of stretching the table; min-w stops
                            a squeezed column from breaking it one character per line. */}
                        <div className="min-w-40 [overflow-wrap:anywhere]">{campaignNameOf(lead.campaignId)}</div>
                      </Td>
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
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
