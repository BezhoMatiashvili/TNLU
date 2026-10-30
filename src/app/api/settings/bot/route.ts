import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

const ENABLED_KEY = "bot_enabled_global";
const PROMPT_KEY = "bot_system_prompt";
const FAQS_KEY = "bot_faqs";
const COMMENT_ACK_REPLY_KEY = "bot_comment_ack_reply";
// Must equal DEFAULT_COMMENT_ACK_REPLY in lib/bot/reply.ts, the text the bot posts when no row
// exists. Every save sends back what GET showed, so a different fallback here would be stored
// as a real row and switch the bot's public comment replies to it.
const DEFAULT_COMMENT_ACK_REPLY = "მოგწერეთ პირადში 📩";
const GREETINGS_KEY = "bot_greetings";
const MAX_GREETINGS = 5;

export async function GET() {
  const [enabledRow, promptRow, faqsRow, ackRow, greetingsRow] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: ENABLED_KEY } }),
    prisma.appSetting.findUnique({ where: { key: PROMPT_KEY } }),
    prisma.appSetting.findUnique({ where: { key: FAQS_KEY } }),
    prisma.appSetting.findUnique({ where: { key: COMMENT_ACK_REPLY_KEY } }),
    prisma.appSetting.findUnique({ where: { key: GREETINGS_KEY } }),
  ]);

  return NextResponse.json({
    enabled: enabledRow?.value === true,
    systemPrompt: (promptRow?.value as string | undefined) ?? "",
    faqs: (faqsRow?.value as { q: string; a: string }[] | undefined) ?? [],
    commentAckReply: (ackRow?.value as string | undefined) ?? DEFAULT_COMMENT_ACK_REPLY,
    greetings: (greetingsRow?.value as string[] | undefined) ?? [],
  });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const enabled = typeof body.enabled === "boolean" ? body.enabled : null;
  const systemPrompt = typeof body.systemPrompt === "string" ? body.systemPrompt : null;
  const faqs = Array.isArray(body.faqs)
    ? body.faqs.filter(
        (f: unknown): f is { q: string; a: string } =>
          typeof f === "object" && f !== null && typeof (f as { q?: unknown }).q === "string" && typeof (f as { a?: unknown }).a === "string",
      )
    : null;
  const commentAckReply = typeof body.commentAckReply === "string" ? body.commentAckReply : null;
  const greetings = Array.isArray(body.greetings)
    ? body.greetings.filter((g: unknown): g is string => typeof g === "string" && g.trim().length > 0).slice(0, MAX_GREETINGS)
    : null;

  if (enabled === null || systemPrompt === null || faqs === null || commentAckReply === null || greetings === null) {
    return NextResponse.json(
      {
        error:
          "enabled (boolean), systemPrompt (string), faqs (array of {q, a}), commentAckReply (string), and " +
          `greetings (array of up to ${MAX_GREETINGS} strings) are required.`,
      },
      { status: 400 },
    );
  }

  await Promise.all([
    prisma.appSetting.upsert({ where: { key: ENABLED_KEY }, create: { key: ENABLED_KEY, value: enabled }, update: { value: enabled } }),
    prisma.appSetting.upsert({ where: { key: PROMPT_KEY }, create: { key: PROMPT_KEY, value: systemPrompt }, update: { value: systemPrompt } }),
    prisma.appSetting.upsert({ where: { key: FAQS_KEY }, create: { key: FAQS_KEY, value: faqs }, update: { value: faqs } }),
    prisma.appSetting.upsert({
      where: { key: COMMENT_ACK_REPLY_KEY },
      create: { key: COMMENT_ACK_REPLY_KEY, value: commentAckReply },
      update: { value: commentAckReply },
    }),
    prisma.appSetting.upsert({
      where: { key: GREETINGS_KEY },
      create: { key: GREETINGS_KEY, value: greetings },
      update: { value: greetings },
    }),
  ]);

  return NextResponse.json({ ok: true, enabled, systemPrompt, faqs, commentAckReply, greetings });
}
