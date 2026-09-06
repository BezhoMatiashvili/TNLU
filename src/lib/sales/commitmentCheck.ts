import { requireEnv } from "@/lib/meta/client";
import { listActiveProducts } from "@/lib/sales/catalog";
import { getOpenOrderForConversation, recordOrder, type RecordOrderResult } from "@/lib/sales/orders";
import { prisma } from "@/lib/db";
import type { ChatTurn } from "@/lib/bot/llm";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const SAFETY_NET_SETTING = "bot_sale_safety_net";

/**
 * The safety net behind the record_order tool.
 *
 * Tool calling is probabilistic, and the failure it produces is the expensive kind:
 * observed live on google/gemini-2.5-flash-lite, the bot answered a real commitment with
 * "I've recorded your order for one WiFi indoor camera for 150 GEL" and called no tool at
 * all. The customer is told they have bought a camera, the business has no order, and
 * nothing anywhere reveals the discrepancy until someone never gets a delivery.
 *
 * So after every turn where the model did NOT book, a second, deliberately narrow pass
 * re-reads the conversation and asks one question — did this customer actually commit?
 * It uses the same test as scripts/analyze-conversations.ts, tuned against this
 * business's own 2,374 conversations. It only ever creates an order that the tool path
 * should have created; recordOrder's one-open-order-per-conversation rule means a
 * double-book is impossible even if both paths fire.
 *
 * Cost is one extra cheap JSON call per unbooked inbound message. Turn it off by setting
 * the app_setting `bot_sale_safety_net` to false — the tool path keeps working, it just
 * stops being checked.
 */
type Verdict = {
  committed: boolean;
  sku: string | null;
  quantity: number | null;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  evidenceQuote: string | null;
  confidence: number;
};

function buildPrompt(skus: string[]): string {
  return `You are auditing ONE conversation from a Georgian security-camera retailer (cash on
delivery). Messages are labelled CUSTOMER or PAGE. PAGE is the shop (a human or a bot).
Text may be Georgian script, Georgian in Latin letters ("vikidi"), or English.

Decide ONE thing: has the CUSTOMER explicitly committed to buying?

committed = true ONLY when BOTH hold:
(1) the CUSTOMER explicitly commits — ვიყიდი / დავჯავშნი / შევუკვეთავ / "vikidi" /
    "yes, I'll take it" / "send it". Asking a price, comparing models, "I'll think
    about it", or silence is NOT a commitment.
(2) at least TWO of: customer name, phone number, delivery address appear in the
    conversation.
The PAGE asking for details, offering to order, or even SAYING it has recorded an order
is NEVER evidence — only the customer's own words count. When unsure, answer false.

Valid skus (choose the one the customer is buying, or null): ${skus.join(", ")}

Respond with ONLY this JSON object, no markdown:
{"committed": boolean, "sku": string|null, "quantity": number|null, "customerName": string|null,
 "customerPhone": string|null, "deliveryAddress": string|null, "evidenceQuote": string|null,
 "confidence": number}`;
}

function buildTranscript(history: ChatTurn[], userMessage: string, botReply: string): string {
  const lines = history.map((turn) => `${turn.role === "user" ? "CUSTOMER" : "PAGE"}: ${turn.content}`);
  lines.push(`CUSTOMER: ${userMessage}`);
  lines.push(`PAGE: ${botReply}`);
  return lines.join("\n");
}

export async function isSafetyNetEnabled(): Promise<boolean> {
  const setting = await prisma.appSetting.findUnique({ where: { key: SAFETY_NET_SETTING } });
  return setting?.value !== false; // on unless explicitly turned off
}

async function classify(transcript: string, skus: string[]): Promise<Verdict | null> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const model = process.env.SALES_ANALYSIS_MODEL || process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite";

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildPrompt(skus) },
        { role: "user", content: transcript },
      ],
    }),
  });

  const json = (await response.json().catch(() => null)) as
    | { choices?: { message?: { content?: string } }[]; error?: { message?: string } }
    | null;
  if (!response.ok || !json || json.error) return null;

  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) return null;

  try {
    const cleaned = content.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim();
    return JSON.parse(cleaned) as Verdict;
  } catch {
    return null;
  }
}

/**
 * Book the sale the model failed to book, if there really was one. Returns null when the
 * customer had not committed — which is the overwhelmingly common case and the one this
 * has to get right, since a false positive books stock for someone who never bought.
 */
