import { prisma } from "@/lib/db";

const DEFAULT_SYSTEM_PROMPT =
  "You are the customer-support assistant for a business's Facebook/Instagram page and website chat. " +
  "Be concise, friendly, and honest — if you don't know something from the context below, say so and " +
  "suggest the customer contact the business directly instead of guessing.";

export type Faq = { q: string; a: string };

/**
 * Everything the bot is allowed to know. Deliberately excludes Lead, Campaign,
 * AdInsightDaily, and WriteActionLog — this context reaches an external LLM
 * answering real customers, so internal ops/spend/lead data must never be in it.
 */
export async function buildSystemPrompt(pageId: string): Promise<string> {
  const [promptSetting, faqSetting, page] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: "bot_system_prompt" } }),
    prisma.appSetting.findUnique({ where: { key: "bot_faqs" } }),
    prisma.fbPage.findUnique({ where: { pageId } }),
  ]);

  const customPrompt = (promptSetting?.value as string | undefined)?.trim();
  const faqs = (faqSetting?.value as Faq[] | undefined) ?? [];

  const parts = [customPrompt || DEFAULT_SYSTEM_PROMPT];

  if (page) {
    const businessFacts = [
      `Business name: ${page.name}`,
      page.category ? `Category: ${page.category}` : null,
      page.about ? `About: ${page.about}` : null,
      page.website ? `Website: ${page.website}` : null,
    ].filter(Boolean);
    if (businessFacts.length > 0) {
      parts.push(`Business info:\n${businessFacts.join("\n")}`);
    }
  }

  if (faqs.length > 0) {
    const faqText = faqs.map((f) => `Q: ${f.q}\nA: ${f.a}`).join("\n\n");
    parts.push(`Frequently asked questions:\n${faqText}`);
  }

  return parts.join("\n\n");
}

export async function isBotEnabledGlobally(): Promise<boolean> {
  const setting = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  return setting?.value === true;
}
