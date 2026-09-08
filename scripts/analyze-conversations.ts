import "dotenv/config";
import { prisma } from "../src/lib/db";
import { requireEnv } from "../src/lib/meta/client";

// Georgian, cash-on-delivery security-camera business (TNLU Security). No chat
// message ever confirms a payment landed, so "confirmed_order" means the
// customer explicitly committed to buy and gave contact/delivery details — not
// that revenue was collected. The bot itself writes order-language prompts
// ("გსურთ შეკვეთის გაფორმება?"); the page asking is never evidence of a sale,
// only an explicit customer-side commitment is.
const SYSTEM_PROMPT = `You are analyzing one Facebook/Instagram Messenger conversation for a Georgian
security-camera retailer (TNLU Security). Messages are labeled CUSTOMER or PAGE
(PAGE covers both human agents and an automated bot — you cannot tell which).
Some lines are Meta-generated system notices (e.g. "X replied to an ad.",
"X assigned this conversation to Y.") — treat those as context, not dialogue.
Text may be Georgian script, Georgian written in Latin letters ("transliterated",
e.g. "mainteresebs fasi"), or English.

The business is CASH ON DELIVERY — payment happens at the door with the
courier. No chat message ever confirms payment was collected. Do not treat
"confirmed_order" as confirmed revenue; it means the customer explicitly
committed to buy in the chat.

Classify the conversation's outcomeTier:
- "confirmed_order": the CUSTOMER explicitly commits to buying (e.g. says
  yes/ვიყიდი/დავჯავშნი/შევკვეთ or equivalent) AND at least two of {name, phone
  number, delivery address} are present in the conversation (from either side
  giving/confirming them). The PAGE asking for these details or explaining how
  to order is NOT evidence by itself — only an explicit customer commitment
  counts.
- "probable": clear buying intent or strong interest, but no explicit
  commitment, or commitment without contact details.
- "inquiry": customer asked questions, compared prices/models, browsed, no
  purchase signal either way.
- "no_interest": explicit decline, spam, or a bare ad-click/greeting with no
  real engagement.

Also extract demand signals regardless of tier: what the customer was looking
for, any objections raised (price, delivery time, distrust, etc.), and
anything the customer explicitly wanted that the page could not satisfy or
that caused hesitation (e.g. wanted an indoor camera, wanted no monthly SIM
cost, wanted installation service, wanted a cheaper price, wanted faster
delivery, wanted a warranty).

Also extract, only when actually present in the chat:
- deliveryAddress: the address as given, even if partial (e.g. just a city or
  district) — null if never mentioned. Do not invent or complete an address.
- ageRange: your best guess at the customer's age bracket from writing style
  and content cues (formality vs slang, mentions of kids/school/work/
  retirement/pension, etc.). This is a guess, not a fact — answer "unknown"
  whenever there is no real signal rather than defaulting to a middle bracket.

Respond with ONLY a single JSON object, no markdown fences, matching exactly:
{
  "outcomeTier": "confirmed_order" | "probable" | "inquiry" | "no_interest",
  "productModel": string | null,   // normalized: e.g. "Solar-panel 4G PTZ camera", "WiFi indoor camera", "Car dash camera/registrator", "4G camera w/ UPS", "generic/unspecified camera"
  "productRaw": string | null,     // the phrase actually used in the chat for the product, if any
  "priceGel": number | null,       // agreed or last-quoted price in GEL
  "quantity": number | null,
  "customerName": string | null,
  "customerPhone": string | null,
  "hasAddress": boolean,
  "deliveryAddress": string | null,
  "ageRange": "18-25" | "26-40" | "41-60" | "60+" | "unknown",
  "demandSummary": string,         // 1-2 sentences: what this customer wanted/needed
  "unmetNeeds": string[],          // things requested/hesitated over that weren't satisfied; [] if none
  "objections": string[],          // price/delivery/trust objections raised; [] if none
  "evidenceQuote": string | null,  // short verbatim quote supporting the tier (esp. for confirmed_order/probable)
  "confidence": number             // 0-1, your confidence in outcomeTier
}`;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.SALES_ANALYSIS_MODEL || "google/gemini-2.5-flash-lite";
const CONCURRENCY = 10;
const EXCLUDE_RECENT_DAYS = 5;

type Verdict = {
  outcomeTier: "confirmed_order" | "probable" | "inquiry" | "no_interest";
  productModel: string | null;
  productRaw: string | null;
  priceGel: number | null;
  quantity: number | null;
  customerName: string | null;
  customerPhone: string | null;
  hasAddress: boolean;
  deliveryAddress: string | null;
  ageRange: "18-25" | "26-40" | "41-60" | "60+" | "unknown";
  demandSummary: string;
  unmetNeeds: string[];
  objections: string[];
  evidenceQuote: string | null;
  confidence: number;
};

function buildTranscript(messages: { senderType: string; messageText: string | null }[]): string {
  return messages
    .filter((m) => m.messageText && m.messageText.trim().length > 0)
    .map((m) => {
      const label = m.senderType === "customer" ? "CUSTOMER" : "PAGE";
      return `${label}: ${m.messageText!.trim()}`;
    })
    .join("\n");
}

async function callOpenRouter(transcript: string, apiKey: string): Promise<Response> {
  return fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: transcript || "(empty conversation)" },
      ],
    }),
  });
}

