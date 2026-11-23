import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { cn } from "@/lib/utils";
import { ConversationBotToggle } from "@/components/conversation-bot-toggle";
import { ScrollToButton } from "@/components/scroll-to-button";
import { detailBadges, formatTbilisiDay } from "@/lib/dashboard/chatLabels";
import { senderLabel, threadPageKinds } from "@/lib/dashboard/threadSenders";

/** What the bot made of one photo or voice note, as the thread shows it (a message_media row). */
type MediaNote = { position: number; kind: string; status: string; reason: string | null; text: string | null };

const MEDIA_LABEL: Record<string, string> = { image: "Photo", audio: "Voice message", video: "Video", file: "File" };
const STATUS_LABEL: Record<string, string> = { pending: "being understood", done: "understood", failed: "not understood", skipped: "not looked at" };

/**
 * Under a message's bubble: what the bot heard or saw, so the owner can read what it answered. The
 * transcript or description is what a model wrote (the bot's own words about the file, not the
 * sender's), which is why it sits apart from the bubble and says so. Read in one query for the whole
 * thread; a database without the table yet shows the thread as it was.
 */
async function loadMediaNotes(conversationId: string): Promise<Map<string, MediaNote[]>> {
  const byMessage = new Map<string, MediaNote[]>();
  try {
    const rows = await prisma.messageMedia.findMany({
      where: { conversationId, kind: { in: Object.keys(MEDIA_LABEL) } },
      orderBy: [{ createdAt: "asc" }, { position: "asc" }],
      select: { messageId: true, position: true, kind: true, status: true, reason: true, text: true },
    });
    for (const { messageId, ...note } of rows) {
      // The bot's own photos are echoed back as rows too; they are not something it understood.
      if (note.reason === "own_send") continue;
      const list = byMessage.get(messageId);
      if (list) list.push(note);
      else byMessage.set(messageId, [note]);
    }
  } catch {
    byMessage.clear();
  }
  return byMessage;
}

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
  // Both read-only and neither can fail the page: a thread whose media or senders cannot be read is shown as it always was.
  const [mediaNotes, pageKinds] = await Promise.all([loadMediaNotes(conversationId), threadPageKinds(conversation, messages)]);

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
                const notes = mediaNotes.get(m.messageId) ?? [];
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
                    {notes.length > 0 && (
                      <ul className="flex max-w-[85%] flex-col gap-1 text-xs text-foreground-muted sm:max-w-lg">
                        {notes.map((note) => (
                          <li key={note.position} className="whitespace-pre-wrap wrap-anywhere">
                            <span className="font-medium">{MEDIA_LABEL[note.kind] ?? note.kind}</span>
                            {" · "}
                            {STATUS_LABEL[note.status] ?? note.status}
                            {note.reason ? ` (${note.reason.replace(/_/g, " ")})` : ""}
                            {note.text ? <span className="block italic">“{note.text}”</span> : null}
                          </li>
                        ))}
                      </ul>
                    )}
                    <span className="text-xs text-foreground-muted">
                      {senderLabel(m.senderType, pageKinds.get(m.messageId))} · {m.createdTime.toLocaleString()}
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
