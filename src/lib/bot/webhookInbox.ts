import { prisma } from "@/lib/db";
import { replyToConversationIfPending } from "@/lib/bot/processInbox";
import { replyToComment } from "@/lib/bot/reply";
import { parseCreatedTime, type MessengerEvent, type FeedChangeValue } from "@/lib/meta/webhook";

/**
 * Handles one Messenger webhook messaging event: writes the Message row (if we
 * already know this participant's conversation) and replies immediately — this is
 * what makes a reply go out in seconds instead of waiting on the next poll tick.
 *
 * Silently no-ops for a PSID we've never seen before. The webhook payload only ever
 * gives us the sender's PSID, never Meta's own `t_xxx` conversation id — that id is
 * only learned from the polling sync's /conversations read (conversationsSync.ts).
 * Rather than guess at an unreliable Graph API lookup for a brand-new participant,
 * this leaves that one case (a stranger's very first-ever message) to the poller,
 * which now replies inline as soon as it reaches that conversation — not instant,
 * but bounded by the current sync pass rather than the old 40-minute full-walk gate.
 */
export async function handleMessengerEvent(pageId: string, event: MessengerEvent): Promise<void> {
  const psid = event.sender?.id;
  const mid = event.message?.mid;
  const text = event.message?.text;
  if (!psid || !mid || !text) return;
  if (event.message?.is_echo) return; // the page's own message, echoed back — not a customer reply
  if (event.recipient?.id !== pageId) return;

  const conversation = await prisma.conversation.findFirst({
    where: { pageId, participantPsid: psid },
    select: { conversationId: true },
  });
  if (!conversation) return;

  // senderType is set only on create, same as conversationsSync.ts's message upsert —
  // a duplicate webhook delivery (Meta retries when the ack is slow) must never
  // downgrade a row a poll tick may have already classified.
  await prisma.message.upsert({
    where: { messageId: mid },
    create: {
      messageId: mid,
      conversationId: conversation.conversationId,
      senderId: psid,
      senderType: "customer",
      messageText: text,
      createdTime: event.timestamp ? new Date(event.timestamp) : new Date(),
      rawJson: event as never,
    },
    update: { messageText: text, rawJson: event as never },
  });

  await replyToConversationIfPending(conversation.conversationId);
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
