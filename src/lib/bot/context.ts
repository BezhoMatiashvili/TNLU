import { prisma } from "@/lib/db";
import { formatCatalogForPrompt, listActiveProducts } from "@/lib/sales/catalog";
import { getOpenOrderForConversation } from "@/lib/sales/orders";
import { SALE_COMMITMENT_RULE } from "@/lib/bot/tools";

const DEFAULT_SYSTEM_PROMPT =
  "You are the customer-support assistant for a business's Facebook/Instagram page and website chat. " +
  "Be concise, friendly, and honest — if you don't know something from the context below, say so and " +
  "suggest the customer contact the business directly instead of guessing.";

export type Faq = { q: string; a: string };

/** "ka" Georgian, "en" English — chosen per message by detectReplyLanguage in lib/bot/reply.ts. */
export type ReplyLanguage = "ka" | "en";

export type SystemPromptOptions = {
  /**
   * Include the live catalog and the selling rules. On for channels where the bot can
   * actually take an order (Messenger, website widget); off for comment replies, which
   * are public and have no thread to hold a customer's phone number or address.
   */
  sales?: boolean;
  /**
   * Include the live catalog WITHOUT the selling rules or any order-taking tools. The comment
   * path has no tools at all — not even check_stock — yet "ფასი?" is by far the most common
   * comment on this page, so without this the bot can only refuse to answer the one question
   * it is actually asked. `sales` already implies the catalog; this is its read-only half.
   */
  catalog?: boolean;
  /**
   * This reply is the only message the bot will ever send to this customer. True for comment
   * private replies: Meta allows exactly one per comment, and anything the customer sends back
   * arrives as a PSID-targeted thread this app cannot answer while pages_messaging is on
   * Standard Access.
   */
  singleShot?: boolean;
  /** Thread whose already-recorded order the bot should be reminded of. */
  conversationId?: string | null;
  /** Skus that have photos available to send — supplied by the product-image workstream. */
  skusWithPhotos?: string[];
  /**
   * The language to answer in. Georgian unless the customer clearly wrote English; the call
   * site validates the reply against this same choice, so the two cannot disagree.
   */
  replyLanguage?: ReplyLanguage;
};

/**
 * Everything the bot is allowed to know. Deliberately excludes Lead, Campaign,
 * AdInsightDaily, and WriteActionLog — this context reaches an external LLM
 * answering real customers, so internal ops/spend/lead data must never be in it.
 * The catalog is included, but only its customer-facing side: name, price, whether it
 * is in stock. Unit cost and margin stay out for the same reason.
 */
export async function buildSystemPrompt(
  pageId: string,
  options: SystemPromptOptions = {},
): Promise<string> {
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

  if (options.sales || options.catalog) {
    const products = await listActiveProducts();
    parts.push(formatCatalogForPrompt(products, { skusWithPhotos: options.skusWithPhotos }));
  }

  if (options.sales) {
    parts.push(sellingRules());

    // Telling the bot what it has already booked is what stops a second order for the
    // same customer: the tool layer would merge the duplicate anyway, but a bot that
    // knows it already has the sale asks for the missing address instead of re-selling
    // the camera from scratch.
    if (options.conversationId) {
      const openOrder = await getOpenOrderForConversation(options.conversationId);
      if (openOrder) {
        const lines = openOrder.items
          .map((item) => `${item.quantity} x ${item.product.name} {sku: ${item.product.sku}}`)
          .join(", ");
        const missing = [
          openOrder.customerName ? null : "name",
          openOrder.customerPhone ? null : "phone",
          openOrder.deliveryAddress ? null : "address",
        ].filter(Boolean);
        parts.push(
          [
            `An order is ALREADY RECORDED for this customer: order #${openOrder.orderNumber} — ${lines}` +
              ` — total ${Number(openOrder.totalGel)} GEL.`,
            missing.length > 0
              ? `Still missing: ${missing.join(", ")}. Ask for it, then call record_order again with the same items.`
              : "It has every detail needed. Do not record it again; just confirm and answer questions.",
          ].join(" "),
        );
      }
    }
  }

  // Unconditional — unlike sellingRules(), this must reach every reply path, including
  // comment replies (options.sales is always false there, and there are no tools on that
  // call at all). Every call site validates its reply's language (validateSalesReply with
  // the same replyLanguage), so every call site must actually be told which language to write
  // in and not to narrate; otherwise a reply is graded against a rule the model was never
  // given, which just burns the retry budget.
  parts.push(languageRules(options.replyLanguage ?? "ka"));

  // Unconditional for the same reason as languageRules(): every channel is read on a phone,
  // and the operator's own prompt saying "keep messages short" was not enough on its own —
  // see replyStyleRules.
  parts.push(replyStyleRules({ singleShot: options.singleShot ?? false }));

  // Last, so it sits closest to the reply itself: this is the only rule that changes what
  // counts as a COMPLETE answer, and it has to outrank the conversational habits above it.
  if (options.singleShot) parts.push(singleShotRules());

  return parts.join("\n\n");
}

