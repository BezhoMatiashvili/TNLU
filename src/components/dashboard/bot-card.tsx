import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartFigure } from "@/components/charts/chart-figure";
import { ShareBar } from "@/components/charts/share-bar";
import { ListCardSkeleton } from "@/components/dashboard/skeletons";
import { loadBotView } from "@/lib/dashboard/bot";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import type { PeriodKey } from "@/lib/dashboard/period";

/**
 * Home's Bot: what happened to each customer Messenger message in the period — answered, an
 * apology, failed, blocked by Meta, or no reply on record — as one share bar whose legend carries
 * every count, then the bot's replies to Page comments.
 *
 * No first-response time: Meta's automatic greeting arrives as a Page message within seconds and
 * would pull the median to zero (lib/dashboard/bot explains).
 */
export async function BotCard({ period }: { period: PeriodKey }) {
  const vm = await loadBotView(period);
  const t = HOME_LABELS.bot;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="[overflow-wrap:anywhere]">{t.coverageTitle}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {vm.empty ? (
          <p className="text-sm text-foreground-muted">{t.empty}</p>
        ) : (
          // The legend under the bar is its readable twin: every count and share as text.
          <ChartFigure summary={vm.summary}>
            <ShareBar segments={vm.segments} empty={t.empty} />
          </ChartFigure>
        )}
        <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{vm.caption}</p>
        <div className="flex flex-col gap-1 border-t border-border pt-3">
          <h4 className="text-sm font-medium text-foreground-muted [overflow-wrap:anywhere]">{t.commentsTitle}</h4>
          <p className="text-sm">{vm.comments.text}</p>
        </div>
      </CardContent>
    </Card>
  );
}

export function BotCardFallback() {
  return <ListCardSkeleton rows={2} lines={1} />;
}
