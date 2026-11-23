import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { LearningSwitch } from "@/components/lessons/learning-switch";
import { LessonList } from "@/components/lessons/lesson-card";
import { loadLessonsView, type BudgetView, type NotLearnedRow } from "@/lib/dashboard/botLessons";
import { cn } from "@/lib/utils";

/**
 * What the bot learned from the owner's own replies, and his say over it. A daily queue rather
 * than a setting, so it is a page of its own: the cards that wait for him first, then what the bot
 * already uses (with how much of the lessons budget that takes), then, folded away, what was
 * rejected and which replies were not learned from and why.
 */

const BUDGET_BAR: Record<BudgetView["tone"], string> = { ok: "bg-accent", near: "bg-warning", full: "bg-critical" };

/** How much of the prompt's room for lessons is taken. Every lesson is sent with every reply, hence a limit at all. */
function BudgetMeter({ budget }: { budget: BudgetView }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
        <span className="font-medium tabular-nums">{budget.text}</span>
        <span className="text-xs text-foreground-muted tabular-nums">
          {budget.count} {budget.count === 1 ? "lesson" : "lessons"}
        </span>
      </div>
      <div
        role="meter"
        aria-label="Room for lessons used"
        aria-valuemin={0}
        aria-valuemax={budget.max}
        aria-valuenow={Math.min(budget.used, budget.max)}
        aria-valuetext={budget.text}
        className="h-2 overflow-hidden rounded-full bg-border/40"
      >
        <span className={cn("block h-full rounded-full", BUDGET_BAR[budget.tone])} style={{ width: `${budget.percent}%` }} />
      </div>
      <p className="text-xs text-foreground-muted">
        Every lesson goes to the model with every reply, so together they have a limit. When it is full, retire a lesson the bot no longer
        needs before approving another. A product&apos;s lessons are shown to the bot only while that product is on offer.
      </p>
    </div>
  );
}

/** The owner's replies that did not become a card. Read-only, so a phone gets a list and a desktop the table. */
function NotLearned({ rows }: { rows: NotLearnedRow[] }) {
  if (rows.length === 0) {
    return <p className="text-sm text-foreground-muted">No reply has been set aside yet.</p>;
  }
  return (
    <>
      <MobileList>
        {rows.map((row) => (
          <MobileListItem
            key={row.key}
            href={row.conversationHref}
            title={row.ownerQuote ? <span lang="ka">{row.ownerQuote}</span> : "A reply that could not be read"}
            titleClassName="line-clamp-2 font-normal wrap-anywhere"
          >
            <p className="text-foreground wrap-anywhere">{row.reason}</p>
            {row.detail && <p className="line-clamp-3 wrap-anywhere">{row.detail}</p>}
            <MobileListMeta>
              <span>{row.when}</span>
            </MobileListMeta>
          </MobileListItem>
        ))}
      </MobileList>
      <Table wrapperClassName="hidden md:block">
        <Thead>
          <Tr>
            <Th>When</Th>
            <Th>You wrote</Th>
            <Th>Why it was not learned</Th>
            <Th className="text-right">Chat</Th>
          </Tr>
        </Thead>
        <Tbody>
          {rows.map((row) => (
            <Tr key={row.key}>
              <Td className="whitespace-nowrap text-foreground-muted">{row.when}</Td>
              <Td lang="ka" className="max-w-md wrap-anywhere">
                {row.ownerQuote || <span className="text-foreground-muted">—</span>}
              </Td>
              <Td className="max-w-sm">
                {row.reason}
                {row.detail && <span className="block text-xs text-foreground-muted wrap-anywhere">{row.detail}</span>}
              </Td>
              <Td className="text-right">
                <Link href={row.conversationHref} className="text-accent hover:underline">
                  Open
                </Link>
              </Td>
            </Tr>
          ))}
        </Tbody>
      </Table>
    </>
  );
}