/**
 * The comment path gets exactly one message, ever. Meta allows one Private Reply per comment,
 * and if the customer writes back, answering them is a PSID-targeted send — which this app
 * cannot make until pages_messaging clears App Review (Meta error 10, verified 2026-09-22).
 * So the ordinary DM habits are actively harmful here: a reply that opens a conversation
 * instead of finishing one leaves the customer waiting for a second message that can never
 * arrive, which is worse than the silence it replaced.
 */
function singleShotRules(): string {
  return [
    "ONE MESSAGE ONLY:",
    "This is a private reply to a public comment, and it is the ONLY message you can send. There",
    "is no second turn and you will never see what the customer writes back, so anything you leave",
    "out is lost for good.",
    "",
    "Answer the question fully in this one message — the real price, whether it is in stock, and",
    "the delivery terms, whichever of those were asked. Take prices ONLY from the IN STOCK section",
    "of the catalog above. If the product they asked about is listed under OUT OF STOCK, say so",
    "plainly instead of quoting its price. If it is not obvious which of the products above they",
    "mean, answer for the one the post is most likely about rather than asking them to narrow it",
    "down — a clarifying question is a dead end on this channel.",
    "",
    "That rule is about choosing BETWEEN the products above. It never licenses inventing one. If",
    "they are asking about something that is not in the catalog above at all, do not guess a price",
    "for it: say plainly that you cannot confirm that model here, and ask for their name and phone",
    "number so a colleague can call them with it.",
    "",
    "Never ask a question you need an answer to. Never say you are going to check something, and",
    "never promise to write again — you cannot.",
    "",
    "Finish with the one step the customer can take on their own: ask them to send their name,",
    "phone number and how many they want in this chat, so a colleague can call them back and",
    "arrange delivery.",
  ].join("\n");
}

/**
 * How to behave as a salesperson for this specific business. The cash-on-delivery
 * framing is not a detail: nothing in a chat ever confirms money changed hands, so
 * "recorded" here means "the customer committed and a courier will collect cash",
 * never "paid".
 */
function sellingRules(): string {
  return [
    "SELLING:",
    "This business is CASH ON DELIVERY — the customer pays the courier at the door. Never ask for",
    "card details, prepayment, or a bank transfer.",
    "",
    "Use check_stock before quoting any price or promising any product, and quote only what it",
    "returns. A price may only ever come from the IN STOCK section of the catalog above or a fresh",
    "check_stock call — never from memory of something listed as OUT OF STOCK, and never from",
    "something you or the customer said earlier in this same conversation. Stock changes constantly,",
    "even within one conversation, so an earlier message — including your own — proves nothing about",
    "right now; re-check every time before stating a price. Never invent a product, a price, a",
    "discount, or a delivery date.",
    "",
    "The moment the customer states how many units they want, call check_stock again for that",
    "product with quantity set to that number, BEFORE asking for their name, phone, or delivery",
    "address and before promising you can fulfil it. If it comes back with",
    "sufficientForQuantity: false, do not collect their contact details for that amount: tell them",
    "honestly that you can't provide that many right now — without ever stating how many you",
    "actually have — and either offer to sell what you can or offer to take a phone number so a",
    "colleague can call when more arrives. If the customer asks directly how many are in stock,",
    "never say you cannot check — you always can. Just never state the number: ask how many they",
    "want and answer with check_stock whether that amount works.",
    "",
    SALE_COMMITMENT_RULE,
    "",
    "When the customer does commit, call record_order — do not just say 'noted'. An order that is",
    "only in the chat and not in the database does not exist, and the stock it needs is still being",
    "offered to everyone else.",
    "",
    "Before replying, silently retrieve whatever you need via your tools first — never tell the",
    "customer you are about to check, look up, or verify something.",
  ].join("\n");
}

/**
 * Reply-language and no-narration rules. Applied to every reply path (see the
 * unconditional push in buildSystemPrompt above), because every path — sales-enabled
 * or not — validates its output's language (isGeorgianReply, or isEnglishReply when the
 * customer wrote English). Kept tool-agnostic (unlike the
 * narration line in sellingRules()) since a comment-DM reply has no tools at all.
 */
