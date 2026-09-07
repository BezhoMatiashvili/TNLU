import { prisma } from "@/lib/db";
import { replyToComment } from "@/lib/bot/reply";
import { RECENT_WINDOW_MS } from "@/lib/bot/replyQueue";

// Re-exported so conversationsSync can apply the same window when deciding whether a
// conversation is worth an inline reply check mid-sync. The constant itself now lives in
// replyQueue.ts, which is where it is primarily enforced.
export { RECENT_WINDOW_MS };

/**
 * Messenger replies are no longer driven from here.
 *
 * Both `replyToConversationIfPending` and `processNewMessages` used to answer the single
 * latest customer message the instant it landed, which is what gave a customer typing word
 * by word one reply per word. That work moved to `lib/bot/replyQueue.ts`, which waits out a
 * quiet window, answers the whole burst at once, and holds a per-conversation lease. Use
 * `scheduleBurstReply` for a single conversation and `sweepPendingReplies` for the periodic
 * catch-up. Comments still live here: one comment is one event, so there is no burst to form.
 */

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
