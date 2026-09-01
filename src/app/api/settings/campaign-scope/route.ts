import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

const KEY = "tnlu_campaign_keywords";
const PREFIX_KEY = "required_campaign_name_prefix";
const DEFAULT_KEYWORDS = ["TNLU"];
const DEFAULT_PREFIX = "TNLU – ";

export async function GET() {
  const [keywordsRow, prefixRow] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: KEY } }),
    prisma.appSetting.findUnique({ where: { key: PREFIX_KEY } }),
  ]);

  return NextResponse.json({
    keywords: (keywordsRow?.value as string[] | undefined) ?? DEFAULT_KEYWORDS,
    prefix: (prefixRow?.value as string | undefined) ?? DEFAULT_PREFIX,
  });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const keywords = Array.isArray(body.keywords)
    ? body.keywords.filter((k: unknown): k is string => typeof k === "string" && k.trim() !== "")
    : null;
  const prefix = typeof body.prefix === "string" ? body.prefix : null;

  if (!keywords || keywords.length === 0 || !prefix) {
    return NextResponse.json(
      { error: "At least one keyword and a non-empty prefix are required." },
      { status: 400 },
    );
  }

  await Promise.all([
    prisma.appSetting.upsert({
      where: { key: KEY },
      create: { key: KEY, value: keywords },
      update: { value: keywords },
    }),
    prisma.appSetting.upsert({
      where: { key: PREFIX_KEY },
      create: { key: PREFIX_KEY, value: prefix },
      update: { value: prefix },
    }),
  ]);

  return NextResponse.json({ ok: true, keywords, prefix });
}
