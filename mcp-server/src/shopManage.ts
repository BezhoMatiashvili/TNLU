import { createHash } from "node:crypto";
import { prisma } from "../../src/lib/db";
import { getPageAccessToken, graphRequest, requireEnv } from "../../src/lib/meta/client";
import { sendMessengerMessage, sendPrivateReplyToComment, toMessengerPlainText } from "../../src/lib/meta/send";
import { postCommentReply } from "../../src/lib/meta/replyComment";
import { assertWritesEnabled, logWriteAction } from "../../src/lib/meta/writeGate";
import { assertNoStalePhone, CURRENT_PHONE } from "../../src/lib/meta/adsManage";
import { sendProductImageToMessenger } from "../../src/lib/inventory/messengerImages";
import { photoLabel } from "../../src/lib/inventory/botTool";
import { getPersonalMessengerPageToken } from "../../src/lib/meta/messengerLoginStore";
import {
  addProductImage,
  deleteProductImage,
  listProductImages,
  makePrimaryImage,
  MAX_IMAGES_PER_PRODUCT,
  MAX_UPLOAD_BYTES,
  normalizeImage,
  productImageUrl,
} from "../../src/lib/inventory/images";
import { syncAds } from "../../src/lib/sync/adsSync";
import { fetchPublicBytes } from "../../src/lib/http/publicFetch";

/**
 * The shop jobs the owner used to do through one-off scripts: messaging customers who are inside
 * Messenger's 24-hour window, answering or hiding comments, personal prices, product photos, the
 * Page's contact details and refreshing the ads mirror. Everything that reaches a customer or
 * changes what the bot says previews first and needs confirm:true.
 */

type Json = Record<string, unknown>;

const PUBLIC_SITE = "https://tnlu.duckdns.org";
/** Meta's standard messaging window after the customer's last message. */
const WINDOW_MS = 24 * 3_600_000;
/** Don't start a send that could land after the window closes. */
const WINDOW_MARGIN_MS = 10 * 60_000;
const MAX_RECIPIENTS = 40;
/**
 * claude.ai gives a tool call about 240 s. A send that ran past it would look failed to the model
 * while it kept going, and a retry would message people twice. So a send stops after this budget and
 * reports who is left, and every send carries a tag (one is made from the text when none is given),
 * which a retry uses to skip everyone already messaged.
 */
const SEND_BUDGET_MS = 150_000;

function autoTag(text: string): string {
  return `auto-${new Date().toISOString().slice(0, 10)}-${createHash("sha256").update(text).digest("hex").slice(0, 10)}`;
}

function pageId(): string {
  return requireEnv("META_PAGE_ID");
}

function preview(data: Json) {
  return { status: "preview", ...data };
}

// --- Who can be messaged ----------------------------------------------------------------------

type ChatState = {
  conversationId: string;
  name: string | null;
  platform: string;
  psid: string | null;
  botEnabled: boolean;
  lastCustomerAt: Date | null;
  lastCustomerText: string | null;
  lastMessageAt: Date | null;
  lastMessageBy: string | null;
  lastMessageText: string | null;
  orders: { orderNumber: number; status: string }[];
  outcomeTier: string | null;
};

async function chatStates(conversationIds: string[]): Promise<Map<string, ChatState>> {
  const conversations = await prisma.conversation.findMany({
    where: { conversationId: { in: conversationIds } },
    select: { conversationId: true, participantName: true, platform: true, participantPsid: true, botEnabled: true },
  });
  const orders = await prisma.order.findMany({
    where: { conversationId: { in: conversationIds }, status: { in: ["pending", "delivered"] } },
    select: { conversationId: true, orderNumber: true, status: true },
  });
  const analyses = await prisma.conversationAnalysis.findMany({
    where: { conversationId: { in: conversationIds } },
    select: { conversationId: true, outcomeTier: true },
  });
  const states = new Map<string, ChatState>();
  for (const c of conversations) {
    const [lastCustomer, last] = await Promise.all([
      prisma.message.findFirst({
        where: { conversationId: c.conversationId, senderType: "customer" },
        orderBy: { createdTime: "desc" },
        select: { createdTime: true, messageText: true },
      }),
      prisma.message.findFirst({
        where: { conversationId: c.conversationId },
        orderBy: { createdTime: "desc" },
        select: { createdTime: true, messageText: true, senderType: true },
      }),
    ]);
    states.set(c.conversationId, {
      conversationId: c.conversationId,
      name: c.participantName,
      platform: c.platform,
      psid: c.participantPsid,
      botEnabled: c.botEnabled,
      lastCustomerAt: lastCustomer?.createdTime ?? null,
      lastCustomerText: lastCustomer?.messageText ?? null,
      lastMessageAt: last?.createdTime ?? null,
      lastMessageBy: last?.senderType ?? null,
      lastMessageText: last?.messageText ?? null,
      orders: orders.filter((o) => o.conversationId === c.conversationId).map((o) => ({ orderNumber: o.orderNumber, status: o.status })),
      outcomeTier: analyses.find((a) => a.conversationId === c.conversationId)?.outcomeTier ?? null,
    });
  }
  return states;
}