export async function recordSaleIfMissed(args: {
  conversationId: string;
  channel: string;
  history: ChatTurn[];
  userMessage: string;
  botReply: string;
}): Promise<RecordOrderResult | null> {
  const products = await listActiveProducts();
  if (products.length === 0) return null;

  // What is already booked decides what this pass may do, and it must be read BEFORE
  // classifying. The commitment stays in the transcript forever, so on every later
  // message ("thanks", "when will it arrive?") the classifier keeps answering
  // committed: true — correctly. Acting on that naively is the trap: recordOrder takes
  // its items as the COMPLETE basket, and this pass can only ever name one product and
  // usually no quantity, so re-booking would quietly shrink a 2-unit order to 1 and
  // hand the difference back to stock, over and over, one message at a time.
  //
  // "Everything needed" deliberately means phone AND address, not those plus a name. A
  // Messenger customer's name lives in the thread metadata, not in anything they type, so
  // the classifier reads it back as null on essentially every real order — and requiring a
  // name here left the guard permanently unable to fire. Observed live on order #23: the
  // pass re-ran on the very next message 15 seconds later, and would have re-run on every
  // "thanks" and "when will it arrive?" after that, forever, each time paying for a
  // classify call and re-writing the order's notes and rawToolCall over the original
  // booking evidence. Phone plus address is what a courier actually needs; a missing name
  // is not worth an unbounded loop.
  const openOrder = await getOpenOrderForConversation(args.conversationId);
  if (openOrder?.customerPhone && openOrder.deliveryAddress) {
    return null; // already booked with everything needed — nothing to add, and no LLM call needed
  }

  const verdict = await classify(
    buildTranscript(args.history, args.userMessage, args.botReply),
    products.map((p) => p.sku),
  );
  if (!verdict?.committed) return null;

  const product = products.find((p) => p.sku.toLowerCase() === (verdict.sku ?? "").toLowerCase());
  if (!openOrder && !product) return null;

  // The model is asked for the rule and can still get it wrong, so the two-detail
  // requirement is re-checked here in code rather than trusted from the verdict.
  const details = [verdict.customerName, verdict.customerPhone, verdict.deliveryAddress].filter(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
  if (details.length < 2) return null;

  // Never book what the shop cannot deliver. recordOrder would refuse this anyway, but
  // stopping here keeps a routine, expected outcome ("customer wanted the one thing we
  // don't have") out of catchMissedSale's error log, and turns it into the one line the
  // owner can actually act on — a real customer, with a phone number, who wanted a camera
  // that was not there. Checked after the two-detail gate so only a genuinely bookable
  // commitment is ever reported as lost. Observed live (order #23, 06 Sep): this pass
  // booked a camera at stock 0 in the very same turn whose reply told the customer it was
  // out of stock — the reply and the database contradicting each other is the failure this
  // whole module exists to prevent, not to cause.
  if (!openOrder && product && product.stockQty <= 0) {
    console.warn(
      `[sales] lost sale: customer committed to ${product.sku} but it is out of stock ` +
        `(conversation ${args.conversationId}, phone ${verdict.customerPhone ?? "not given"}) — ` +
        "no order booked",
    );
    return null;
  }

  const quantity = Number.isInteger(verdict.quantity) && (verdict.quantity ?? 0) > 0 ? verdict.quantity! : 1;

  // An existing order's basket is re-stated verbatim, never re-derived: this pass exists
  // to fill in the customer details the tool path missed, not to revise what was bought.
  // Restating it unchanged makes the stock delta exactly zero. Only when nothing is
  // booked yet does the classifier's own reading of the product decide the basket.
  const items = openOrder
    ? openOrder.items.map((item) => ({ sku: item.product.sku, quantity: item.quantity }))
    : [{ sku: product!.sku, quantity }];

  const result = await recordOrder({
    items,
    conversationId: args.conversationId,
    channel: args.channel,
    source: "bot-safety-net",
    actor: "bot-safety-net",
    customerName: verdict.customerName,
    customerPhone: verdict.customerPhone,
    deliveryAddress: verdict.deliveryAddress,
    evidenceQuote: verdict.evidenceQuote,
    notes: openOrder
      ? "Details completed by the safety net — the assistant collected them without calling record_order."
      : "Booked by the safety net — the assistant confirmed a sale in chat without calling record_order.",
    rawToolCall: verdict as unknown,
  });

  console.warn(
    `[sales] safety net ${openOrder ? "completed" : "booked"} order #${result.orderNumber} ` +
      `(${items.map((i) => `${i.sku} x${i.quantity}`).join(", ")}) for ${args.conversationId} — ` +
      "the model did not call record_order",
  );
  return result;
}