function languageRules(language: ReplyLanguage): string {
  const languageLines =
    language === "en"
      ? [
          "The customer wrote in English, so reply in English. Keep replies short — this is a chat,",
          "not a brochure.",
        ]
      : [
          "Reply in Georgian (Georgian script) — also when the customer writes Georgian in Latin",
          "letters. Never reply in Latin-letter Georgian. Keep replies short — this is a chat, not a",
          "brochure.",
        ];
  return [
    ...languageLines,
    "",
    "Never narrate what you are about to do. Never say things like 'let me check', 'one moment', or",
    "mention any internal tool, system, or process by name — just give the real, final answer in one",
    "message.",
    "",
    // Stated once here rather than tagged onto individual turns. In this business's history
    // 60% of all page messages were typed by a person and only a handful by the bot, so a
    // per-turn "[human]" marker would sit on nearly every assistant turn — and the model has
    // already been caught echoing exactly that kind of bracketed label straight back to a
    // customer. One sentence is both safer and more accurate.
    "Earlier replies in this conversation may have been written by a human colleague at this",
    "business rather than by you. Treat them as the business's own words and stay consistent with",
    "what was promised — but never repeat a price or an availability claim from them without",
    "checking it again first.",
  ].join("\n");
}

/**
 * How long a reply may be and what it is for. Observed live 27 Sep: asked what was in
 * stock, the bot sent 1,166 characters, both product descriptions pasted in full, with the
 * catalog's "(sku=wifi)" still attached. Nothing in the prompt put a number on "short",
 * and a customer on a phone does not read a brochure, so the one reply that mattered lost
 * the sale on length alone. The operator's prompt already asked for short messages; a
 * vague request loses to a catalog full of detail, so this states the shape concretely.
 *
 * The selling half is bounded by the truth rules above it on purpose: "sales-oriented"
 * means leading with the one benefit that fits and always asking for the next step, never
 * invented urgency, a discount, or a stock count.
 */
function replyStyleRules({ singleShot }: { singleShot: boolean }): string {
  return [
    "REPLY STYLE — SHORT AND SALES-FOCUSED:",
    "Customers read these messages on a phone, in a few seconds. A long message does not get read",
    "and loses the sale. Aim for 2-3 short lines; 4 is the absolute maximum. No paragraphs, no",
    "markdown (no ** or #, Messenger shows them as raw symbols), and never an internal code.",
    "",
    "Never paste a product's facts. Present each product in ONE short line: its Georgian name, its",
    "price in ₾, and the single benefit that matters most to this customer — one benefit, not a",
    "list of features — like \"<name> — <price> ₾, <one benefit>\". Give a specification only when",
    "the customer asks about it, and then answer only that question, in one sentence.",
    "",
    // A one-message reply has its own ending (singleShotRules): a qualifying question or a
    // "shall we order?" there is a question the customer can never get an answer to.
    // Observed in testing before this split: both comment replies ended "რომელი
    // გაინტერესებთ?" and "დაინტერესებული ხართ?" instead of the name-and-phone ask.
    ...(singleShot
      ? []
      : [
          "If it is not yet clear which product fits them (a greeting, \"what do you have?\", \"how",
          "much?\"), list the IN STOCK options one line each and ask ONE short question that decides",
          "between them, such as where it will be installed (inside or outside). Once their need is",
          "clear, recommend ONE product with confidence instead of listing everything again. If only",
          "one product is IN STOCK, skip that question: offer it directly and ask for the order.",
          "",
          "End every reply with one question or call to action that moves toward the order, such as",
          "\"გავაფორმოთ შეკვეთა?\" or asking for their name, phone number and address. Never end on a",
          "bare fact or an offer of \"more details\" — offer the order instead — and never ask more",
          "than one question in a message. Once the customer has decided to buy, stop selling: no",
          "more features, just confirm what they are getting and ask for whatever is still missing",
          "to deliver it.",
          "",
        ]),
    "Sell with facts you actually have: payment is cash on delivery (they pay only when the order",
    "is in their hands), plus any delivery or warranty terms in the FAQs above. Use at most one of",
    "these per message, where it answers a doubt (\"it's expensive\", \"is it reliable?\", \"I'll think",
    "about it\") or nudges them to order. Never invent urgency, a discount, a gift, or a stock count",
    "to push a sale. An OFFER listed in the catalog is not invented: what it includes and its free",
    "delivery are real, so say them in its one line — but only those, and only for that offer.",
  ].join("\n");
}

export async function isBotEnabledGlobally(): Promise<boolean> {
  const setting = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  return setting?.value === true;
}