function hoursLeft(state: ChatState, now = Date.now()): number {
  if (!state.lastCustomerAt) return 0;
  return Math.max(0, Math.round(((state.lastCustomerAt.getTime() + WINDOW_MS - now) / 3_600_000) * 10) / 10);
}

function clip(text: string | null, max = 160): string | null {
  if (!text) return text;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Chats whose customer wrote in the last 24 hours: the only people a Page may message (Meta's
 * standard messaging window). Ordered by how long is left, so the ones about to close come first.
 */
export async function listOpenChatsTool(args: { includeWithOrders?: boolean; limit?: number }) {
  const since = new Date(Date.now() - WINDOW_MS);
  const recent = await prisma.message.groupBy({
    by: ["conversationId"],
    where: { senderType: "customer", createdTime: { gte: since } },
  });
  const ids = recent.map((r) => r.conversationId).filter((id) => !id.startsWith("web:"));
  const states = [...(await chatStates(ids)).values()].filter((s) => s.platform === "facebook" && s.psid);
  const rows = states
    .filter((s) => args.includeWithOrders || s.orders.length === 0)
    .sort((a, b) => hoursLeft(a) - hoursLeft(b))
    .slice(0, args.limit ?? 100)
    .map((s) => ({
      conversationId: s.conversationId,
      name: s.name,
      hoursLeftToMessage: hoursLeft(s),
      lastCustomerMessage: { at: s.lastCustomerAt, text: clip(s.lastCustomerText) },
      lastMessage: { at: s.lastMessageAt, by: s.lastMessageBy, text: clip(s.lastMessageText) },
      orders: s.orders,
      outcome: s.outcomeTier,
      botOn: s.botEnabled,
    }));
  return {
    window: "Meta lets the Page message a customer only within 24 h of the customer's last message.",
    count: rows.length,
    hiddenWithOrders: args.includeWithOrders ? 0 : states.filter((s) => s.orders.length > 0).length,
    chats: rows,
  };
}

// --- Sending ----------------------------------------------------------------------------------

export type SendMessageArgs = {
  conversationIds: string[];
  text: string;
  photosSku?: string;
  maxPhotos?: number;
  tag?: string;
  includeWithOrders?: boolean;
  confirm?: boolean;
};

type Recipient = {
  conversationId: string;
  name: string | null;
  hoursLeftToMessage: number;
  lastCustomerMessage: string | null;
  willSend: boolean;
  skipReason?: string;
};

/**
 * Meta delivers a Page's DM to a customer only through the owner's personal-login Page token
 * (Settings → Messenger login); the System User fallback is refused for every non-admin (code 10).
 * Without it, every send would fail one by one, so say so before sending anything.
 */
async function messagingChannel(): Promise<{ ok: true } | { ok: false; problem: string }> {
  try {
    if (await getPersonalMessengerPageToken(pageId())) return { ok: true };
    return { ok: false, problem: "No personal Messenger login is connected (dashboard Settings → Messenger login), so Meta would refuse every DM to a customer." };
  } catch (err) {
    return {
      ok: false,
      problem: `The stored Messenger login can't be read on this server (${err instanceof Error ? err.message : String(err)}), so Meta would refuse every DM to a customer.`,
    };
  }
}

/** write_action_log's per-recipient row, written the moment each send succeeds. */
const RECIPIENT_ACTION = "send_message_recipient";
/** How far back the Page's own message with exactly the same text counts as "already sent", whatever its tag. */
const SAME_TEXT_WINDOW_MS = 48 * 3_600_000;

/** The per-recipient row's targetId. Matched whole (`in`), never split: a tag is free text and may hold ":". */
export function recipientTargetId(tag: string, conversationId: string): string {
  return `${tag}:${conversationId}`;
}

/**
 * What earlier sends left behind for these chats (injected in tests). The tag on the message row
 * alone was not enough: the conversations sync replaces a message's rawJson with Graph's copy
 * minutes after the send, so the tag vanished and a resend messaged the same customers again.
 */
export type SentRecords = {
  /** Chats with a message row still carrying the tag in rawJson.campaign. */
  taggedMessages(conversationIds: string[], tag: string): Promise<string[]>;
  /** Of these targetIds, the ones with a per-recipient row (the sync never touches write_action_log). */
  loggedRecipients(targetIds: string[]): Promise<string[]>;
  /** The Page's own messages (owner or bot) in these chats since `since`; the sync keeps their text. */
  pageMessagesSince(conversationIds: string[], since: Date): Promise<{ conversationId: string; messageText: string | null }[]>;
};

const dbSentRecords: SentRecords = {
  async taggedMessages(conversationIds, tag) {
    const rows = await prisma.message.findMany({
      where: { conversationId: { in: conversationIds }, rawJson: { path: ["campaign"], equals: tag } },
      select: { conversationId: true },
    });
    return rows.map((r) => r.conversationId);
  },
  async loggedRecipients(targetIds) {
    const rows = await prisma.writeActionLog.findMany({
      where: { actionType: RECIPIENT_ACTION, targetId: { in: targetIds } },
      select: { targetId: true },
    });
    return rows.map((r) => r.targetId);
  },
  async pageMessagesSince(conversationIds, since) {
    return prisma.message.findMany({
      where: { conversationId: { in: conversationIds }, senderType: { in: ["page_human", "page_bot"] }, createdTime: { gte: since } },
      select: { conversationId: true, messageText: true },
    });
  },
};

/**
 * The chats that already got this message, each with the reason shown in the preview (exported for
 * tests). Any one record is enough: a message row still tagged, the per-recipient log row of a
 * successful send with this tag, or the Page's own message with exactly this text in the last 48 h,
 * which also catches a resend under another tag (an auto tag carries the day it was made).
 */
export async function alreadyMessaged(
  conversationIds: string[],
  tag: string,
  text: string,
  records: SentRecords = dbSentRecords,
  now = Date.now(),
): Promise<Map<string, string>> {
  const asked = new Set(conversationIds);
  const [tagged, logged, recent] = await Promise.all([
    records.taggedMessages(conversationIds, tag),
    records.loggedRecipients(conversationIds.map((id) => recipientTargetId(tag, id))),
    records.pageMessagesSince(conversationIds, new Date(now - SAME_TEXT_WINDOW_MS)),
  ]);
  const taggedIds = new Set(tagged);
  const loggedIds = new Set(logged);
  const reasons = new Map<string, string>();
  for (const id of conversationIds) {
    if (taggedIds.has(id) || loggedIds.has(recipientTargetId(tag, id))) reasons.set(id, `already got this message (tag "${tag}")`);
  }
  for (const row of recent) {
    if (row.messageText === text && asked.has(row.conversationId) && !reasons.has(row.conversationId)) {
      reasons.set(row.conversationId, "already got exactly this text from the Page in the last 48 h");
    }
  }
  return reasons;
}

/** The dedupe record of one delivered message. A failure is logged, never thrown: the customer has it. */
async function logRecipient(page: string, tag: string, conversationId: string, text: string, messageId: string): Promise<void> {
  await logWriteAction({
    actor: "mcp",
    actionType: RECIPIENT_ACTION,
    targetType: "conversation",
    targetId: recipientTargetId(tag, conversationId),
    adAccountId: `page:${page}`,
    requestedPayload: { tag, conversationId, text },
    metaResponse: { messageId },
    status: "success",
    dryRun: false,
    confirmed: true,
  }).catch((err: unknown) => console.error("[mcp] sent, but the dedupe log row failed:", err));
}

/**
 * Sends the owner's message to chats that are inside the 24-hour window. Skips (and says why) any
 * chat outside it, any with an order already (unless includeWithOrders), and any that already got
 * this message (alreadyMessaged). Never retried: a send that errors may still have reached the customer.
 */
export async function sendMessageTool(args: SendMessageArgs) {
  const ids = [...new Set(args.conversationIds)];
  if (ids.length === 0) throw new Error("Pass at least one conversationId (list_open_chats lists who can be messaged).");
  if (ids.length > MAX_RECIPIENTS) throw new Error(`At most ${MAX_RECIPIENTS} chats per call. Nothing was sent.`);
  const text = toMessengerPlainText(args.text);
  if (!text) throw new Error("The message is empty. Nothing was sent.");
  if (text.length > 2000) throw new Error("Messenger allows at most 2000 characters. Nothing was sent.");
  assertNoStalePhone([text]);

  let photos: { id: string; name: string; sku: string }[] = [];
  if (args.photosSku) {
    const product = await prisma.product.findUnique({ where: { sku: args.photosSku }, select: { id: true, name: true, sku: true } });
    if (!product) throw new Error(`No product with sku "${args.photosSku}". Nothing was sent.`);
    const images = await listProductImages(product.id);
    photos = images.slice(0, args.maxPhotos ?? 1).map((image) => ({ id: image.id, name: product.name, sku: product.sku }));
    if (photos.length === 0) throw new Error(`${args.photosSku} has no photos. Add them with product_photos, or send without photos.`);
  }

  const tag = args.tag ?? autoTag(text);
  const states = await chatStates(ids);
  const sentBefore = await alreadyMessaged(ids, tag, text);
  const now = Date.now();
  const recipients: Recipient[] = ids.map((id) => {
    const state = states.get(id);
    const base = {
      conversationId: id,
      name: state?.name ?? null,
      hoursLeftToMessage: state ? hoursLeft(state, now) : 0,
      lastCustomerMessage: clip(state?.lastCustomerText ?? null),
    };
    const skip = (skipReason: string): Recipient => ({ ...base, willSend: false, skipReason });
    if (!state) return skip("no such conversation");
    if (state.platform !== "facebook" || !state.psid) return skip("not a Messenger chat (website or Instagram)");
    if (!state.lastCustomerAt || state.lastCustomerAt.getTime() + WINDOW_MS - WINDOW_MARGIN_MS < now) {
      return skip("outside Meta's 24-hour window: the customer must write first (promo messages there break Meta's rules)");
    }
    if (!args.includeWithOrders && state.orders.length > 0) {
      return skip(`has order ${state.orders.map((o) => `#${o.orderNumber} (${o.status})`).join(", ")}`);
    }
    const already = sentBefore.get(id);
    if (already) return skip(already);
    return { ...base, willSend: true };
  });
  const sendable = recipients.filter((r) => r.willSend);
  const channel = await messagingChannel();

  if (!args.confirm) {
    return preview({
      applied: false,
      note: "PREVIEW ONLY: nothing was sent. Show the owner the text and the recipient list; call again with confirm:true once they approve.",
      textAsSent: text,
      tag,
      photos: photos.map((p) => p.sku),
      willSend: sendable.length,
      skipped: recipients.length - sendable.length,
      ...(channel.ok ? {} : { cannotSend: channel.problem }),
      recipients,
      reminder:
        "The bot keeps answering these chats. If the message offers a price, gift or deadline the catalog doesn't have, add it first " +
        "(update_special_offers for a personal price, or the product/offer/FAQ), or the bot will contradict it.",
    });
  }

  if (!channel.ok) throw new Error(`${channel.problem} Nothing was sent.`);
  await assertWritesEnabled();
  const page = pageId();
  const results: { conversationId: string; name: string | null; sent: boolean; photosSent?: number; error?: string }[] = [];
  const started = Date.now();
  const notReached: string[] = [];
  for (const recipient of sendable) {
    if (Date.now() - started > SEND_BUDGET_MS) {
      notReached.push(recipient.conversationId);
      continue;
    }
    const state = states.get(recipient.conversationId)!;
    try {
      const mid = await sendMessengerMessage(page, state.psid!, text);
      // First, before anything else can fail or the process can stop: the record a resend checks.
      await logRecipient(page, tag, recipient.conversationId, text, mid);
      // Upserts, here and for the photo below: the app reads the thread from Meta before the bot
      // answers and may have stored this message first. A create would then fail on Meta's id and
      // the photo's row would stay without its "[photo]" label — read by the bot as a picture the
      // owner sent by hand.
      const sentRow = { sentVia: "mcp", by: "owner via Claude", campaign: tag };
      await prisma.message
        .upsert({
          where: { messageId: mid },
          create: {
            messageId: mid,
            conversationId: recipient.conversationId,
            senderId: page,
            senderType: "page_human",
            messageText: text,
            createdTime: new Date(),
            rawJson: sentRow,
          },
          update: { senderType: "page_human", messageText: text, rawJson: sentRow },
        })
        .catch((err: unknown) => console.error("[mcp] sent, but the message row failed:", err));
      let photosSent = 0;
      for (const photo of photos) {
        try {
          const { mid: photoMid, attachmentId } = await sendProductImageToMessenger(page, state.psid!, photo.id);
          photosSent += 1;
          const photoRow = { sentVia: "mcp", campaign: tag, productImage: { imageId: photo.id, sku: photo.sku, attachmentId } };
          await prisma.message
            .upsert({
              where: { messageId: photoMid },
              create: {
                messageId: photoMid,
                conversationId: recipient.conversationId,
                senderId: page,
                senderType: "page_human",
                messageText: photoLabel(photo.name, photo.sku),
                createdTime: new Date(),
                rawJson: photoRow,
              },
              update: { senderType: "page_human", messageText: photoLabel(photo.name, photo.sku), rawJson: photoRow },
            })
            .catch(() => undefined);
        } catch (err) {
          console.error("[mcp] photo send failed:", err);
        }
      }
      results.push({ conversationId: recipient.conversationId, name: recipient.name, sent: true, photosSent });
    } catch (err) {
      results.push({
        conversationId: recipient.conversationId,
        name: recipient.name,
        sent: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  await logWriteAction({
    actor: "mcp",
    actionType: "send_message",
    targetType: "conversation",
    targetId: tag,
    adAccountId: `page:${page}`,
    requestedPayload: { text, photosSku: args.photosSku, conversationIds: ids },
    newValue: results,
    status: results.some((r) => r.sent) ? "success" : "error",
    dryRun: false,
    confirmed: true,
  }).catch(() => undefined);
  const sent = results.filter((r) => r.sent).length;
  const notes: string[] = [];
  if (sent < results.length) {
    notes.push("A failed send is never retried automatically: it may still have reached the customer. Check get_conversation before sending again.");
  }
  if (notReached.length > 0) {
    notes.push(
      `Stopped after ${SEND_BUDGET_MS / 1000} s to stay inside Claude's time limit: ${notReached.length} chat(s) not messaged yet. ` +
        `Call send_message again with the same text and tag "${tag}" for notReached (anyone already messaged is skipped).`,
    );
  }
  return {
    status: notReached.length > 0 ? "partial" : sent > 0 ? "success" : "error",
    applied: sent > 0,
    tag,
    sent,
    failed: results.length - sent,
    notReached,
    skipped: recipients.filter((r) => !r.willSend),
    results,
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}

// --- Comments ---------------------------------------------------------------------------------

const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 3_600_000;

export type ReplyToCommentArgs = { commentId: string; text: string; mode: "public" | "private"; confirm?: boolean };

/**
 * Answers a Page-post comment in public, or privately in Messenger (Meta allows one private reply
 * per comment, within 7 days; it is the one way to DM someone who only commented). Marks the
 * comment as answered so the bot doesn't also answer it.
 */
export async function replyToCommentTool(args: ReplyToCommentArgs) {
  const text = args.mode === "private" ? toMessengerPlainText(args.text) : args.text.trim();
  if (!text) throw new Error("The reply is empty. Nothing was sent.");
  assertNoStalePhone([text]);
  const comment = await prisma.comment.findUnique({
    where: { commentId: args.commentId },
    select: { commentId: true, postId: true, authorName: true, message: true, createdTime: true, parentCommentId: true },
  });
  if (!comment) throw new Error(`No synced comment ${args.commentId} (list_comments shows them). Nothing was sent.`);
  const attempt = await prisma.botReplyAttempt.findUnique({
    where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: args.commentId } },
    select: { status: true, sentMessageId: true, publicReplyId: true, createdAt: true },
  });
  const ageMs = Date.now() - comment.createdTime.getTime();
  const problems: string[] = [];
  if (args.mode === "private") {
    if (ageMs > PRIVATE_REPLY_WINDOW_MS) problems.push("the comment is older than 7 days: Meta no longer allows a private reply");
    if (attempt?.sentMessageId) problems.push("this comment already got its one private reply (from the bot)");
  }
  if (!args.confirm || problems.length > 0) {
    if (problems.length > 0 && args.confirm) throw new Error(`Can't send: ${problems.join("; ")}. Nothing was sent.`);
    return preview({
      applied: false,
      note: "PREVIEW ONLY: nothing was sent. Call again with confirm:true once the owner approves.",
      comment: { ...comment, ageDays: Math.round((ageMs / 86_400_000) * 10) / 10 },
      mode: args.mode,
      textAsSent: text,
      botAlreadyHandled: attempt ? { status: attempt.status, privateReply: Boolean(attempt.sentMessageId), publicReply: Boolean(attempt.publicReplyId) } : null,
      ...(problems.length ? { cannotSend: problems } : {}),
    });
  }

  await assertWritesEnabled();
  const page = pageId();
  if (!attempt) {
    await prisma.botReplyAttempt
      .create({ data: { channel: "comment", commentId: args.commentId, replyingToMessageId: args.commentId, status: "pending" } })
      .catch(() => undefined);
  }
  try {
    if (args.mode === "private") {
      const mid = await sendPrivateReplyToComment(page, args.commentId, text);
      await prisma.botReplyAttempt.update({
        where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: args.commentId } },
        data: { status: "sent", sentMessageId: mid, errorMessage: "sent by the owner via Claude" },
      });
      return { status: "success", applied: true, mode: "private", messageId: mid };
    }
    const replyId = await postCommentReply(page, args.commentId, text);
    await prisma.botReplyAttempt
      .update({
        where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: args.commentId } },
        data: { ...(attempt ? {} : { status: "sent" }), publicReplyId: replyId },
      })
      .catch(() => undefined);
    return { status: "success", applied: true, mode: "public", replyCommentId: replyId };
  } catch (err) {
    if (!attempt) {
      await prisma.botReplyAttempt
        .update({
          where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: args.commentId } },
          data: { status: "failed", errorMessage: `owner reply via Claude failed: ${err instanceof Error ? err.message : String(err)}` },
        })
        .catch(() => undefined);
    }
    throw err;
  }
}

