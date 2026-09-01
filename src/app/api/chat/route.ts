import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { replyToWebsiteMessage } from "@/lib/bot/reply";
import { isBotEnabledGlobally } from "@/lib/bot/context";
import type { ChatTurn } from "@/lib/bot/llm";

const MAX_MESSAGE_LENGTH = 2000;
const HISTORY_TURNS = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 10;

// Single-instance in-memory limiter — acceptable for this app's current
// single-process deployment; would need a shared store (Redis) behind a load balancer.
// Keyed by IP, not the client-supplied sessionId — sessionId is caller-controlled
// (a fresh one is minted per request whenever it's omitted), so keying on it would
// let anyone bypass the limit entirely just by never sending one.
const requestLog = new Map<string, number[]>();

function clientIp(request: NextRequest): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  for (const [k, timestamps] of requestLog) {
    if (timestamps.every((t) => now - t >= RATE_LIMIT_WINDOW_MS)) requestLog.delete(k);
  }
  const timestamps = (requestLog.get(key) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  timestamps.push(now);
  requestLog.set(key, timestamps);
  return timestamps.length > RATE_LIMIT_MAX_REQUESTS;
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const sessionId = typeof body.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : randomUUID();
  const message = typeof body.message === "string" ? body.message.trim() : "";

  if (!message) {
    return NextResponse.json({ error: "message is required." }, { status: 400 });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json({ error: `message must be ${MAX_MESSAGE_LENGTH} characters or fewer.` }, { status: 400 });
  }
  if (isRateLimited(clientIp(request))) {
    return NextResponse.json({ error: "Too many messages — please slow down." }, { status: 429 });
  }

  if (!(await isBotEnabledGlobally())) {
    return NextResponse.json({ error: "Chat is currently offline." }, { status: 503 });
  }

  const conversationId = `web:${sessionId}`;
  const pageId = process.env.META_PAGE_ID ?? "website";
  const now = new Date();

  const conversation = await prisma.conversation.upsert({
    where: { conversationId },
    create: {
      conversationId,
      pageId,
      platform: "website",
      participantPsid: sessionId,
      updatedTime: now,
      botEnabled: true,
      rawJson: {},
    },
    update: { updatedTime: now },
  });

  const priorMessages = await prisma.message.findMany({
    where: { conversationId },
    orderBy: { createdTime: "desc" },
    take: HISTORY_TURNS,
  });
  const history: ChatTurn[] = priorMessages
    .reverse()
    .filter((m) => m.messageText)
    .map((m) => ({ role: m.senderType === "customer" ? "user" : "assistant", content: m.messageText! }));

  await prisma.message.create({
    data: {
      messageId: randomUUID(),
      conversationId,
      senderType: "customer",
      messageText: message,
      createdTime: now,
      rawJson: {},
    },
  });

  try {
    const reply = await replyToWebsiteMessage(conversation.conversationId, history, message);

    await prisma.message.create({
      data: {
        messageId: randomUUID(),
        conversationId,
        senderId: pageId,
        senderType: "page_bot",
        messageText: reply,
        createdTime: new Date(),
        rawJson: {},
      },
    });

    return NextResponse.json({ sessionId, reply });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[chat] website reply failed:", message);
    return NextResponse.json({ error: "Sorry, something went wrong. Please try again." }, { status: 502 });
  }
}
