import { prisma } from "@/lib/db";
import { callBot, runBotTurn, type BotAction, type ChatTurn } from "@/lib/bot/llm";
import { buildSystemPrompt, isBotEnabledGlobally } from "@/lib/bot/context";
import { salesTools } from "@/lib/bot/tools";
import { listActiveProducts, type CatalogProduct } from "@/lib/sales/catalog";
import { isSafetyNetEnabled, recordSaleIfMissed } from "@/lib/sales/commitmentCheck";
import { sendMessengerMessage, sendPrivateReplyToComment } from "@/lib/meta/send";
import { postCommentReply } from "@/lib/meta/replyComment";
import { listActiveProductsWithImages } from "@/lib/inventory/images";
import {
  alreadySentPhotoSkus,
  buildProductImagesTool,
  resolvePhotoActions,
  withPhotoHints,
  isPhotoLabel,
} from "@/lib/inventory/botTool";
import { dispatchMessengerImages } from "@/lib/inventory/messengerImages";

const HISTORY_TURNS = 10;
const COMMENT_ACK_REPLY_KEY = "bot_comment_ack_reply";
const DEFAULT_COMMENT_ACK_REPLY = "Sent you a DM 📩";

// Georgian Unicode block. The leak this guards against (see runBotTurn's isValidReply)
// is the model narrating its own next step instead of replying — observed live, always in
// plain English with zero Georgian characters. Deliberately loose (any single Georgian
// character passes): Georgian written in Latin letters is a legitimate, previously-accepted
// reply style for this business (the customer-facing rule allows it), and a majority-script
// threshold was tried and reverted after it rejected a genuine Latin-transliterated order
// confirmation into total silence (see scripts/verify-sales-flow.ts run history) — this
// check only needs to catch replies with NO Georgian at all, which is what an English leak
// looks like.
const isGeorgianReply = (text: string) => /[Ⴀ-ჿ]/.test(text);

/**
 * True when `text` quotes the exact GEL price of a product that is currently out of
 * stock. Observed live: with the OUT OF STOCK catalog section already correctly
 * omitting the price, and check_stock already correctly omitting it too, the model
 * still stated an out-of-stock item's price anyway — including once with no tool call
 * at all that turn, and the number wasn't present anywhere in its visible history
 * either. The catalog and check_stock fixes are necessary but were not sufficient on
 * their own, so this cross-checks the actual reply text against live stock as a
 * backstop, the same way isGeorgianReply backstops the language rule.
 */
function mentionsOutOfStockPrice(text: string, products: CatalogProduct[]): boolean {
  return products.some(
    (p) => p.stockQty <= 0 && new RegExp(`${p.salePriceGel}[\\s-]*(₾|gel|ლარ)`, "i").test(text),
  );
}

/** Combined isValidReply for the sales-enabled channels (Messenger, website widget). */
function validateSalesReply(text: string, products: CatalogProduct[]): string | null {
  if (!isGeorgianReply(text)) return "it was not written in Georgian";
  if (mentionsOutOfStockPrice(text, products)) {
    return "it quoted a price for a product that is currently out of stock — never quote a price for " +
      "anything not in the IN STOCK section, even one you or the customer mentioned earlier in this chat";
  }
  return null;
}