export async function hideCommentTool(args: { commentId: string; hidden: boolean; confirm?: boolean }) {
  const comment = await prisma.comment.findUnique({
    where: { commentId: args.commentId },
    select: { commentId: true, authorName: true, message: true, createdTime: true, postId: true },
  });
  if (!comment) throw new Error(`No synced comment ${args.commentId}. Nothing was changed.`);
  if (!args.confirm) {
    return preview({
      applied: false,
      note: "PREVIEW ONLY. A hidden comment stays visible to its author and their friends, and to no one else.",
      comment,
      hidden: args.hidden,
    });
  }
  await assertWritesEnabled();
  const token = await getPageAccessToken(pageId());
  await graphRequest(args.commentId, { method: "POST", accessToken: token, maxRetries: 0, params: { is_hidden: args.hidden } });
  return { status: "success", applied: true, commentId: args.commentId, hidden: args.hidden };
}

// --- Personal prices --------------------------------------------------------------------------

const SPECIAL_OFFERS_KEY = "bot_special_offers";

type StoredOffer = {
  /** Set by update_special_offers; older entries (written by a script) have only a note. */
  name?: string;
  note?: string;
  sku: string;
  priceGel: number;
  until: string;
  untilLabel?: string;
  conversationIds: string[];
};

async function readOffers(): Promise<StoredOffer[]> {
  const row = await prisma.appSetting.findUnique({ where: { key: SPECIAL_OFFERS_KEY } });
  return Array.isArray(row?.value) ? (row.value as StoredOffer[]) : [];
}

