import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { StageList } from "@/components/charts/stage-list";
import { ListCardSkeleton } from "@/components/dashboard/skeletons";
import { loadChatLabelsView } from "@/lib/dashboard/chatLabels";
import { HOME_LABELS } from "@/lib/dashboard/labels";

/** A 40px tap target on touch widths (a tablet is a touch screen too), plain text from lg. */
const HIGHLIGHT_LINK = "inline-flex min-h-10 min-w-0 items-center gap-1 font-medium text-accent hover:underline lg:min-h-0";

/**
 * Home's Chats: what every chat that finished in the last 7 days was — sold, booked, cancelled, a
 * hot lead, a question, a problem, setup help or nothing — as one list of counts, each row opening
 * /conversations filtered to it. Above it, the two numbers that ask for action: chats with a
 * problem and hot leads without an order.
 *
 * Fixed at 7 days whatever the period: a chat is labeled a day after it goes quiet, so short
 * periods would always read empty (the caption says why today is missing).
 */
export async function ChatLabelsCard() {
  const vm = await loadChatLabelsView();
  const t = HOME_LABELS.chats;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="[overflow-wrap:anywhere]">{t.title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {vm.emptyText ? (
          <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{vm.emptyText}</p>
        ) : (
          <>
            <p className="text-sm [overflow-wrap:anywhere]">{vm.summary}</p>
            {/* Stacked on phones, where the two would wrap anyway: each link keeps a whole 40px
                row, rather than INLINE_LINK's overhanging target colliding with the next line. */}
            <ul className="flex flex-col text-sm sm:flex-row sm:flex-wrap sm:gap-x-6">
              {vm.highlights.map((h) => (
                <li key={h.key} className="flex min-h-10 min-w-0 items-center gap-1.5 lg:min-h-0">
                  {h.key === "issues" && h.href && <Icon name="alertCircle" className="shrink-0 text-critical" />}
                  {h.href ? (
                    <Link href={h.href} className={HIGHLIGHT_LINK}>
                      <span className="min-w-0 [overflow-wrap:anywhere]">{h.text}</span>
                      <Icon name="chevronRight" className="shrink-0" />
                    </Link>
                  ) : (
                    <span className="text-foreground-muted [overflow-wrap:anywhere]">{h.text}</span>
                  )}
                </li>
              ))}
            </ul>
            {/* Two columns from lg, so eight short rows don't stretch across a wide screen. */}
            <StageList stages={vm.stages} ariaLabel={t.title} className="lg:grid lg:grid-cols-2 lg:gap-x-8" />
            <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{vm.caption}</p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Placeholder while the chats load: the eight category rows. */
export function ChatLabelsCardFallback() {
  return <ListCardSkeleton rows={8} lines={0} />;
}
