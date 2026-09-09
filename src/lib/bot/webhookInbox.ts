import { prisma } from "@/lib/db";
import { scheduleBurstReply } from "@/lib/bot/replyQueue";
import { replyToComment } from "@/lib/bot/reply";
import { getPageAccessToken, graphRequest } from "@/lib/meta/client";
import { parseCreatedTime, type MessengerEvent, type FeedChangeValue } from "@/lib/meta/webhook";

type ConversationLookup = {
  data?: { id: string; updated_time?: string; snippet?: string; unread_count?: number }[];
};

/**
 * Resolve the `t_xxx` conversation for a PSID we have never seen, so a stranger's very
 * first message can be answered by the webhook instead of waiting for the poller.
 *
 * This is the case that used to be handed to the sync, on the reasoning that the webhook
 * payload carries only the PSID and looking the thread up would be a guess. It is not a
 * guess: the /conversations edge takes a `user_id` filter and returns that participant's
 * thread directly. And the cost of not doing it was the worst possible distribution of
 * waiting — a first-time customer who has just clicked a paid ad is precisely the one
 * with no Conversation row, so the highest-value message in the inbox was the one left
 * for a sync pass measured at 42-47 minutes, while every returning customer got an answer
 * in seconds.
 *
 * Returns null on any failure, which lands the caller back on exactly the old behaviour:
 * the poller picks the conversation up on its next pass. A first reply that is late has
 * to stay possible; a webhook that throws does not.
 */
async function resolveNewConversation(pageId: string, psid: string): Promise<string | null> {
  try {
    const pageToken = await getPageAccessToken(pageId);
    const found = await graphRequest<ConversationLookup>(`${pageId}/conversations`, {
      accessToken: pageToken,
      params: { user_id: psid, fields: "updated_time,snippet,unread_count", limit: 1 },
    });

    const conversation = found.data?.[0];
    if (!conversation?.id) return null;

    // Mirrors conversationsSync's upsert so a later sync pass updates this row rather
    // than creating a second one for the same thread. participantName is left null on
    // purpose: it is not in this payload, and the sync fills it in from participants.
    await prisma.conversation.upsert({
      where: { conversationId: conversation.id },
      create: {
        conversationId: conversation.id,
        pageId,
        participantName: null,
        participantPsid: psid,
        updatedTime: conversation.updated_time ? new Date(conversation.updated_time) : new Date(),
        unreadCount: conversation.unread_count ?? 0,
        snippet: conversation.snippet ?? null,
        botEnabled: true,
        rawJson: conversation as never,
      },
      update: { participantPsid: psid },
    });
    return conversation.id;
  } catch (err) {
    console.warn(
      `[webhook] could not resolve a conversation for new participant ${psid}, leaving it to the poller:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Handles one Messenger webhook messaging event: writes the Message row and replies
 * immediately — this is what makes a reply go out in seconds instead of waiting on the
 * next poll tick. A participant we have never seen is resolved first (see
 * resolveNewConversation); only if that fails is the message left to the poller.
 */
export async function handleMessengerEvent(pageId: string, event: MessengerEvent): Promise<void> {
  const psid = event.sender?.id;
  const mid = event.message?.mid;
  const text = event.message?.text;
  if (!psid || !mid || !text) return;
  if (event.message?.is_echo) return; // the page's own message, echoed back — not a customer reply
  if (event.recipient?.id !== pageId) return;

  const known = await prisma.conversation.findFirst({
    where: { pageId, participantPsid: psid },
    select: { conversationId: true },
  });
  const conversationId = known?.conversationId ?? (await resolveNewConversation(pageId, psid));
  if (!conversationId) return;

  // senderType is set only on create, same as conversationsSync.ts's message upsert —
  // a duplicate webhook delivery (Meta retries when the ack is slow) must never
  // downgrade a row a poll tick may have already classified.
  await prisma.message.upsert({
    where: { messageId: mid },
    create: {
      messageId: mid,
      conversationId: conversationId,
      senderId: psid,
      senderType: "customer",
      messageText: text,
      createdTime: event.timestamp ? new Date(event.timestamp) : new Date(),
      rawJson: event as never,
    },
    update: { messageText: text, rawJson: event as never },
  });

  // Does not reply here — it starts (or restarts) the conversation's quiet window and
  // returns in milliseconds. A customer typing word by word re-arms the same timer with
  // each message, so all of it is answered once, together. The 10-30s model turn no longer
  // runs inside this webhook's after() callback either.
  await scheduleBurstReply(conversationId);
}

/**
 * Handles one `feed` webhook change for a new Page-post comment: upserts the Comment
 * row (same shape as commentsSync.ts) and replies immediately via the existing
 * replyToComment, which already gates on botEnabled and dedupes via BotReplyAttempt.
 */
export async function handleFeedCommentEvent(pageId: string, value: FeedChangeValue): Promise<void> {
  if (value.item !== "comment" || value.verb !== "add") return;
  const commentId = value.comment_id;
  const postId = value.post_id;
  if (!commentId || !postId) return;
  if (value.from?.id === pageId) return; // the bot's own ack reply, echoed back — never re-process

  await prisma.comment.upsert({
    where: { commentId },
    create: {
      commentId,
      postId,
      pageId,
      parentCommentId: value.parent_id ?? null,
      authorId: value.from?.id ?? null,
      authorName: value.from?.name ?? null,
      message: value.message ?? null,
      createdTime: parseCreatedTime(value.created_time),
      rawJson: value as never,
    },
    update: { message: value.message ?? null, rawJson: value as never },
  });

  await replyToComment(commentId);
}