function offerName(offer: StoredOffer, index: number): string {
  return offer.name ?? `offer-${index + 1}`;
}

export async function listSpecialOffersTool() {
  const offers = await readOffers();
  const ids = [...new Set(offers.flatMap((o) => o.conversationIds ?? []))];
  const names = new Map(
    (await prisma.conversation.findMany({ where: { conversationId: { in: ids } }, select: { conversationId: true, participantName: true } })).map(
      (c) => [c.conversationId, c.participantName],
    ),
  );
  const now = Date.now();
  return {
    note:
      "A personal price is quoted and booked by the bot only in the listed chats, until the deadline. Everyone else pays the catalog price.",
    offers: offers.map((offer, index) => ({
      name: offerName(offer, index),
      note: offer.note,
      sku: offer.sku,
      priceGel: offer.priceGel,
      until: offer.until,
      untilLabel: offer.untilLabel,
      active: new Date(offer.until).getTime() > now,
      chats: (offer.conversationIds ?? []).map((id) => ({ conversationId: id, name: names.get(id) ?? null })),
    })),
  };
}

export type UpdateSpecialOffersArgs = {
  upsert?: {
    name: string;
    note?: string;
    sku?: string;
    priceGel?: number;
    until?: string;
    untilLabel?: string;
    conversationIds?: string[];
    addConversationIds?: string[];
    removeConversationIds?: string[];
  };
  remove?: string[];
  removeExpired?: boolean;
  confirm?: boolean;
};

