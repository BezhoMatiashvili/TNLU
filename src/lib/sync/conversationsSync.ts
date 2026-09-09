import { prisma } from "@/lib/db";
import { graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";
import { RECENT_WINDOW_MS, scheduleBurstReply } from "@/lib/bot/replyQueue";

type ConversationParticipant = { name?: string; email?: string; id: string };

type ConversationFields = {
  id: string;
  participants: { data: ConversationParticipant[] };
  updated_time: string;
  snippet?: string;
  unread_count?: number;
};

type MessageFields = {
  id: string;
  from: { name?: string; id: string };
  message?: string;
  created_time: string;
};

const CONVERSATIONS_PAGE_SIZE = 50;
const MESSAGES_PAGE_SIZE = 50;

export async function syncConversations(): Promise<{ recordsSynced: number }> {
  const pageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(pageId);
  let recordsSynced = 0;

  for await (const conversationsPage of graphPaginate<ConversationFields>(`${pageId}/conversations`, {
    accessToken: pageToken,
    params: { fields: "participants,updated_time,snippet,unread_count", limit: CONVERSATIONS_PAGE_SIZE },
  })) {
    for (const conv of conversationsPage) {
      const participant = conv.participants.data.find((p) => p.id !== pageId);

      await prisma.conversation.upsert({
        where: { conversationId: conv.id },
        create: {
          conversationId: conv.id,
          pageId,
          participantName: participant?.name ?? null,
          participantPsid: participant?.id ?? null,
          updatedTime: new Date(conv.updated_time),
          unreadCount: conv.unread_count ?? 0,
          snippet: conv.snippet ?? null,
          botEnabled: true,
          rawJson: conv,
        },
        update: {
          participantName: participant?.name ?? null,
          updatedTime: new Date(conv.updated_time),
          unreadCount: conv.unread_count ?? 0,
          snippet: conv.snippet ?? null,
          rawJson: conv,
        },
      });
      recordsSynced += 1;

      for await (const messagesPage of graphPaginate<MessageFields>(`${conv.id}/messages`, {
        accessToken: pageToken,
        params: { fields: "from,message,created_time", limit: MESSAGES_PAGE_SIZE },
      })) {
        for (const msg of messagesPage) {
          // senderType is set only on create — a resync must never downgrade a
          // message we've already tagged 'page_bot' (once the bot exists) back to
          // 'page_human'/'customer' just because it reads the same from.id again.
          //
          // A Messenger DM sent from replyToMessage() is already tagged 'page_bot'
          // by the time this runs (it pre-inserts the Message row before the next
          // sync tick can see it), so the upsert here hits the update branch and
          // never touches senderType. A comment-triggered private-reply DM has no
          // such pre-insert (no Conversation exists yet at send time) — its first
          // sync tick hits the CREATE branch, so without this lookup it would be
          // mistagged 'page_human'. Scoped to page-originated messages only (the
          // minority) to avoid an extra query per customer message.
          let senderType = msg.from.id === pageId ? "page_human" : "customer";
          if (senderType === "page_human") {
            const botAttempt = await prisma.botReplyAttempt.findFirst({
              where: { sentMessageId: msg.id },
              select: { id: true },
            });
            if (botAttempt) senderType = "page_bot";
          }
          await prisma.message.upsert({
            where: { messageId: msg.id },
            create: {
              messageId: msg.id,
              conversationId: conv.id,
              senderId: msg.from.id,
              senderName: msg.from.name ?? null,
              senderType,
              messageText: msg.message ?? null,
              createdTime: new Date(msg.created_time),
              rawJson: msg,
            },
            // Only `from,message,created_time` are requested, so an attachment-only
            // message (a product photo the bot sent) comes back with an empty
            // `message`; keeping the stored "[photo] …" label in that case is what lets
            // the bot's history and its don't-resend rule see the photo.
            update: {
              ...(msg.message ? { messageText: msg.message } : {}),
              rawJson: msg,
            },
          });
          recordsSynced += 1;
        }
      }

      // A full resync walks every conversation regardless of age, so skip the reply
      // check for the ~everything that isn't recent — this is what keeps it cheap
      // even though it now runs on every tick instead of once at the very end.
      if (Date.now() - new Date(conv.updated_time).getTime() < RECENT_WINDOW_MS) {
        await scheduleBurstReply(conv.id).catch((err) =>
          console.error("[bot] inline reply check failed:", err),
        );
      }
    }
  }

  return { recordsSynced };
}
