import Link from "next/link";
import type { ReactNode } from "react";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { DateRangePicker } from "@/components/date-range-picker";
import { daysAgo, parseRangeOrAllParam } from "@/lib/analytics/dateRange";
import { firstResponseMinutes } from "@/lib/analytics/metrics";
import { formatDuration, formatNumber, median } from "@/lib/analytics/format";
import { CATEGORY_FILTERS, filterText, labelWhere, listBadges, parseCategoryFilter } from "@/lib/dashboard/chatLabels";
import { cn } from "@/lib/utils";

const RANGE_OPTIONS = [7, 30, 90, 365];
const DEFAULT_RANGE_DAYS = 30;
const PAGE_SIZE = 50;

/** `null` drops a param (the "All" pill drops ?category=). */
function buildHref(params: URLSearchParams, overrides: Record<string, string | null>): string {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return `/conversations?${next.toString()}`;
}

/** The campaigns page's pill: a link per filter value, so the choice lives in the URL. */
function FilterPill({ href, active, title, children }: { href: string; active: boolean; title?: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      title={title}
      aria-current={active ? "true" : undefined}
      className={cn(
        // nowrap + shrink-0: in the phone strip a pill scrolls sideways rather than folding in two.
        // The hover tint never shows on touch, so on phones the unselected pills are outlined.
        "inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-full px-3 py-1 font-medium sm:min-h-0 sm:px-2",
        active
          ? "bg-accent text-accent-foreground"
          : "text-foreground-muted ring-1 ring-border ring-inset hover:bg-border/40 active:bg-border/40 sm:ring-0",
      )}
    >
      {children}
    </Link>
  );
}

/** The chat label's category (and "Reports a problem" on a sale with a complaint); nothing until labeled. */
function LabelBadges({ label }: { label: { category: string; flags: string[] } | null }) {
  if (!label) return null;
  return listBadges(label).map((badge) => (
    <Badge key={badge.key} variant={badge.tone} title={badge.title}>
      {badge.text}
    </Badge>
  ));
}