async function classify(transcript: string, apiKey: string): Promise<Verdict> {
  let response = await callOpenRouter(transcript, apiKey);
  if (response.status === 429) {
    await new Promise((r) => setTimeout(r, 5000));
    response = await callOpenRouter(transcript, apiKey);
  }

  const json = (await response.json().catch(() => null)) as
    | { choices?: { message?: { content?: string } }[]; error?: { message?: string } }
    | null;

  if (!response.ok || !json || json.error) {
    throw new Error(json?.error?.message ?? `HTTP ${response.status}`);
  }
  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("empty LLM response");

  const cleaned = content.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim();
  return JSON.parse(cleaned) as Verdict;
}

async function processConversation(conv: {
  conversationId: string;
  messages: { messageId: string; senderType: string; messageText: string | null }[];
}, apiKey: string, stats: { done: number; failed: number; total: number }) {
  const transcript = buildTranscript(conv.messages);

  let verdict: Verdict;
  try {
    verdict = await classify(transcript, apiKey);
  } catch (err) {
    try {
      verdict = await classify(transcript, apiKey);
    } catch (err2) {
      stats.failed += 1;
      console.error(`FAILED ${conv.conversationId}: ${(err2 as Error).message}`);
      return;
    }
  }

  const evidenceMessageIds = conv.messages
    .filter((m) => verdict.evidenceQuote && m.messageText?.includes(verdict.evidenceQuote.slice(0, 30)))
    .map((m) => m.messageId);

  await prisma.conversationAnalysis.upsert({
    where: { conversationId: conv.conversationId },
    create: {
      conversationId: conv.conversationId,
      outcomeTier: verdict.outcomeTier,
      productModel: verdict.productModel,
      productRaw: verdict.productRaw,
      priceGel: verdict.priceGel ?? null,
      quantity: verdict.quantity ?? null,
      customerName: verdict.customerName,
      customerPhone: verdict.customerPhone,
      hasAddress: verdict.hasAddress ?? false,
      deliveryAddress: verdict.deliveryAddress ?? null,
      ageRange: verdict.ageRange ?? "unknown",
      demandSummary: verdict.demandSummary,
      unmetNeedsJson: verdict.unmetNeeds ?? [],
      objectionsJson: verdict.objections ?? [],
      evidenceQuote: verdict.evidenceQuote,
      evidenceMessageIds,
      confidence: verdict.confidence ?? null,
      modelUsed: MODEL,
      rawVerdict: verdict as unknown as object,
    },
    update: {
      outcomeTier: verdict.outcomeTier,
      productModel: verdict.productModel,
      productRaw: verdict.productRaw,
      priceGel: verdict.priceGel ?? null,
      quantity: verdict.quantity ?? null,
      customerName: verdict.customerName,
      customerPhone: verdict.customerPhone,
      hasAddress: verdict.hasAddress ?? false,
      deliveryAddress: verdict.deliveryAddress ?? null,
      ageRange: verdict.ageRange ?? "unknown",
      demandSummary: verdict.demandSummary,
      unmetNeedsJson: verdict.unmetNeeds ?? [],
      objectionsJson: verdict.objections ?? [],
      evidenceQuote: verdict.evidenceQuote,
      evidenceMessageIds,
      confidence: verdict.confidence ?? null,
      modelUsed: MODEL,
      rawVerdict: verdict as unknown as object,
      analyzedAt: new Date(),
    },
  });

  stats.done += 1;
  if (stats.done % 100 === 0) {
    console.log(`progress: ${stats.done + stats.failed}/${stats.total} (failed: ${stats.failed})`);
  }
}

async function main() {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const onlyMissing = process.argv.includes("--only-missing");
  const includeRecent = process.argv.includes("--include-recent");
  const sinceDaysArg = process.argv.find((a) => a.startsWith("--since-days="));
  const sinceDays = sinceDaysArg ? Number(sinceDaysArg.split("=")[1]) : EXCLUDE_RECENT_DAYS;

  const already = onlyMissing
    ? new Set((await prisma.conversationAnalysis.findMany({ select: { conversationId: true } })).map((r) => r.conversationId))
    : new Set<string>();

  const cutoff = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
  const conversations = await prisma.conversation.findMany({
    where: includeRecent ? {} : { updatedTime: { lt: cutoff } },
    select: {
      conversationId: true,
      messages: {
        select: { messageId: true, senderType: true, messageText: true },
        orderBy: { createdTime: "asc" },
      },
    },
  });

  let toProcess = conversations.filter((c) => !already.has(c.conversationId));
  const idsArg = process.argv.find((a) => a.startsWith("--ids="));
  if (idsArg) {
    const ids = new Set(idsArg.split("=")[1].split(","));
    toProcess = toProcess.filter((c) => ids.has(c.conversationId));
  }
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  if (limitArg) toProcess = toProcess.slice(0, Number(limitArg.split("=")[1]));
  console.log(
    `analyzing ${toProcess.length} conversations (model: ${MODEL}, concurrency: ${CONCURRENCY}, ` +
      `excluding last ${includeRecent ? 0 : sinceDays} days)`,
  );

  const stats = { done: 0, failed: 0, total: toProcess.length };
  let idx = 0;

  async function worker() {
    while (idx < toProcess.length) {
      const conv = toProcess[idx++];
      await processConversation(conv, apiKey, stats);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  console.log(`done. succeeded: ${stats.done}, failed: ${stats.failed}`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
