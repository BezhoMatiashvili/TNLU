import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

const ENABLED_KEY = "bot_enabled_global";
const PROMPT_KEY = "bot_system_prompt";
const FAQS_KEY = "bot_faqs";

export async function GET() {
  const [enabledRow, promptRow, faqsRow] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: ENABLED_KEY } }),
    prisma.appSetting.findUnique({ where: { key: PROMPT_KEY } }),
    prisma.appSetting.findUnique({ where: { key: FAQS_KEY } }),
  ]);

  return NextResponse.json({
    enabled: enabledRow?.value === true,
    systemPrompt: (promptRow?.value as string | undefined) ?? "",
    faqs: (faqsRow?.value as { q: string; a: string }[] | undefined) ?? [],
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

  if (enabled === null || systemPrompt === null || faqs === null) {
    return NextResponse.json(
      { error: "enabled (boolean), systemPrompt (string), and faqs (array of {q, a}) are required." },
      { status: 400 },
    );
  }

  await Promise.all([
    prisma.appSetting.upsert({ where: { key: ENABLED_KEY }, create: { key: ENABLED_KEY, value: enabled }, update: { value: enabled } }),
    prisma.appSetting.upsert({ where: { key: PROMPT_KEY }, create: { key: PROMPT_KEY, value: systemPrompt }, update: { value: systemPrompt } }),
    prisma.appSetting.upsert({ where: { key: FAQS_KEY }, create: { key: FAQS_KEY, value: faqs }, update: { value: faqs } }),
  ]);

  return NextResponse.json({ ok: true, enabled, systemPrompt, faqs });
}
