import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { RestockSettingsForm } from "@/components/purchasing/restock-settings-form";
import type { RestockPlan, RestockPlanLine } from "@/lib/purchasing/restock";
import type { RestockStatus } from "@/lib/purchasing/restockPlan";
import { formatDate, formatGel } from "@/lib/purchasing/format";

const STATUS_BADGE: Record<RestockStatus, { variant: "critical" | "warning" | "success" | "neutral"; label: string }> = {
  stockout_risk: { variant: "critical", label: "Order today — gap ahead" },
  order_now: { variant: "critical", label: "Order now" },
  order_soon: { variant: "warning", label: "Order soon" },
  ok: { variant: "success", label: "Covered" },
  no_demand: { variant: "neutral", label: "No demand" },
};

const usd = (amount: number) => `$${amount.toFixed(amount < 10 ? 1 : 0)}`;

/** Past this, an order date is an artefact of a near-zero pace (ads off), not a plan. */
const FAR_OFF_DAYS = 120;

function Headline({ line, now }: { line: RestockPlanLine; now: Date }) {
  if (line.status === "no_demand") {
    return <p>Nobody has asked for it lately, so there is nothing to order. This changes as soon as someone does.</p>;
  }
  if (line.status === "ok" && line.orderBy && line.orderBy.getTime() - now.getTime() > FAR_OFF_DAYS * 86_400_000) {
    return <p className="font-medium">Nothing to order at today&apos;s pace.</p>;
  }
  const cash = line.cashNeededGel != null ? ` · about ${formatGel(line.cashNeededGel)}` : "";
  const when = line.status === "stockout_risk" || line.status === "order_now" ? "today" : `by ${formatDate(line.orderBy)}`;
  return (
    <p className="font-medium">
      Order {line.suggestedQty} {when}
      {line.orderWith && <> (with {line.orderWith})</>} → sellable around {formatDate(line.arrivesAround)}
      {cash}
    </p>
  );
}

function PlanLine({ line, now }: { line: RestockPlanLine; now: Date }) {
  const badge = STATUS_BADGE[line.status];
  return (
    <li className="flex flex-col gap-1.5 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="font-medium">{line.name}</span>{" "}
          <span className="font-mono text-xs text-foreground-muted">{line.sku}</span>
          {line.inOffers.length > 0 && (
            <span className="text-xs text-foreground-muted"> · in {line.inOffers.join(", ")}</span>
          )}
        </div>
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </div>
      <Headline line={line} now={now} />
      <p className="text-foreground-muted">
        <span className="tabular-nums">{line.onHand}</span> on the shelf ·{" "}
        <span className="tabular-nums">{line.onOrder}</span> on the way
        {line.status !== "no_demand" && (
          <>
            {" "}
            · selling ~{line.pacePerMonth}/month (likely {line.paceLowPerMonth}–{line.paceHighPerMonth})
            {line.daysOfCover != null && line.daysOfCover <= 365 && (
              <> · lasts ~{line.daysOfCover} days (to {formatDate(line.runsOutOn)})</>
            )}
          </>
        )}
      </p>
      {line.status !== "no_demand" && (
        <p className="text-foreground-muted">
          Today&apos;s reorder point: order when shelf + on the way falls to{" "}
          <span className="tabular-nums">{line.reorderPoint}</span>. It moves with the chats and sales.
        </p>
      )}
      {line.supportedAdSpendUsdPerDay != null && (
        <p className="text-foreground-muted">
          This stock carries ads up to about {usd(line.supportedAdSpendUsdPerDay)}/day until a new order could land.
        </p>
      )}
      {line.unavoidableGapDays > 0 && (
        <p className="text-critical">
          Even ordered today, it is out of stock for ~{line.unavoidableGapDays} days. Slow the ads down to stretch
          what is left, and keep taking orders as pre-orders.
        </p>
      )}
      {line.warnings.map((warning) => (
        <p key={warning} className="text-warning">
          {warning}
        </p>
      ))}
    </li>
  );
}

/**
 * When to place the next China order, per product, so a batch lands before the last one
 * sells out. Demand is read from live chats, ad spend and sales (lib/purchasing/restock.ts);
 * nothing here is a number the owner has to guess.
 */