export default async function LessonsPage() {
  const view = await loadLessonsView();
  const listProps = { productChoices: view.productChoices, limits: view.limits };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Bot lessons"
        badges={view.waitingCount > 0 ? <Badge variant="warning">{view.waitingCount} waiting</Badge> : undefined}
        description={
          <>
            What the bot learned from the replies you typed yourself in Messenger. Nothing here reaches a customer until it is approved: by you,
            or by itself when nothing risky was found in it and automatic lessons are on. A lesson adds to what the bot knows and never overrides
            it: where a lesson disagrees with your FAQs or a product&apos;s facts, the bot follows those.
          </>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>Learning</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <LearningSwitch enabled={view.toggle.enabled} autoApply={view.toggle.autoApply} changedText={view.toggleChangedText} />
          <p className="text-xs text-foreground-muted wrap-anywhere">{view.job.text}</p>
          {view.job.problems.map((problem) => (
            <p key={problem} className="text-sm text-warning wrap-anywhere">
              {problem}
            </p>
          ))}
        </CardContent>
      </Card>

      <Card id="waiting">
        <CardHeader>
          <CardTitle>Waiting for you ({view.waitingCount})</CardTitle>
        </CardHeader>
        <CardContent>
          <LessonList
            {...listProps}
            groups={view.waiting.map((group) => ({ key: group.lane, title: group.title, hint: group.hint, cards: group.cards }))}
            emptyText={
              view.toggle.enabled
                ? "Nothing is waiting. A new card appears here about half an hour after you answer a customer by hand with something the bot did not know."
                : "Nothing is waiting. Switch learning on above and the bot starts reading the replies you type by hand."
            }
          />
        </CardContent>
      </Card>

      <Card id="active">
        <CardHeader>
          <CardTitle>The bot uses these ({view.active.length})</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <BudgetMeter budget={view.budget} />
          {view.staleCount > 0 && (
            <p className="text-sm text-warning wrap-anywhere">
              {view.staleCount} of these {view.staleCount === 1 ? "was" : "were"} approved over an FAQ, a product&apos;s facts or your instructions that have been edited since. Check{" "}
              {view.staleCount === 1 ? "it" : "them"}, and retire what no longer holds.
            </p>
          )}
          <LessonList
            {...listProps}
            groups={[{ key: "active", cards: view.active }]}
            emptyText="The bot has no lessons yet. Approved cards move here."
            evidence="folded"
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="pt-4 sm:pt-5">
          <details>
            {/* py-3 cancelled by -my-3: a 40px target on phones at the same visual height. Never
                flex — that drops the disclosure triangle in Chrome and Firefox. */}
            <summary className="-my-3 cursor-pointer select-none py-3 text-sm font-medium text-foreground-muted sm:my-0 sm:py-0">
              Not learned ({view.setAside.length + view.notLearned.length})
            </summary>
            <div className="mt-4 flex flex-col gap-6">
              <section className="flex flex-col gap-3">
                <div>
                  <h4 className="text-sm font-medium">Rejected or retired</h4>
                  <p className="text-xs text-foreground-muted">
                    The bot does not use these, and the same answer is not offered to you again. Reopen one to put it back in the queue.
                  </p>
                </div>
                <LessonList
                  {...listProps}
                  groups={[{ key: "set-aside", cards: view.setAside }]}
                  emptyText="Nothing has been rejected or retired."
                  evidence="folded"
                  showStatus
                />
              </section>
              <section className="flex flex-col gap-3">
                <div>
                  <h4 className="text-sm font-medium">Replies that did not become a lesson</h4>
                  <p className="text-xs text-foreground-muted">
                    The newest of your replies the bot read and set aside, with the reason: a greeting, something about one order, something it
                    already knew.
                  </p>
                </div>
                <NotLearned rows={view.notLearned} />
              </section>
            </div>
          </details>
        </CardContent>
      </Card>
    </div>
  );
}
