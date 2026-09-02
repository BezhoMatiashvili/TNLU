import { prisma } from "@/lib/db";
import { callBot, runBotTurn, type BotAction, type ChatTurn } from "@/lib/bot/llm";
import { buildSystemPrompt, isBotEnabledGlobally } from "@/lib/bot/context";
import { salesTools } from "@/lib/bot/tools";
import { isSafetyNetEnabled, recordSaleIfMissed } from "@/lib/sales/commitmentCheck";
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

    // Sales-enabled: a Messenger thread is private and persistent, so it can hold a
    // phone number and an address and the bot can genuinely close a sale in it.
    const systemPrompt = await buildSystemPrompt(conversation.pageId, {
      sales: true,
      conversationId,
    });
    const { text: replyText, toolCalls } = await runBotTurn({
      systemPrompt,
      history: chatHistory,
      userMessage: messageText,
      tools: salesTools({ conversationId, channel: "messenger" }),
    });

    await catchMissedSale({
      toolCalls,
      conversationId,
      channel: "messenger",
      history: chatHistory,
      userMessage: messageText,
      botReply: replyText,
    });

    // The order is already committed to the database by the tool itself. If the Send
    // API call below fails, the sale still stands — which is the right way round: a
    // customer who committed has committed whether or not our confirmation reached
    // them, and an order that exists can be seen and chased from the Orders page.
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
          rawJson: { sentByBot: true, toolCalls } as never,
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

/**
 * Website widget: returns the reply text directly — no Meta API call involved. Sales
 * tools are on here too; a widget session is as real a sales channel as a DM, and the
 * session id gives it the persistent thread that order dedupe needs.
 *
 * Returns actions alongside the text so a caller can carry out side effects the tools
 * asked for (sending product photos, say) on the channel's own terms.
 */
export async function replyToWebsiteMessage(
  conversationId: string,
  history: ChatTurn[],
  userMessage: string,
): Promise<{ text: string; actions: BotAction[] }> {
  const systemPrompt = await buildSystemPrompt(process.env.META_PAGE_ID ?? "", {
    sales: true,
    conversationId,
  });
  const { text, actions, toolCalls } = await runBotTurn({
    systemPrompt,
    history,
    userMessage,
    tools: salesTools({ conversationId, channel: "website" }),
  });

  await catchMissedSale({
    toolCalls,
    conversationId,
    channel: "website",
    history,
    userMessage,
    botReply: text,
  });

  return { text, actions };
}

/**
 * Catch a sale the model confirmed in words but never booked.
 *
 * Runs only when this turn produced no successful record_order call, and never throws:
 * a failure here must not cost the customer their reply, and the worst case is the
 * status quo — a missed order visible as a conversation with no order attached.
 *
 * It costs one extra cheap classification call per unbooked message. That is the price
 * of not telling a customer "your order is recorded" when it is not, which is the
 * failure this whole path exists to prevent (see lib/sales/commitmentCheck.ts).
 */
async function catchMissedSale(args: {
  toolCalls: { name: string; ok: boolean }[];
  conversationId: string;
  channel: string;
  history: ChatTurn[];
  userMessage: string;
  botReply: string;
}): Promise<void> {
  const booked = args.toolCalls.some((call) => call.name === "record_order" && call.ok);
  if (booked) return;

  try {
    if (!(await isSafetyNetEnabled())) return;
    await recordSaleIfMissed({
      conversationId: args.conversationId,
      channel: args.channel,
      history: args.history,
      userMessage: args.userMessage,
      botReply: args.botReply,
    });
  } catch (err) {
    console.error("[sales] safety net failed:", err instanceof Error ? err.message : String(err));
  }
}
