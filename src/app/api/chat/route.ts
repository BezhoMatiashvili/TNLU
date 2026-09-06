import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { FALLBACK_REPLY_TEXT, replyToWebsiteMessage } from "@/lib/bot/reply";
import { isBotEnabledGlobally } from "@/lib/bot/context";
import type { ChatTurn } from "@/lib/bot/llm";
import { clientIp, createRateLimiter } from "@/lib/rateLimit";
import { listActiveProductsWithImages, productImageUrl } from "@/lib/inventory/images";
import { alreadySentPhotoSkus, isPhotoLabel, photoLabel, planImageSends } from "@/lib/inventory/botTool";
import { isInternalTokenRequest } from "@/lib/auth/apiAuth";

const MAX_MESSAGE_LENGTH = 2000;
const HISTORY_TURNS = 10;

// Single-instance in-memory limiter — acceptable for this app's current
// single-process deployment; would need a shared store (Redis) behind a load balancer.
// Keyed by IP, not the client-supplied sessionId — sessionId is caller-controlled
// (a fresh one is minted per request whenever it's omitted), so keying on it would
// let anyone bypass the limit entirely just by never sending one.
const chatLimiter = createRateLimiter(60_000, 10);

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const requestedSessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : null;
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (!message) {
    return NextResponse.json({ error: "message is required." }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` }, { status: 400 });
  }
  if (chatLimiter.isLimited(clientIp(request))) {
    return NextResponse.json({ error: "Too many messages — please slow down." }, { status: 429 });
  }

  // bot_enabled_global is the kill switch for CUSTOMERS. A caller holding the
  // server-side INTERNAL_API_TOKEN is the operator testing their own widget, and must
  // not have to switch the bot on globally to do it — that same flag also arms the
  // Messenger and comment auto-reply poller, so flipping it for a test opens a window
  // where the scheduler can answer real customers on the live Page.
  const operatorTest = isInternalTokenRequest(request);
  if (!operatorTest && !(await isBotEnabledGlobally())) {
    return NextResponse.json({ error: "Chat is currently offline." }, { status: 503 });
  }

  const pageId = process.env.META_PAGE_ID ?? "website";
  const now = new Date();

  // A sessionId is a bearer token we mint, not an identifier the caller gets
  // to choose: resolve it against the DB and only ever attach history to a
  // conversation we already issued. This prevents a caller from picking an
  // arbitrary sessionId to read or append to someone else's conversation —
  // an unrecognized or omitted sessionId always starts a brand-new one
  // instead of being upserted into existence under the caller's chosen id.
  let conversation = requestedSessionId
    ? await prisma.conversation.findFirst({
        where: { conversationId: `web:${requestedSessionId}`, platform: "website" },
      })
    : null;

  let sessionId: string;
  if (conversation) {
    sessionId = requestedSessionId!;
    conversation = await prisma.conversation.update({
      where: { conversationId: conversation.conversationId },
      data: { updatedTime: now },
    });
  } else {
    sessionId = randomUUID();
    conversation = await prisma.conversation.create({
      data: {
        conversationId: `web:${sessionId}`,
        pageId,
        platform: "website",
        participantPsid: sessionId,
        updatedTime: now,
        botEnabled: true,
        rawJson: {},
      },
    });
  }

  const priorMessages = await prisma.message.findMany({
    where: { conversationId: conversation.conversationId },
    orderBy: { createdTime: "desc" },
    take: HISTORY_TURNS,
  });
  const history: ChatTurn[] = priorMessages
    .reverse()
    .filter((m) => m.messageText && !isPhotoLabel(m.messageText))
    .map((m) => ({ role: m.senderType === "customer" ? "user" : "assistant", content: m.messageText! }));

  await prisma.message.create({
    data: {
      messageId: randomUUID(),
      conversationId: conversation.conversationId,
      senderType: "customer",
      messageText: message,
      createdTime: now,
      rawJson: {},
    },
  });

  try {
    const { text: reply, actions } = await replyToWebsiteMessage(conversation.conversationId, history, message);

    await prisma.message.create({
      data: {
        messageId: randomUUID(),
        conversationId: conversation.conversationId,
        senderId: pageId,
        senderType: "page_bot",
        messageText: reply,
        createdTime: new Date(),
        rawJson: {},
      },
    });

    // Product photos the tools asked for: one Message row per photo (labelled so the
    // history and the don't-resend rule see it) and the URLs the widget renders. Any
    // failure here degrades to a text-only reply — the text is already persisted.
    let images: { url: string; thumbUrl: string; alt: string; productId: string; width: number; height: number }[] = [];
    try {
      const [catalog, alreadySentSkus] = await Promise.all([
        listActiveProductsWithImages(),
        alreadySentPhotoSkus(conversation.conversationId),
      ]);
      const planned = planImageSends(actions, catalog, alreadySentSkus);
      for (const image of planned) {
        await prisma.message.create({
          data: {
            messageId: randomUUID(),
            conversationId: conversation.conversationId,
            senderId: pageId,
            senderType: "page_bot",
            messageText: photoLabel(image.name, image.sku),
            createdTime: new Date(),
            rawJson: { sentByBot: true, productImage: { imageId: image.imageId, productId: image.productId, sku: image.sku } },
          },
        });
      }
      images = planned.map((image) => ({
        url: productImageUrl(image.imageId, "full"),
        thumbUrl: productImageUrl(image.imageId, "thumb"),
        alt: image.name,
        productId: image.productId,
        width: image.width,
        height: image.height,
      }));
    } catch (err) {
      console.error("[chat] product images failed:", err instanceof Error ? err.message : String(err));
      images = [];
    }

    return NextResponse.json({ sessionId, reply, images });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[chat] website reply failed:", detail);

    // A Georgian customer gets a Georgian answer even when the turn failed — the same
    // apology the Messenger path sends (see sendFallbackReply). The old behaviour was a
    // 502 carrying English error text, which the widget renders to someone who may not
    // read English and which tells them nothing about what to do next. 200, not 502:
    // this IS the reply for this turn, and the widget should show it in the thread rather
    // than treat it as a transport failure.
    return NextResponse.json({ sessionId, reply: FALLBACK_REPLY_TEXT, images: [], fallback: true });
  }
}
