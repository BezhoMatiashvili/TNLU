import { prisma } from "@/lib/db";
import { graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";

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
          const senderType = msg.from.id === pageId ? "page_human" : "customer";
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
            update: {
              messageText: msg.message ?? null,
              rawJson: msg,
            },
          });
          recordsSynced += 1;
        }
      }
    }
  }

  return { recordsSynced };
}