export async function updateSpecialOffersTool(args: UpdateSpecialOffersArgs) {
  if (!args.upsert && !args.remove?.length && !args.removeExpired) {
    throw new Error("Nothing to change: pass upsert, remove or removeExpired. Nothing was changed.");
  }
  const before = await readOffers();
  // Entries are matched by name, or by "offer-N" for older ones; the synthetic name is never stored.
  type Keyed = { key: string; offer: StoredOffer };
  let after: Keyed[] = before.map((offer, index) => ({ key: offerName(offer, index), offer: { ...offer } }));
  const changes: string[] = [];
  const now = Date.now();

  if (args.removeExpired) {
    const kept = after.filter(({ offer }) => new Date(offer.until).getTime() > now);
    if (kept.length !== after.length) changes.push(`removed ${after.length - kept.length} expired`);
    after = kept;
  }
  for (const name of args.remove ?? []) {
    const kept = after.filter(({ key }) => key !== name);
    changes.push(kept.length === after.length ? `"${name}" not found` : `removed "${name}"`);
    after = kept;
  }
  if (args.upsert) {
    const up = args.upsert;
    const existing = after.find(({ key }) => key === up.name)?.offer;
    const next: StoredOffer = existing
      ? { ...existing }
      : { name: up.name, sku: up.sku ?? "", priceGel: up.priceGel ?? NaN, until: up.until ?? "", conversationIds: [] };
    if (up.note !== undefined) next.note = up.note;
    if (up.sku !== undefined) next.sku = up.sku;
    if (up.priceGel !== undefined) next.priceGel = up.priceGel;
    if (up.until !== undefined) next.until = up.until;
    if (up.untilLabel !== undefined) next.untilLabel = up.untilLabel;
    if (up.conversationIds) next.conversationIds = [...new Set(up.conversationIds)];
    if (up.addConversationIds) next.conversationIds = [...new Set([...next.conversationIds, ...up.addConversationIds])];
    if (up.removeConversationIds) next.conversationIds = next.conversationIds.filter((id) => !up.removeConversationIds!.includes(id));

    const product = await prisma.product.findUnique({ where: { sku: next.sku }, select: { sku: true, name: true, salePriceGel: true, isActive: true } });
    if (!product) throw new Error(`No product with sku "${next.sku}" (get_stock lists them). Nothing was changed.`);
    if (!Number.isFinite(next.priceGel) || next.priceGel <= 0) throw new Error("priceGel must be a positive number of lari. Nothing was changed.");
    const untilMs = new Date(next.until).getTime();
    if (Number.isNaN(untilMs) || untilMs <= now) throw new Error("until must be a future ISO date-time, e.g. 2026-11-01T20:00:00Z. Nothing was changed.");
    const known = await prisma.conversation.findMany({ where: { conversationId: { in: next.conversationIds } }, select: { conversationId: true } });
    const unknown = next.conversationIds.filter((id) => !known.some((k) => k.conversationId === id));
    if (unknown.length) throw new Error(`Unknown conversationIds: ${unknown.join(", ")}. Nothing was changed.`);
    if (next.conversationIds.length === 0) throw new Error("A personal price needs at least one chat. Nothing was changed.");
    changes.push(
      `${existing ? "updated" : "added"} "${up.name}": ${product.sku} at ${next.priceGel}₾ (catalog ${String(product.salePriceGel)}₾) for ${next.conversationIds.length} chat(s) until ${next.until}`,
    );
    after = existing
      ? after.map((entry) => (entry.key === up.name ? { key: entry.key, offer: next } : entry))
      : [...after, { key: up.name, offer: next }];
  }
  const afterOffers = after.map(({ offer }) => offer);

  if (!args.confirm) {
    return preview({
      applied: false,
      note: "PREVIEW ONLY: the bot's prices did not change. Call again with confirm:true once the owner approves.",
      changes,
      before,
      after: afterOffers,
    });
  }
  await prisma.appSetting.upsert({
    where: { key: SPECIAL_OFFERS_KEY },
    create: { key: SPECIAL_OFFERS_KEY, value: afterOffers as never },
    update: { value: afterOffers as never },
  });
  return { status: "success", applied: true, changes, offers: afterOffers };
}

