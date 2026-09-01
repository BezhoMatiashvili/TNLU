import { prisma } from "@/lib/db";

const KEYWORDS_KEY = "tnlu_campaign_keywords";
const DEFAULT_KEYWORDS = ["TNLU"];

export async function getCampaignKeywords(): Promise<string[]> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEYWORDS_KEY } });
  const keywords = row?.value as string[] | undefined;
  return keywords && keywords.length > 0 ? keywords : DEFAULT_KEYWORDS;
}

export function matchesKeywords(name: string, keywords: string[]): boolean {
  const lower = name.toLowerCase();
  return keywords.some((keyword) => lower.includes(keyword.toLowerCase()));
}
