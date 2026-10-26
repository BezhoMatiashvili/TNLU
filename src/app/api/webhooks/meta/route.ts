import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import { requireEnv } from "@/lib/meta/client";
import { verifyWebhookSignature, type WebhookPayload } from "@/lib/meta/webhook";
import { safeCompare } from "@/lib/auth/timingSafeEqual";
import { assertStrongSecret } from "@/lib/auth/secretGuard";
import { handleMessengerEvent, handleFeedCommentEvent } from "@/lib/bot/webhookInbox";

export const runtime = "nodejs";

// This route is unauthenticated by design — Meta calls it directly with no session
// cookie (see the PUBLIC_PATHS carve-out in src/proxy.ts) — so its own security is
// entirely the GET verify-token check and the POST signature check below, not the
// dashboard's cookie gate.

/** Meta's one-time GET verification handshake when this URL is (re-)registered in the App Dashboard. */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  const verifyToken = assertStrongSecret("META_WEBHOOK_VERIFY_TOKEN", process.env.META_WEBHOOK_VERIFY_TOKEN);
  if (mode === "subscribe" && token && challenge && safeCompare(token, verifyToken)) {
    return new NextResponse(challenge, { status: 200 });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

/**
 * Meta's push delivery for new messages and comments — this is what makes the bot
 * reply within seconds instead of waiting on the next 60s poll tick.
 *
 * Must ack fast: Meta retries (and can eventually disable the subscription) if this
 * is slow, but generating a reply is an LLM turn that can easily take 10-30s. So the
 * actual work runs in `after()`, scheduled once the 200 below is already on the wire.
 * Every event handled here is independently idempotent via BotReplyAttempt's unique
 * constraint, so a Meta retry of the same delivery is harmless — just wasted work.
 */
export async function POST(request: NextRequest) {
  const raw = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  // Two Meta apps can be subscribed to the Page: the original one, and "TNLU Assistant" in
  // the verified portfolio, which carries the bot's sends (see getMessengerPageAccessToken).
  // Each signs with its own secret. While both are subscribed every event arrives twice,
  // which is safe: Message rows upsert on Meta's mid, and replies dedupe on BotReplyAttempt.
  const secrets = [
    { app: "original", secret: requireEnv("META_APP_SECRET") },
    ...(process.env.META_MESSENGER_APP_SECRET
      ? [{ app: "messenger", secret: process.env.META_MESSENGER_APP_SECRET }]
      : []),
  ];
  const verifiedBy = secrets.find((s) => verifyWebhookSignature(raw, signature, s.secret))?.app;
  if (!verifiedBy) {
    return new NextResponse("Invalid signature", { status: 401 });
  }

  let payload: WebhookPayload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new NextResponse("Bad JSON", { status: 400 });
  }

  // Which app delivered what, so a cut-over can be confirmed from the logs: a customer's
  // message showing up as "messenger" is the proof the new app receives live traffic.
  const messaging = (payload.entry ?? []).reduce((n, e) => n + (e.messaging?.length ?? 0), 0);
  const changes = (payload.entry ?? []).reduce((n, e) => n + (e.changes?.length ?? 0), 0);
  console.info(`[webhook] ${verifiedBy} app: ${messaging} messaging, ${changes} changes`);

  after(() => processPayload(payload).catch((err) => console.error("[webhook] processing failed:", err)));

  return new NextResponse("EVENT_RECEIVED", { status: 200 });
}

async function processPayload(payload: WebhookPayload): Promise<void> {
  for (const entry of payload.entry ?? []) {
    const pageId = entry.id;
    if (!pageId) continue;

    for (const event of entry.messaging ?? []) {
      await handleMessengerEvent(pageId, event).catch((err) =>
        console.error("[webhook] messaging event failed:", err),
      );
    }

    for (const change of entry.changes ?? []) {
      if (change.field !== "feed" || !change.value) continue;
      await handleFeedCommentEvent(pageId, change.value).catch((err) =>
        console.error("[webhook] feed change failed:", err),
      );
    }
  }
}
