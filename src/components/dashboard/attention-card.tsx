import Link from "next/link";
import { Suspense } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { ListCardSkeleton } from "@/components/dashboard/skeletons";
import {
  loadAttentionWithoutRestock,
  restockAttention,
  sortAttention,
  type AttentionItem,
} from "@/lib/dashboard/attention";
import { formatCount } from "@/lib/dashboard/format";
import { HOME_LABELS, type TodoSeverity } from "@/lib/dashboard/labels";
import { settleRestockPlan } from "@/lib/dashboard/models";

/**
 * Home's To-do: the one section that asks the owner to act, so it ignores the period. Each kind
 * of problem is one row — severity, title, count (and money), why, how old — most severe first
 * (lib/dashboard/attention sorts). A row naming several orders opens to list them; a row about
 * one thing, or about a page (rates, chats), is a link straight there.
 *
 * The restock group waits on the memoised restock plan (seconds when cold), so it streams in
 * behind its own Suspense at the place it sorts to, while everything else shows at once.
 * "All clear" is decided inside that streamed part, so it can never show while restock is
 * still unknown.
 */

/** Groups shown before "show all"; the streamed restock row can make it seven. */
const VISIBLE_GROUPS = 6;

/** Status colours are fine here: these are badges with words, not chart series. */
const SEVERITY_BADGE: Record<TodoSeverity, "critical" | "warning" | "neutral"> = {
  critical: "critical",
  warning: "warning",
  info: "neutral",
};

/** A group's own page, in words; a group whose link is one order or product needs no extra line. */
const DESTINATION: Record<string, string> = {
  "/orders": HOME_LABELS.links.orders,
  "/inventory": HOME_LABELS.links.inventory,
  "/purchasing": HOME_LABELS.links.purchasing,
  "/conversations": HOME_LABELS.links.conversations,
  "/settings#costs": HOME_LABELS.links.settingsCosts,
  "/settings#fx": HOME_LABELS.links.settingsFx,
};

/** Stands in for the restock group while sorting, to find where its streamed row belongs. */
const RESTOCK_PROBE: AttentionItem = {
  kind: "restock",
  severity: "critical",
  muted: false,
  title: "",
  hint: "",
  count: 0,
  amountGel: null,
  amountText: null,
  oldestAgeMs: null,
  oldestText: null,
  href: "",
  refs: [],
  moreCount: 0,
};

/** One row of the list; from xl the list is two columns, so the second item also starts a row. */
const ROW_ITEM = "border-t border-border first:border-t-0 xl:[&:nth-child(2)]:border-t-0";
const LIST = "grid grid-cols-1 xl:grid-cols-2 xl:gap-x-8";
const ROW_HIT = "-mx-2 rounded-md px-2 hover:bg-background active:bg-border/40";

/** The visible part of a row. Spans only: it sits inside both a link and a <summary>. */
function RowHead({ item, sub, chevron }: { item: AttentionItem; sub: string; chevron: "chevronRight" | "chevronDown" }) {
  return (
    <span className="flex min-h-14 items-start gap-3 py-3">
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge variant={item.muted ? "neutral" : SEVERITY_BADGE[item.severity]}>
            {HOME_LABELS.todo.severity[item.severity]}
          </Badge>
          <span className={cn("min-w-0 text-sm font-medium [overflow-wrap:anywhere]", item.muted && "text-foreground-muted")}>
            {item.title}
          </span>
        </span>
        {sub && <span className="mt-1 block text-xs text-foreground-muted [overflow-wrap:anywhere]">{sub}</span>}
      </span>
      <span className="shrink-0 text-right tabular-nums">
        <span className={cn("block text-sm font-semibold", item.muted && "text-foreground-muted")}>{formatCount(item.count)}</span>
        {item.amountText && <span className="block text-xs whitespace-nowrap text-foreground-muted">{item.amountText}</span>}
      </span>
      <Icon
        name={chevron}
        className={cn(
          "mt-0.5 shrink-0 text-foreground-muted",
          chevron === "chevronDown" && "transition-transform group-open:rotate-180 motion-reduce:transition-none",
        )}
      />
    </span>
  );
}