// --- Product photos ---------------------------------------------------------------------------

export type ProductPhotosArgs = {
  sku: string;
  action: "list" | "add" | "remove" | "make_primary";
  imageUrl?: string;
  facebookPhotoId?: string;
  imageId?: string;
  confirm?: boolean;
};

async function downloadImage(args: ProductPhotosArgs): Promise<Uint8Array> {
  let url = args.imageUrl;
  if (args.facebookPhotoId) {
    const photo = await graphRequest<{ images?: { source: string; width: number }[] }>(args.facebookPhotoId, { params: { fields: "images" } });
    url = photo.images?.sort((a, b) => b.width - a.width)[0]?.source;
    if (!url) throw new Error(`Facebook photo ${args.facebookPhotoId} has no downloadable image.`);
  }
  if (!url || !/^https:\/\//.test(url)) throw new Error("Pass imageUrl (an https:// link) or facebookPhotoId.");
  // Public internet only: the link may come from text the owner didn't write (see publicFetch.ts).
  const { bytes } = await fetchPublicBytes(url, { maxBytes: MAX_UPLOAD_BYTES });
  return new Uint8Array(bytes);
}

export async function productPhotosTool(args: ProductPhotosArgs) {
  const product = await prisma.product.findUnique({ where: { sku: args.sku }, select: { id: true, sku: true, name: true } });
  if (!product) throw new Error(`No product with sku "${args.sku}" (get_stock lists them).`);
  const images = await listProductImages(product.id);
  const described = images.map((image, index) => ({
    imageId: image.id,
    position: index + 1,
    primary: index === 0,
    url: `${PUBLIC_SITE}${productImageUrl(image.id)}`,
    width: image.width,
    height: image.height,
  }));
  if (args.action === "list") {
    return {
      product: product.sku,
      note: "The bot sends the first (primary) photo with its first price answer and all of them when a customer asks for photos.",
      photos: described,
    };
  }

  if (args.action === "add") {
    if (images.length >= MAX_IMAGES_PER_PRODUCT) throw new Error(`${args.sku} already has ${MAX_IMAGES_PER_PRODUCT} photos, the most allowed. Remove one first.`);
    const bytes = await downloadImage(args);
    const normalized = await normalizeImage(bytes);
    if (!args.confirm) {
      return preview({
        applied: false,
        note: "PREVIEW ONLY: the photo was downloaded and checked but not saved. The bot sends product photos to customers, so make sure it shows exactly this model. Call again with confirm:true.",
        product: product.sku,
        photo: { width: normalized.width, height: normalized.height, sizeBytes: normalized.sizeBytes, position: images.length + 1 },
        current: described,
      });
    }
    const image = await addProductImage(product.id, bytes);
    return { status: "success", applied: true, added: { imageId: image.id, url: `${PUBLIC_SITE}${productImageUrl(image.id)}` }, photos: images.length + 1 };
  }

  const target = images.find((image) => image.id === args.imageId);
  if (!target) throw new Error(`Pass imageId: one of ${images.map((i) => i.id).join(", ") || "(no photos)"}.`);
  if (!args.confirm) {
    return preview({
      applied: false,
      note: "PREVIEW ONLY. Call again with confirm:true.",
      action: args.action,
      photo: described.find((d) => d.imageId === target.id),
    });
  }
  if (args.action === "remove") {
    await deleteProductImage(product.id, target.id);
    return { status: "success", applied: true, removed: target.id, photosLeft: images.length - 1 };
  }
  await makePrimaryImage(product.id, target.id);
  return { status: "success", applied: true, primary: target.id };
}

// --- Page contact details ---------------------------------------------------------------------

export async function updatePageInfoTool(args: { phone?: string; website?: string; about?: string; confirm?: boolean }) {
  const page = pageId();
  const token = await getPageAccessToken(page);
  const current = await graphRequest<Json>(page, { accessToken: token, params: { fields: "name,phone,website,about,emails" } });
  const payload: Record<string, string> = {};
  if (args.phone !== undefined) {
    const digits = args.phone.replace(/\D/g, "");
    if (!digits.endsWith(CURRENT_PHONE)) {
      throw new Error(`TNLU's only phone number is ${CURRENT_PHONE} (owner, 2026-11-03). Nothing was changed.`);
    }
    payload.phone = `+995${CURRENT_PHONE}`;
  }
  if (args.website !== undefined) {
    if (/tnlusecurity\.com/i.test(args.website)) throw new Error("tnlusecurity.com is dead; the site is https://tnlu.duckdns.org/. Nothing was changed.");
    payload.website = args.website;
  }
  if (args.about !== undefined) {
    assertNoStalePhone([args.about]);
    payload.about = args.about;
  }
  if (Object.keys(payload).length === 0) throw new Error("Nothing to change: pass phone, website or about.");
  if (!args.confirm) {
    return preview({
      applied: false,
      note: "PREVIEW ONLY. The Page's details are public, and the bot reads the website from them.",
      before: current,
      after: payload,
    });
  }
  await assertWritesEnabled();
  await graphRequest(page, { method: "POST", accessToken: token, maxRetries: 0, params: payload });
  const readBack = await graphRequest<Json>(page, { accessToken: token, params: { fields: "phone,website,about" } });
  if (payload.website) {
    // The bot links the Page's website; the page sync would only catch up on its next run.
    await prisma.fbPage.update({ where: { pageId: page }, data: { website: payload.website } }).catch(() => undefined);
  }
  return { status: "success", applied: true, before: current, after: readBack };
}

// --- Ads mirror refresh -----------------------------------------------------------------------

const SYNC_BUDGET_MS = 200_000;

/** Refreshes the synced ads data (campaigns, ad sets, ads, last 30 days of results) right now. */
export async function syncAdsNowTool() {
  const running = await prisma.syncRun.findFirst({
    where: { syncType: "ads", status: "running", startedAt: { gte: new Date(Date.now() - 20 * 60_000) } },
    orderBy: { startedAt: "desc" },
  });
  if (running) {
    return { status: "running", note: `An ads sync has been running since ${running.startedAt.toISOString()}; its results appear when it finishes.` };
  }
  const run = await prisma.syncRun.create({ data: { syncType: "ads", status: "running" } });
  const job = syncAds()
    .then(async ({ recordsSynced }) => {
      await prisma.syncRun.update({ where: { id: run.id }, data: { status: "success", finishedAt: new Date(), recordsSynced } });
      return { status: "success" as const, recordsSynced };
    })
    .catch(async (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      await prisma.syncRun.update({ where: { id: run.id }, data: { status: "error", finishedAt: new Date(), errorMessage: message } });
      return { status: "error" as const, error: message };
    });
  const outcome = await Promise.race([job, new Promise<null>((resolve) => setTimeout(() => resolve(null), SYNC_BUDGET_MS))]);
  if (!outcome) return { status: "running", note: "Still syncing after 200 s; it keeps going. get_sync_status shows when it's done." };
  return outcome;
}
