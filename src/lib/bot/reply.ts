import { prisma } from "@/lib/db";
import { callBot, type ChatTurn } from "@/lib/bot/llm";
import { buildSystemPrompt, isBotEnabledGlobally } from "@/lib/bot/context";
import { sendMessengerMessage } from "@/lib/meta/send";
import { postCommentReply } from "@/lib/meta/replyComment";

const HISTORY_TURNS = 10;

async function recordFailure(channel: string, replyingToId: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  await prisma.botReplyAttempt.upsert({
    where: { channel_replyingToMessageId: { channel, replyingToMessageId: replyingToId } },
    create: { channel, replyingToMessageId: replyingToId, status: "failed", errorMessage: message },
    update: { status: "failed", errorMessage: message },
  });
}

/** Messenger DM: auto-replies via the Send API. Returns true if a reply was sent. */
export async function replyToMessage(conversationId: string, messageId: string, messageText: string): Promise<boolean> {
  if (!(await isBotEnabledGlobally())) return false;

  const conversation = await prisma.conversation.findUnique({ where: { conversationId } });
  if (!conversation || !conversation.botEnabled || !conversation.participantPsid) return false;

  // Insert BEFORE sending — only proceed if this insert wins the unique constraint,
  // so a duplicate poll tick can never double-reply the same customer message.
  try {
    await prisma.botReplyAttempt.create({
      data: { channel: "messenger", conversationId, replyingToMessageId: messageId, status: "pending" },
    });
  } catch {
    return false; // already attempted (or in flight)
  }

  try {
    const history = await prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdTime: "desc" },
      take: HISTORY_TURNS,
    });
    const chatHistory: ChatTurn[] = history
      .reverse()
      .filter((m) => m.messageText)
      .map((m) => ({ role: m.senderType === "customer" ? "user" : "assistant", content: m.messageText! }));

    const systemPrompt = await buildSystemPrompt(conversation.pageId);
    const replyText = await callBot({ systemPrompt, history: chatHistory, userMessage: messageText });
    const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, replyText);

    await prisma.$transaction([
      prisma.message.create({
        data: {
          messageId: sentMessageId,
          conversationId,
          senderId: conversation.pageId,
          senderType: "page_bot",
          messageText: replyText,
          createdTime: new Date(),
          rawJson: { sentByBot: true },
        },
      }),
      prisma.botReplyAttempt.update({
        where: { channel_replyingToMessageId: { channel: "messenger", replyingToMessageId: messageId } },
        data: { status: "sent", sentMessageId },
      }),
    ]);
    return true;
  } catch (err) {
    await recordFailure("messenger", messageId, err);
    return false;
  }
}

/** Facebook/Instagram post comment: auto-replies via the comment-reply endpoint. */
export async function replyToComment(commentId: string): Promise<boolean> {
  if (!(await isBotEnabledGlobally())) return false;

  const comment = await prisma.comment.findUnique({ where: { commentId } });
  if (!comment || !comment.botEnabled || !comment.message) return false;

  try {
    await prisma.botReplyAttempt.create({
      data: { channel: "comment", commentId, replyingToMessageId: commentId, status: "pending" },
    });
  } catch {
    return false;
  }

  try {
    const systemPrompt = await buildSystemPrompt(comment.pageId);
    const replyText = await callBot({ systemPrompt, history: [], userMessage: comment.message });
    const sentCommentId = await postCommentReply(comment.pageId, commentId, replyText);

    await prisma.botReplyAttempt.update({
      where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: commentId } },
      data: { status: "sent", sentMessageId: sentCommentId },
    });
    return true;
  } catch (err) {
    await recordFailure("comment", commentId, err);
    return false;
  }
}

/** Website widget: returns the reply text directly — no Meta API call involved. */
export async function replyToWebsiteMessage(conversationId: string, history: ChatTurn[], userMessage: string): Promise<string> {
  const systemPrompt = await buildSystemPrompt(process.env.META_PAGE_ID ?? "");
  return callBot({ systemPrompt, history, userMessage });
}