export function RestockPlanCard({ plan }: { plan: RestockPlan }) {
  const { signals, launch } = plan;
  const leadNote =
    plan.leadTimeSource === "purchase orders" ? "learned from your purchase orders" : plan.leadTimeSource === "setting" ? "set by you" : "default";
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Restock plan</CardTitle>
        {plan.cashNeededSoonGel > 0 && (
          <span className="text-xs text-foreground-muted">
            Cash for orders due within 2 weeks:{" "}
            <span className="font-medium text-foreground tabular-nums">{formatGel(plan.cashNeededSoonGel)}</span>
          </span>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="rounded-md border border-border p-3 text-sm">
          <p className="mb-1 font-medium">What the shop is doing now</p>
          <ul className="flex flex-col gap-1 text-foreground-muted">
            <li>
              New chats: ~{signals.chatsPerDay}/day
              {signals.chatSource === "ad spend" ? " (read from today's ad spend)" : " (recent days count most)"} · ads:{" "}
              {signals.adSpendUsdPerDay > 0 ? `${usd(signals.adSpendUsdPerDay)}/day` : "off"}
              {signals.chatsPerUsd != null && <> · each $1 of ads has brought ~{signals.chatsPerUsd} chats</>}
            </li>
            <li>
              Chats that buy: ~{signals.buyingSharePct}% — history says {signals.historySharePct}%, and{" "}
              {signals.recentChats > 0
                ? `the last 90 days in stock add ${signals.recentChats} chats and ${signals.recentUnits} sales`
                : "there are no in-stock chats from the last 90 days yet to update it"}
              .
            </li>
            <li>
              A batch takes {plan.leadTimeDays} days to arrive ({leadNote}).
            </li>
          </ul>
        </div>

        {launch && (
          <div className="rounded-md border border-accent/40 bg-accent/5 p-3 text-sm">
            <p className="mb-1 font-medium">
              When you switch ads on (your usual ~{usd(launch.adSpendUsdPerDay)}/day ≈ {launch.chatsPerDay} chats/day)
            </p>
            <ul className="flex flex-col gap-1 text-foreground-muted">
              {launch.lines.map((line) => (
                <li key={line.sku}>
                  <span className="font-mono text-xs">{line.sku}</span>: ~{line.pacePerMonth}/month →{" "}
                  {line.status === "stockout_risk" || line.status === "order_now"
                    ? `order ${line.suggestedQty} the day ads start`
                    : `order ${line.suggestedQty} by ${formatDate(line.orderBy)}`}
                  {line.cashNeededGel != null && <> (~{formatGel(line.cashNeededGel)})</>}
                  {line.unavoidableGapDays > 0 && <>; even then ~{line.unavoidableGapDays} days without stock</>}
                </li>
              ))}
            </ul>
          </div>
        )}

        {plan.lines.length === 0 ? (
          <p className="text-sm text-foreground-muted">No active products to plan for.</p>
        ) : (
          <ul className="divide-y divide-border">
            {plan.lines.map((line) => (
              <PlanLine key={line.productId} line={line} now={plan.generatedAt} />
            ))}
          </ul>
        )}

        {plan.offers.some((offer) => offer.restockReserveGel != null) && (
          <div className="rounded-md border border-border p-3 text-sm">
            <p className="mb-1 font-medium">Keep the restock money apart</p>
            <ul className="flex flex-col gap-1 text-foreground-muted">
              {plan.offers
                .filter((offer) => offer.restockReserveGel != null)
                .map((offer) => (
                  <li key={offer.sku}>
                    Each {offer.name} sold at {formatGel(offer.salePriceGel)}: put{" "}
                    <span className="font-medium text-foreground">{formatGel(offer.restockReserveGel!)}</span> back
                    for the next batch. The other {formatGel(offer.grossMarginGel!)} pays delivery, ads and storage;
                    what is left after those is profit you can take out.
                  </li>
                ))}
            </ul>
          </div>
        )}

        <details className="text-sm">
          {/* py-3 cancelled by -my-3: a 40px target on phones at the same visual height. */}
          <summary className="-my-3 cursor-pointer select-none py-3 text-foreground-muted sm:my-0 sm:py-0">
            Test chats and lead time
          </summary>
          <div className="mt-3">
            <RestockSettingsForm settings={plan.settings} learnedLeadTimeDays={plan.leadTimeDays} />
          </div>
        </details>
      </CardContent>
    </Card>
  );
}