function GroupRow({ item }: { item: AttentionItem }) {
  // One order or product: the row links to it (the view model already points href there) and
  // names it, since the title alone is generic.
  const single = item.count === 1 && item.refs.length === 1 ? item.refs[0] : null;
  // A Westore reason can be the title word for word (a customer's cancel request): say it once.
  const note = single?.note && single.note !== item.title ? single.note : null;
  const detail = single ? [single.label, note].filter(Boolean).join(" · ") : item.oldestText;
  const sub = [item.hint, detail].filter(Boolean).join(" · ");

  if (single || item.refs.length === 0) {
    return (
      <Link href={item.href} className={cn("block", ROW_HIT)}>
        <RowHead item={item} sub={sub} chevron="chevronRight" />
      </Link>
    );
  }

  const destination = DESTINATION[item.href];
  return (
    <details className="group">
      <summary className={cn("block cursor-pointer list-none [&::-webkit-details-marker]:hidden", ROW_HIT)}>
        <RowHead item={item} sub={sub} chevron="chevronDown" />
      </summary>
      <ul className="flex flex-col pb-2">
        {item.refs.map((target, i) => (
          // One order can appear twice in a group (two Westore codes map to one kind): index the key.
          <li key={`${target.key}:${i}`}>
            <Link href={target.href} className={cn("flex min-h-10 items-center justify-between gap-3 text-sm", ROW_HIT)}>
              <span className="min-w-0 font-medium text-accent [overflow-wrap:anywhere]">{target.label}</span>
              {target.note && (
                <span className="min-w-0 text-right text-xs text-foreground-muted [overflow-wrap:anywhere]">{target.note}</span>
              )}
            </Link>
          </li>
        ))}
        {(item.moreCount > 0 || destination) && (
          <li>
            <Link href={item.href} className={cn("flex min-h-10 items-center gap-1 text-sm font-medium text-accent", ROW_HIT)}>
              {/* Past the first ten, the rest are on the group's own page. */}
              {item.moreCount > 0 ? HOME_LABELS.todo.showAll(item.count) : destination}
              <Icon name="chevronRight" className="shrink-0" />
            </Link>
          </li>
        )}
      </ul>
    </details>
  );
}

function Rows({ items }: { items: readonly AttentionItem[] }) {
  return items.map((item) => (
    <li key={item.kind} className={ROW_ITEM}>
      <GroupRow item={item} />
    </li>
  ));
}

/**
 * The restock group, once the plan is in — or "all clear" when it is empty and so is everything
 * else. The plan is read through settleRestockPlan (the shared memo; it never throws) rather than
 * loadRestockAttention, which returns [] for a failed plan too: an unknown stock-out risk must not
 * read as "all clear", so a failure says so instead.
 */
async function RestockGroups({ baseEmpty }: { baseEmpty: boolean }) {
  const { plan, error } = await settleRestockPlan();
  const restock = restockAttention(plan?.lines ?? null);
  if (restock.length > 0) return <Rows items={restock} />;
  if (error) {
    return (
      <li className={cn(ROW_ITEM, "flex min-h-14 items-center gap-2 py-3 text-sm text-foreground-muted")}>
        <Icon name="alertCircle" className="shrink-0 text-warning" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{HOME_LABELS.cameras.planError}</span>
      </li>
    );
  }
  if (!baseEmpty) return null;
  return (
    <li className={cn(ROW_ITEM, "flex min-h-14 items-center gap-2 py-3 text-sm text-foreground-muted")}>
      <Icon name="checkCircle" className="shrink-0 text-success" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{HOME_LABELS.todo.allClear}</span>
    </li>
  );
}

export async function AttentionCard() {
  const base = await loadAttentionWithoutRestock();
  // Where the restock row sorts among the rest (same rule as sortAttention, by construction).
  const order = sortAttention([...base, RESTOCK_PROBE]);
  const restockAt = order.indexOf(RESTOCK_PROBE);
  const sorted = order.filter((item) => item !== RESTOCK_PROBE);
  const visible = sorted.slice(0, VISIBLE_GROUPS);
  const hidden = sorted.slice(VISIBLE_GROUPS);
  const split = Math.min(restockAt, visible.length);

  return (
    <Card>
      <CardContent className="pt-2">
        <ul className={LIST}>
          <Rows items={visible.slice(0, split)} />
          <Suspense
            fallback={
              <li className={cn(ROW_ITEM, "flex min-h-14 items-center py-3 text-sm text-foreground-muted")}>
                {HOME_LABELS.todo.restockLoading}
              </li>
            }
          >
            <RestockGroups baseEmpty={base.length === 0} />
          </Suspense>
          <Rows items={visible.slice(split)} />
        </ul>
        {hidden.length > 0 && (
          // A named group: the rows inside use plain `group` for their own chevrons.
          <details className="group/more border-t border-border">
            <summary className="block cursor-pointer list-none [&::-webkit-details-marker]:hidden">
              <span className="flex min-h-10 items-center gap-1.5 text-sm font-medium text-accent">
                <Icon
                  name="chevronDown"
                  className="shrink-0 transition-transform group-open/more:rotate-180 motion-reduce:transition-none"
                />
                {HOME_LABELS.todo.showAll(sorted.length)}
              </span>
            </summary>
            <ul className={LIST}>
              <Rows items={hidden} />
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}

/** Placeholder while the To-do list loads: rows shaped like the real ones, no card title. */
export function AttentionCardFallback() {
  return <ListCardSkeleton rows={3} header={false} />;
}
