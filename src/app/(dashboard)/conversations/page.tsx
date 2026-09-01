import Link from "next/link";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { DateRangePicker } from "@/components/date-range-picker";
import { daysAgo, parseRangeOrAllParam } from "@/lib/analytics/dateRange";
import { firstResponseMinutes } from "@/lib/analytics/metrics";
import { formatDuration, formatNumber, median } from "@/lib/analytics/format";
import { cn } from "@/lib/utils";

const RANGE_OPTIONS = [7, 30, 90, 365];
const DEFAULT_RANGE_DAYS = 30;
const PAGE_SIZE = 50;

function buildHref(params: URLSearchParams, overrides: Record<string, string>): string {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(overrides)) next.set(key, value);
  return `/conversations?${next.toString()}`;
}

export default async function ConversationsPage(props: PageProps<"/conversations">) {
  const searchParams = await props.searchParams;
  const range = parseRangeOrAllParam(searchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const since = range === "all" ? undefined : daysAgo(range - 1);
  const where = since ? { updatedTime: { gte: since } } : {};

  const pageParam = Array.isArray(searchParams.page) ? searchParams.page[0] : searchParams.page;
  const page = Math.max(1, Math.trunc(Number(pageParam)) || 1);

  const [totalCount, conversations] = await Promise.all([
    prisma.conversation.count({ where }),
    prisma.conversation.findMany({
      where,
      orderBy: { updatedTime: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
  ]);

  // Response-time stats are computed over every matching conversation, not just this
  // page's slice — otherwise the median would stop moving once the window's match
  // count exceeds PAGE_SIZE, even though the date filter is still narrowing results.
  const allConversationIds =
    page === 1 && conversations.length < PAGE_SIZE
      ? conversations.map((c) => c.conversationId)
      : (await prisma.conversation.findMany({ where, select: { conversationId: true } })).map(
          (c) => c.conversationId,
        );

  // Bounded by `since` — a conversation opened years ago but touched inside the
  // window should report response time for what happened in the window, not the
  // conversation's original (possibly ancient) first contact.
  const messages = allConversationIds.length
    ? await prisma.message.findMany({
        where: {
          conversationId: { in: allConversationIds },
          ...(since ? { createdTime: { gte: since } } : {}),
        },
        select: { conversationId: true, senderType: true, createdTime: true },
        orderBy: { createdTime: "asc" },
      })
    : [];

  const messagesByConversation = new Map<string, typeof messages>();
  for (const m of messages) {
    const list = messagesByConversation.get(m.conversationId) ?? [];
    list.push(m);
    messagesByConversation.set(m.conversationId, list);
  }

  const responseTimes = allConversationIds
    .map((id) => firstResponseMinutes(messagesByConversation.get(id) ?? []))
    .filter((v): v is number => v != null);
  const medianResponseMinutes = median(responseTimes);

  const rangeLabel = range === "all" ? "all time" : `the last ${range} days`;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const baseParams = new URLSearchParams({ range: String(range) });
  const rangeStart = totalCount === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeEnd = Math.min(page * PAGE_SIZE, totalCount);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Conversations</h1>
          <p className="text-sm text-foreground-muted">
            Mirrors Messenger conversations for the TNLU Security page. This view is read-only —
            reply from Meta Business Suite for now; automated replies come later.
          </p>
        </div>
        <DateRangePicker options={RANGE_OPTIONS} value={range} allowAll />
      </div>

      {medianResponseMinutes != null && (
        <Card>
          <CardContent className="flex items-baseline gap-2 pt-5">
            <span className="text-sm text-foreground-muted">Median first response time</span>
            <span className="text-lg font-semibold tabular-nums">
              {formatDuration(medianResponseMinutes)}
            </span>
            <span className="text-xs text-foreground-muted">
              across {responseTimes.length} answered conversation{responseTimes.length === 1 ? "" : "s"} in{" "}
              {rangeLabel} (median, not average — overnight gaps would skew an average)
            </span>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Conversations in {rangeLabel}</CardTitle>
        </CardHeader>
        <CardContent>
          {conversations.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No conversations in this window. Complete the Meta API setup in Settings, then run a
              sync, or widen the date range.
            </p>
          ) : (
            <>
              <Table>
                <Thead>
                  <Tr>
                    <Th>Participant</Th>
                    <Th>Last message</Th>
                    <Th>First response</Th>
                    <Th className="text-right">Updated</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {conversations.map((conv) => {
                    const responseMinutes = firstResponseMinutes(
                      messagesByConversation.get(conv.conversationId) ?? [],
                    );
                    return (
                      <Tr key={conv.id}>
                        <Td>
                          <Link
                            href={`/conversations/${conv.conversationId}`}
                            className="font-medium text-accent hover:underline"
                          >
                            {conv.participantName ?? "Unknown participant"}
                          </Link>
                          {conv.unreadCount > 0 && (
                            <Badge variant="accent" className="ml-2">
                              {conv.unreadCount} unread
                            </Badge>
                          )}
                        </Td>
                        <Td className="max-w-xs truncate text-foreground-muted">
                          {conv.snippet ?? "No preview available"}
                        </Td>
                        <Td>
                          {responseMinutes != null ? (
                            formatDuration(responseMinutes)
                          ) : (
                            <span className="text-foreground-muted">No reply yet</span>
                          )}
                        </Td>
                        <Td numeric>{conv.updatedTime.toLocaleDateString()}</Td>
                      </Tr>
                    );
                  })}
                </Tbody>
              </Table>
              <div className="mt-3 flex items-center justify-between text-xs text-foreground-muted">
                <span>
                  Showing {formatNumber(rangeStart)}–{formatNumber(rangeEnd)} of {formatNumber(totalCount)}
                </span>
                <div className="flex items-center gap-2">
                  <Link
                    href={buildHref(baseParams, { page: String(Math.max(1, page - 1)) })}
                    aria-disabled={page <= 1}
                    className={cn(
                      "rounded px-2 py-1 font-medium",
                      page <= 1
                        ? "pointer-events-none opacity-40"
                        : "text-accent hover:bg-border/40 hover:text-foreground",
                    )}
                  >
                    ← Prev
                  </Link>
                  <span>
                    Page {page} of {totalPages}
                  </span>
                  <Link
                    href={buildHref(baseParams, { page: String(Math.min(totalPages, page + 1)) })}
                    aria-disabled={page >= totalPages}
                    className={cn(
                      "rounded px-2 py-1 font-medium",
                      page >= totalPages
                        ? "pointer-events-none opacity-40"
                        : "text-accent hover:bg-border/40 hover:text-foreground",
                    )}
                  >
                    Next →
                  </Link>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
