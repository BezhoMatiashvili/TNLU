import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { ConversationBotToggle } from "@/components/conversation-bot-toggle";

const SENDER_LABEL: Record<string, string> = {
  customer: "Customer",
  page_human: "You",
  page_bot: "Bot",
};

export default async function ConversationDetailPage(props: PageProps<"/conversations/[conversationId]">) {
  const { conversationId } = await props.params;

  const conversation = await prisma.conversation.findUnique({ where: { conversationId } });
  if (!conversation) notFound();

  const messages = await prisma.message.findMany({
    where: { conversationId },
    orderBy: { createdTime: "asc" },
  });

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/conversations" className="text-sm text-accent hover:underline">
          ← All conversations
        </Link>
        <div className="mt-1 flex items-center gap-2">
          <h1 className="text-lg font-semibold">{conversation.participantName ?? "Unknown participant"}</h1>
          {conversation.unreadCount > 0 && (
            <Badge variant="accent">{conversation.unreadCount} unread</Badge>
          )}
        </div>
        <p className="text-sm text-foreground-muted">
          {conversation.platform} · last updated {conversation.updatedTime.toLocaleString()}
        </p>
        <div className="mt-2">
          <ConversationBotToggle conversationId={conversation.conversationId} initialEnabled={conversation.botEnabled} />
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Message thread ({messages.length})</CardTitle>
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
                    <div
                      className={cn(
                        "max-w-lg rounded-lg px-3 py-2 text-sm",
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
        </CardContent>
      </Card>
    </div>
  );
}