/** isValidReply for comment-DM replies — no catalog/tools on that call, so only the language rule applies. */
function validateCommentReply(text: string): string | null {
  return isGeorgianReply(text) ? null : "it was not written in Georgian";
}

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
    // Exclude the message being replied to: both callers persist the incoming customer
    // message before calling into this function, so without this filter it would be the
    // newest row here AND get appended again below as `userMessage` — two consecutive,
    // byte-identical {role: "user"} turns with nothing between them. Observed live: that
    // degenerate shape pushed the model into echoing the transcript structure back
    // (a "user" role label plus the question, duplicated) instead of answering it.
    const history = await prisma.message.findMany({
      where: { conversationId, messageId: { not: messageId } },
      orderBy: { createdTime: "desc" },
      take: HISTORY_TURNS,
    });
    const chatHistory: ChatTurn[] = history
      .reverse()
      .filter((m) => m.messageText && !isPhotoLabel(m.messageText))
      .map((m) => ({ role: m.senderType === "customer" ? "user" : "assistant", content: m.messageText! }));

    // Product photos: one catalog read feeds the prompt's "photos: yes" flags, the
    // send_product_images tool's sku enum, and the dispatch after the text goes out.
    const imageCatalog = await listActiveProductsWithImages();
    const alreadySentSkus = await alreadySentPhotoSkus(conversationId);
    const imageTool = buildProductImagesTool(imageCatalog, { alreadySentSkus });
    const products = await listActiveProducts();

    // Sales-enabled: a Messenger thread is private and persistent, so it can hold a
    // phone number and an address and the bot can genuinely close a sale in it.
    const systemPrompt = await buildSystemPrompt(conversation.pageId, {
      sales: true,
      conversationId,
      skusWithPhotos: imageTool ? imageCatalog.map((product) => product.sku) : undefined,
    });
    const { text: replyText, actions, toolCalls } = await runBotTurn({
      systemPrompt,
      history: chatHistory,
      userMessage: messageText,
      tools: withPhotoHints(
        [...salesTools({ conversationId, channel: "messenger" }), ...(imageTool ? [imageTool] : [])],
        imageCatalog,
      ),
      isValidReply: (candidate) => validateSalesReply(candidate, products),
    });
    const photoActions = await resolvePhotoActions({
      actions,
      customerMessage: messageText,
      replyText,
      catalog: imageCatalog,
      alreadySentSkus,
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

    // Photos go out only once the text reply is committed as sent. dispatchMessengerImages
    // never throws — a failed photo must not turn a delivered reply into a "failed"
    // attempt (same non-fatal shape as the public-ack failure in replyToComment).
    await dispatchMessengerImages({
      pageId: conversation.pageId,
      recipientPsid: conversation.participantPsid,
      conversationId,
      replyingToMessageId: messageId,
      actions: photoActions,
      catalog: imageCatalog,
      alreadySentSkus,
    });
    return true;
  } catch (err) {
    await recordFailure("messenger", messageId, err);
    return false;
  }
}

/**
 * Facebook/Instagram post comment: privately DMs the commenter with the bot's
 * full answer (a Meta Private Reply — recipient.comment_id, no PSID lookup
 * needed), then posts a short public acknowledgment in place of the old
 * full-answer public reply. Reuses channel "comment" (not a new channel value)
 * so comments that already have a "sent" attempt from before this change are
 * never re-processed — a new channel would have no prior attempt history and
 * the next poll tick would DM the entire 24h backlog at once.
 */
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
    const replyText = await callBot({ systemPrompt, history: [], userMessage: comment.message, isValidReply: validateCommentReply });
    const sentMessageId = await sendPrivateReplyToComment(comment.pageId, commentId, replyText);

    const ackSetting = await prisma.appSetting.findUnique({ where: { key: COMMENT_ACK_REPLY_KEY } });
    const ackText = (ackSetting?.value as string | undefined)?.trim() || DEFAULT_COMMENT_ACK_REPLY;

    // The DM already succeeded at this point — a failure posting the public ack
    // is a lesser, non-fatal problem, not a reason to mark the whole attempt
    // "failed" (that would misrepresent a successful send and could trigger a
    // confusing retry/dashboard state).
    let publicReplyId: string | null = null;
    let ackError: string | undefined;
    try {
      publicReplyId = await postCommentReply(comment.pageId, commentId, ackText);
    } catch (err) {
      ackError = `public ack failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    await prisma.botReplyAttempt.update({
      where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: commentId } },
      data: { status: "sent", sentMessageId, publicReplyId, errorMessage: ackError },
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
  const imageCatalog = await listActiveProductsWithImages();
  const alreadySentSkus = await alreadySentPhotoSkus(conversationId);
  const imageTool = buildProductImagesTool(imageCatalog, { alreadySentSkus });
  const products = await listActiveProducts();

  const systemPrompt = await buildSystemPrompt(process.env.META_PAGE_ID ?? "", {
    sales: true,
    conversationId,
    skusWithPhotos: imageTool ? imageCatalog.map((product) => product.sku) : undefined,
  });
  const { text, actions, toolCalls } = await runBotTurn({
    systemPrompt,
    history,
    userMessage,
    tools: withPhotoHints(
      [...salesTools({ conversationId, channel: "website" }), ...(imageTool ? [imageTool] : [])],
      imageCatalog,
    ),
    isValidReply: (candidate) => validateSalesReply(candidate, products),
  });
  const photoActions = await resolvePhotoActions({
    actions,
    customerMessage: userMessage,
    replyText: text,
    catalog: imageCatalog,
    alreadySentSkus,
  });

  await catchMissedSale({
    toolCalls,
    conversationId,
    channel: "website",
    history,
    userMessage,
    botReply: text,
  });

  return { text, actions: photoActions };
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
