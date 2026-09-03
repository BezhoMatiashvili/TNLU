import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

const ENABLED_KEY = "bot_enabled_global";
const PROMPT_KEY = "bot_system_prompt";
const FAQS_KEY = "bot_faqs";
const COMMENT_ACK_REPLY_KEY = "bot_comment_ack_reply";
const DEFAULT_COMMENT_ACK_REPLY = "Sent you a DM 📩";

export async function GET() {
  const [enabledRow, promptRow, faqsRow, ackRow] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: ENABLED_KEY } }),
    prisma.appSetting.findUnique({ where: { key: PROMPT_KEY } }),
    prisma.appSetting.findUnique({ where: { key: FAQS_KEY } }),
    prisma.appSetting.findUnique({ where: { key: COMMENT_ACK_REPLY_KEY } }),
  ]);

  return NextResponse.json({
    enabled: enabledRow?.value === true,
    systemPrompt: (promptRow?.value as string | undefined) ?? "",
    faqs: (faqsRow?.value as { q: string; a: string }[] | undefined) ?? [],
    commentAckReply: (ackRow?.value as string | undefined) ?? DEFAULT_COMMENT_ACK_REPLY,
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

  if (enabled === null || systemPrompt === null || faqs === null || commentAckReply === null) {
    return NextResponse.json(
      {
        error:
          "enabled (boolean), systemPrompt (string), faqs (array of {q, a}), and commentAckReply (string) are required.",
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
  ]);

  return NextResponse.json({ ok: true, enabled, systemPrompt, faqs, commentAckReply });
}
