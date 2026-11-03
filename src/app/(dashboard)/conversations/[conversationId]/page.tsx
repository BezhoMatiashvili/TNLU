import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { cn } from "@/lib/utils";
import { ConversationBotToggle } from "@/components/conversation-bot-toggle";
import { ScrollToButton } from "@/components/scroll-to-button";
import { detailBadges, formatTbilisiDay } from "@/lib/dashboard/chatLabels";

const SENDER_LABEL: Record<string, string> = {
  customer: "Customer",
  page_human: "You",
  page_bot: "Bot",
};

export default async function ConversationDetailPage(props: PageProps<"/conversations/[conversationId]">) {
  const { conversationId } = await props.params;

  const conversation = await prisma.conversation.findUnique({
    where: { conversationId },
    include: { label: { select: { category: true, flags: true, labeledAt: true } } },
  });
  if (!conversation) notFound();

  const messages = await prisma.message.findMany({
    where: { conversationId },
    orderBy: { createdTime: "asc" },
  });

  const { label } = conversation;
  const unread = conversation.unreadCount > 0;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/conversations", label: "All conversations" }}
        title={conversation.participantName ?? "Unknown participant"}
        badges={
          unread || label ? (
            <>
              {unread && <Badge variant="accent">{conversation.unreadCount} unread</Badge>}
              {/* What the finished chat was: the category, every flag, and the Tbilisi day it was labeled. */}
              {label &&
                detailBadges(label).map((badge) => (
                  <Badge key={badge.key} variant={badge.tone} title={badge.title}>
                    {badge.text}
                  </Badge>
                ))}
              {label && (
                <span className="text-xs whitespace-nowrap text-foreground-muted">
                  labeled {formatTbilisiDay(label.labeledAt)}
                </span>
              )}
            </>
          ) : undefined
        }
        description={
          <>
            {conversation.platform} · last updated {conversation.updatedTime.toLocaleString()}
          </>
        }
      />

      <ConversationBotToggle conversationId={conversation.conversationId} initialEnabled={conversation.botEnabled} />

      <Card>
        <CardHeader className="flex items-center justify-between gap-3">
          <CardTitle>Message thread ({messages.length})</CardTitle>
          {messages.length > 0 && (
            // A long thread runs to tens of thousands of pixels, and the newest message is at the bottom.
            <ScrollToButton
              targetId="latest"
              block="end"
              className="-my-2 inline-flex min-h-10 shrink-0 items-center text-sm text-accent hover:underline sm:my-0 sm:min-h-0"
            >
              Jump to latest ↓
            </ScrollToButton>
          )}
        </CardHeader>
        <CardContent>
          {messages.length === 0 ? (
            <p className="text-sm text-foreground-muted">No messages synced for this conversation.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {messages.map((m) => {
                const fromCustomer = m.senderType === "customer";
                return (
                  <li
                    key={m.id}
                    className={cn("flex flex-col gap-0.5", fromCustomer ? "items-start" : "items-end")}
                  >
                    {/* 85% on phones so the side a bubble hugs still says who's speaking; pre-wrap keeps a
                        message's line breaks (the bot's bullets); a pasted URL wraps rather than widening
                        the page. */}
                    <div
                      className={cn(
                        "max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm wrap-anywhere sm:max-w-lg",
                        fromCustomer ? "bg-border/40 text-foreground" : "bg-accent/10 text-foreground",
                      )}
                    >
                      {m.messageText ?? <span className="italic text-foreground-muted">(no text content)</span>}
                    </div>
                    <span className="text-xs text-foreground-muted">
                      {SENDER_LABEL[m.senderType] ?? m.senderType} · {m.createdTime.toLocaleString()}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {messages.length > 0 && <div id="latest" />}
        </CardContent>
      </Card>
    </div>
  );
}
