import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StageList } from "@/components/charts/stage-list";
import { ListCardSkeleton } from "@/components/dashboard/skeletons";
import { KeyValueList, SectionNotes } from "@/components/dashboard/kpi-strip";
import { loadDeliveryView } from "@/lib/dashboard/fulfilment";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import type { PeriodKey } from "@/lib/dashboard/period";

/**
 * Home's Delivery: where every pending order is right now (needs details → to send → at Westore
 * → on the way → coming back), the period's delivery figures, and Westore's own money figures as
 * of the last snapshot. Everything is read from the database the Westore sync writes, never live.
 *
 * Until the shipment feed can be read, the pipeline only splits pending orders by missing
 * details, and the "on the way: N, X ₾" line is replaced by why: zero there would claim to know.
 */

const GRID = "grid grid-cols-1 gap-4 lg:grid-cols-3";

export async function DeliveryCard({ period }: { period: PeriodKey }) {
  const vm = await loadDeliveryView(period);
  const t = HOME_LABELS.delivery;
  // These two explain an empty card, so they sit in that card rather than in the footnotes.
  const notes = vm.notes.filter((note) => note !== t.noFeed && note !== t.noSnapshot);

  return (
    <div className="flex flex-col gap-3">
      <div className={GRID}>
        <Card className="min-w-0">
          <CardHeader className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <CardTitle>{t.pipelineTitle}</CardTitle>
            {/* How fresh "now" is: the Westore sync's last good run. */}
            {vm.feedAvailable && vm.lastSyncText && <span className="text-xs text-foreground-muted">{vm.lastSyncText}</span>}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">
              {vm.feedAvailable ? vm.pipeline.summary : t.noFeed}
            </p>
            <StageList stages={vm.pipeline.stages} ariaLabel={t.pipelineTitle} />
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="[overflow-wrap:anywhere]">{t.numbersTitle}</CardTitle>
          </CardHeader>
          <CardContent>
            <KeyValueList items={vm.numbers} />
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <CardTitle className="min-w-0 [overflow-wrap:anywhere]">{t.moneyTitle}</CardTitle>
            {vm.money?.stale && <Badge variant="warning">{HOME_LABELS.common.stale}</Badge>}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {vm.money ? (
              <>
                <p className="text-xs text-foreground-muted">{HOME_LABELS.common.asOf(vm.money.asOfText)}</p>
                <KeyValueList items={vm.money.rows} />
              </>
            ) : (
              <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{t.noSnapshot}</p>
            )}
          </CardContent>
        </Card>
      </div>
      <SectionNotes notes={notes} />
    </div>
  );
}

export function DeliveryCardFallback() {
  return (
    <div className={GRID} aria-hidden>
      <ListCardSkeleton rows={7} lines={1} />
      <ListCardSkeleton rows={4} lines={0} />
      <ListCardSkeleton rows={7} lines={0} />
    </div>
  );
}
