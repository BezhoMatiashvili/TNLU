import { prisma } from "@/lib/db";
import { replyToMessage, replyToComment } from "@/lib/bot/reply";

// Only auto-reply to recent activity. Without this, turning the bot on for the
// first time (or after downtime) would fire replies into a whole backlog of old
// Messenger threads and post comments — a much bigger blast radius than "reply to
// what just came in".
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Finds the latest customer message per conversation with no BotReplyAttempt yet
 * and auto-replies to each. Called after every conversations sync tick.
 */
export async function processNewMessages(): Promise<number> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);

  // Website-widget threads are answered synchronously by /api/chat; their
  // participantPsid is the widget session id, not a Messenger PSID, so they must
  // never be pushed through the Send API by this poller.
  const candidates = await prisma.message.findMany({
    where: {
      senderType: "customer",
      createdTime: { gte: since },
      conversation: { platform: { not: "website" } },
    },
    orderBy: { createdTime: "desc" },
    distinct: ["conversationId"],
  });

  let repliedCount = 0;
  for (const message of candidates) {
    const alreadyAttempted = await prisma.botReplyAttempt.findUnique({
      where: { channel_replyingToMessageId: { channel: "messenger", replyingToMessageId: message.messageId } },
    });
    if (alreadyAttempted) continue;
    if (!message.messageText) continue;

    const sent = await replyToMessage(message.conversationId, message.messageId, message.messageText);
    if (sent) repliedCount += 1;
  }
  return repliedCount;
}

/**
 * Finds recent customer comments with no BotReplyAttempt yet and auto-replies to
 * each. Called after every comments sync tick.
 */
export async function processNewComments(): Promise<number> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);
  const pageId = process.env.META_PAGE_ID;

  // Excludes the Page's own comments (including the bot's own prior replies) —
  // without this, if Meta's comments edge ever echoes back a reply the bot itself
  // posted, it would get ingested as an unanswered comment and replied to again,
  // forever.
  const candidates = await prisma.comment.findMany({
    where: { createdTime: { gte: since }, message: { not: null }, authorId: { not: pageId } },
    orderBy: { createdTime: "desc" },
  });

  let repliedCount = 0;
  for (const comment of candidates) {
    const alreadyAttempted = await prisma.botReplyAttempt.findUnique({
      where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: comment.commentId } },
    });
    if (alreadyAttempted) continue;

    const sent = await replyToComment(comment.commentId);
    if (sent) repliedCount += 1;
  }
  return repliedCount;
}