export default async function ConversationsPage(props: PageProps<"/conversations">) {
  const searchParams = await props.searchParams;
  const range = parseRangeOrAllParam(searchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const since = range === "all" ? undefined : daysAgo(range - 1);
  // ?category= narrows to labeled chats: one category, or "issues" (any chat with a problem).
  const category = parseCategoryFilter(searchParams.category);
  const where: Prisma.ConversationWhereInput = {
    ...(since ? { updatedTime: { gte: since } } : {}),
    ...labelWhere(category),
  };

  const pageParam = Array.isArray(searchParams.page) ? searchParams.page[0] : searchParams.page;
  const page = Math.max(1, Math.trunc(Number(pageParam)) || 1);

  const [totalCount, conversations] = await Promise.all([
    prisma.conversation.count({ where }),
    prisma.conversation.findMany({
      where,
      orderBy: { updatedTime: "desc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { label: { select: { category: true, flags: true } } },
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

  // Computed once per row and shared by the phone list and the desktop table.
  const rows = conversations.map((conv) => ({
    conv,
    responseMinutes: firstResponseMinutes(messagesByConversation.get(conv.conversationId) ?? []),
  }));

  const rangeLabel = range === "all" ? "all time" : `the last ${range} days`;
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  // Paging keeps the filter; a new filter (pills) or range (the picker) starts again at page 1.
  const baseParams = new URLSearchParams({ range: String(range), ...(category ? { category } : {}) });
  const rangeStart = totalCount === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const rangeEnd = Math.min(page * PAGE_SIZE, totalCount);
  const filter = category ? filterText(category) : null;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Conversations"
        description={
          <>
            Mirrors Messenger conversations for the TNLU Security page. This view is read-only —
            reply from Meta Business Suite for now; automated replies come later. Each chat gets a
            label 24 h after it goes quiet.
          </>
        }
        toolbar={<DateRangePicker options={RANGE_OPTIONS} value={range} allowAll />}
      />

      {/* One swipeable strip bleeding to the screen edges on phones; the wrapping row from sm up. */}
      <div className="-mx-4 flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain px-4 pb-1 text-sm [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0 sm:text-xs [&::-webkit-scrollbar]:hidden">
        <span className="shrink-0 text-foreground-muted">Label:</span>
        <FilterPill href={buildHref(baseParams, { category: null })} active={category === null}>
          All
        </FilterPill>
        {CATEGORY_FILTERS.map((value) => {
          const text = filterText(value);
          return (
            <FilterPill
              key={value}
              href={buildHref(baseParams, { category: value })}
              active={category === value}
              title={text.meaning}
            >
              {text.label}
            </FilterPill>
          );
        })}
      </div>

      {medianResponseMinutes != null && (
        <Card>
          {/* Stacked on phones: squeezed into one row, the label broke over four lines and the
              value split mid-number. From sm the label keeps its line and the caption wraps. */}
          <CardContent className="flex flex-col gap-1 pt-5 sm:flex-row sm:items-baseline sm:gap-2">
            <span className="text-sm text-foreground-muted sm:shrink-0">Median first response time</span>
            <span className="whitespace-nowrap text-lg font-semibold tabular-nums">
              {formatDuration(medianResponseMinutes)}
            </span>
            <span className="text-xs text-foreground-muted">
              across {responseTimes.length} answered {filter ? `“${filter.label}” ` : ""}conversation
              {responseTimes.length === 1 ? "" : "s"} in {rangeLabel} (median, not average — overnight gaps
              would skew an average)
            </span>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>
            Conversations in {rangeLabel}
            {filter && ` · ${filter.label}`}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {conversations.length === 0 ? (
            filter ? (
              <p className="text-sm text-foreground-muted">
                No conversations labeled “{filter.label}” in this window. A chat is labeled 24 h after it
                goes quiet; widen the date range or pick another label.
              </p>
            ) : (
              <p className="text-sm text-foreground-muted">
                No conversations in this window. Complete the Meta API setup in Settings, then run a
                sync, or widen the date range.
              </p>
            )
          ) : (
            <>
              <MobileList>
                {rows.map(({ conv, responseMinutes }) => {
                  // Inbox-style: an unread thread's name, preview and time stand out.
                  const unread = conv.unreadCount > 0;
                  return (
                    <MobileListItem
                      key={conv.id}
                      href={`/conversations/${conv.conversationId}`}
                      title={conv.participantName ?? "Unknown participant"}
                      titleClassName={unread ? "truncate font-semibold" : undefined}
                      trailing={
                        <span className={cn("text-xs", unread ? "font-medium text-accent" : "text-foreground-muted")}>
                          {conv.updatedTime.toLocaleDateString()}
                        </span>
                      }
                    >
                      <p className={cn("truncate", unread && "text-foreground")}>
                        {conv.snippet ?? "No preview available"}
                      </p>
                      <MobileListMeta>
                        <LabelBadges label={conv.label} />
                        {unread && <Badge variant="accent">{conv.unreadCount} unread</Badge>}
                        <span>
                          {responseMinutes != null
                            ? `First response ${formatDuration(responseMinutes)}`
                            : "No reply yet"}
                        </span>
                      </MobileListMeta>
                    </MobileListItem>
                  );
                })}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>Participant</Th>
                    <Th>Label</Th>
                    <Th>Last message</Th>
                    <Th>First response</Th>
                    <Th className="text-right">Updated</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {rows.map((row) => {
                    const { conv, responseMinutes } = row;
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
                        <Td>
                          {conv.label && (
                            <span className="flex flex-wrap gap-1">
                              <LabelBadges label={conv.label} />
                            </span>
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
              {/* On phones the count sits above a full-width Prev · Page · Next row of thumb-sized links. */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-foreground-muted">
                <span>
                  Showing {formatNumber(rangeStart)}–{formatNumber(rangeEnd)} of {formatNumber(totalCount)}
                </span>
                <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
                  <Link
                    href={buildHref(baseParams, { page: String(Math.max(1, page - 1)) })}
                    aria-disabled={page <= 1}
                    className={cn(
                      "inline-flex min-h-10 items-center rounded px-2 py-1 font-medium sm:min-h-0",
                      page <= 1
                        ? "pointer-events-none opacity-40"
                        : "text-accent hover:bg-border/40 hover:text-foreground active:bg-border/40",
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
                      "inline-flex min-h-10 items-center rounded px-2 py-1 font-medium sm:min-h-0",
                      page >= totalPages
                        ? "pointer-events-none opacity-40"
                        : "text-accent hover:bg-border/40 hover:text-foreground active:bg-border/40",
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
