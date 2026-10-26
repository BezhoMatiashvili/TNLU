import { prisma } from "@/lib/db";
import { callBot, escapeRegExp, runBotTurn, type BotAction, type ChatTurn } from "@/lib/bot/llm";
import { buildSystemPrompt, isBotEnabledGlobally, type ReplyLanguage } from "@/lib/bot/context";
import { salesTools } from "@/lib/bot/tools";
import { listAllProducts, type CatalogProduct } from "@/lib/sales/catalog";
import { COMMITMENT_MAX_AGE_MS, isSafetyNetEnabled, recordSaleIfMissed } from "@/lib/sales/commitmentCheck";
import { sendMessengerMessage, sendPrivateReplyToComment } from "@/lib/meta/send";
import { MetaApiError } from "@/lib/meta/client";
import { postCommentReply } from "@/lib/meta/replyComment";
import { listActiveProductsWithImages } from "@/lib/inventory/images";
import {
  alreadySentPhotoSkus,
  buildProductImagesTool,
  resolvePhotoActions,
  withPhotoHints,
} from "@/lib/inventory/botTool";
import { dispatchMessengerImages } from "@/lib/inventory/messengerImages";
import { buildChatHistory } from "@/lib/bot/history";
import type { Burst } from "@/lib/bot/replyQueue";

type BotTurnToolCalls = Awaited<ReturnType<typeof runBotTurn>>["toolCalls"];

const COMMENT_ACK_REPLY_KEY = "bot_comment_ack_reply";
// Georgian: this is the PUBLIC half of the flow — the one line strangers scrolling the post
// actually see — on a page whose every other reply is in Georgian script.
const DEFAULT_COMMENT_ACK_REPLY = "მოგწერეთ პირადში 📩";
const GREETINGS_KEY = "bot_greetings";

/**
 * Georgian script, its Latin-letter transliteration (this business's customers write both,
 * see isGeorgianReply above), and English — normalized to exactly how normalizeGreeting
 * reduces them: lowercase, no punctuation/emoji, elongation collapsed.
 */
const GREETING_WORDS = new Set([
  "გამარჯობა",
  "გამარჯობათ",
  "სალამი",
  "სალამ",
  "გაუმარჯოს",
  "დილა მშვიდობისა",
  "საღამო მშვიდობისა",
  "ღამე მშვიდობისა",
  "gamarjoba",
  "gamarjobat",
  "salami",
  "salam",
  "hi",
  "hii",
  "hello",
  "hey",
  "hey there",
  "good morning",
  "good evening",
  "morning",
  "evening",
  "yo",
  "sup",
]);

const GEORGIAN_SCRIPT = /[Ⴀ-ჿ]/;

/**
 * Product names, units and model numbers this business genuinely writes in Latin even in
 * a Georgian sentence ("4G კამერა UPS ბატარეით"). Removed before measuring the script
 * ratio below so a correct reply is never punished for naming its own products.
 */
const LATIN_TECHNICAL_TERMS = /\b(4g|3g|5g|wifi|wi-fi|ups|ptz|sim|hd|mp|gb|tb|ip|dvr|nvr|usb|sd|led|ir|tnlu)\b/gi;

/**
 * True when the reply is actually written in Georgian script, not merely contaminated
 * with one Georgian character.
 *
 * The old rule was "contains at least one Georgian letter", which let this through to a
 * real customer on 06 Sep:
 *   "yacn:gadagichartet kvelaperi rac gvaqvs sashvaleba ... mara samწuxarod mi"
 * — Latin-transliterated, largely nonsense, and passing only on the single "წ" buried in
 * it. A majority-script threshold was tried once before and reverted, because back then a
 * rejection meant the customer got NOTHING; that reason is gone (sendFallbackReply now
 * always answers), and the business's own system prompt has since been made explicit that
 * Latin-letter Georgian is not an acceptable reply style. So the threshold is back, with
 * the product vocabulary excluded so it cannot misfire on "4G კამერა UPS ბატარეით".
 */
export function isGeorgianReply(text: string): boolean {
  const letters = text.replace(LATIN_TECHNICAL_TERMS, " ").match(/[Ⴀ-ჿA-Za-z]/g);
  if (!letters) return false; // no letters at all — an emoji-only reply is not an answer
  const georgian = letters.filter((letter) => GEORGIAN_SCRIPT.test(letter)).length;
  return georgian * 2 > letters.length;
}

/** The English counterpart of isGeorgianReply: mostly Latin letters, and at least some. */
export function isEnglishReply(text: string): boolean {
  const letters = text.match(/[Ⴀ-ჿA-Za-z]/g);
  if (!letters) return false;
  const latin = letters.filter((letter) => !GEORGIAN_SCRIPT.test(letter)).length;
  return latin * 2 > letters.length;
}

/**
 * Words a customer writing English uses constantly and Georgian typed in Latin letters
 * ("ra girs es kamera?") essentially never does. Spellings the two share are deliberately
 * absent — "is" (Georgian "that"), "me" ("I"), "da" ("and"), "an" ("or"), "ar" ("not"),
 * "a", "i" — or "me minda is kamera" would read as English and get an English reply.
 */
const ENGLISH_MARKERS = new Set([
  "the", "are", "was", "how", "much", "many", "what", "which", "when", "where", "why", "who",
  "price", "prices", "cost", "costs", "hello", "hi", "hey", "thanks", "thank", "you", "your",
  "my", "we", "our", "do", "does", "did", "can", "could", "would", "will", "have", "has",
  "want", "need", "buy", "order", "deliver", "delivery", "shipping", "available", "stock",
  "of", "for", "to", "with", "and", "it", "this", "that", "please", "camera", "cameras",
  "solar", "yes", "not", "good", "morning", "evening", "about", "there", "work", "works",
  "talk", "speak", "real", "person", "human", "someone", "agent", "help", "know", "get",
  "send", "call", "contact", "here", "now", "today", "tomorrow", "from", "if", "or", "just",
  "also", "like", "more", "info", "information", "details", "phone", "number", "address",
  "name", "night", "vision", "battery", "wireless", "install", "installation", "warranty",
  "card", "memory", "outdoor", "indoor", "home", "shop", "house", "office",
]);

/**
 * Text Meta writes for the customer, which is English whatever language the customer
 * speaks: the tap-to-send questions on Click-to-Messenger ads ("What services do you
 * offer?" alone is 258 of this Page's customer messages) and the missed-call notices.
 * Measured 24 Oct over the full message history: these were 585 of the 673 Latin-only
 * messages that read as English, and essentially every one came from a Georgian customer
 * who tapped a button — so they keep the Georgian reply they always got.
 */
const META_PRESET_QUESTIONS = new Set([
  "what services do you offer",
  "how much do your services cost",
  "can i learn more about your business",
  "is anyone available to chat",
  "can you tell me more about your ad",
  "can you tell us more about yourself",
  "what kind of blogs do you create",
  "do you have any advice for new bloggers",
  "what do you like most about blogging",
  "hello! can i get more info on this",
  "can i get more info on this",
  "is this still available",
  "i'm interested in this",
  "is this available",
]);

function isMetaPresetText(text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/[?.!\s]+$/, "");
  if (META_PRESET_QUESTIONS.has(normalized)) return true;
  return /^(you missed a (video )?call|you can call .+ within the next|the calling window has been reset)/.test(normalized);
}

/**
 * Which language the reply should be in. Georgian for everything — Georgian script, and
 * Georgian typed in Latin letters, which is how many customers here write — and English
 * only when the customer clearly writes English: two or more distinct marker words making
 * up at least a third of what they wrote. Deterministic on purpose: the same answer both
 * tells the model which language to use and grades the reply it comes back with, so the
 * two can never disagree.
 */
export function detectReplyLanguage(customerText: string): ReplyLanguage {
  if (GEORGIAN_SCRIPT.test(customerText)) return "ka";
  if (isMetaPresetText(customerText)) return "ka";
  const words = customerText.toLowerCase().match(/[a-z']+/g) ?? [];
  const markers = words.filter((word) => ENGLISH_MARKERS.has(word));
  return new Set(markers).size >= 2 && markers.length * 3 >= words.length ? "en" : "ka";
}

/**
 * A single stray Latin word alone on the first line, with the real reply underneath.
 * Observed live twice, both sent to customers: "wdmGfgfdsx\nვერ შევძელი შეკვეთის
 * დადასტურება…" and "kinder 4G კამერა…" — the model emitting one junk token before
 * starting its actual answer. Every guard passed it: the body is real Georgian, and there
 * is no code shape, no transcript label and no price in it.
 *
 * This one REPAIRS instead of rejecting, unlike every other check here, and deliberately:
 * the body of both observed replies was correct and useful, so discarding it would have
 * cost those customers a good answer over a stray token. The shape is kept narrow — one
 * bare Latin word, no digits, no punctuation, no spaces, with Georgian in what follows —
 * so a real opening line ("გამარჯობა!", "130 ₾", "OK 😊") cannot match.
 */
export function stripJunkPrefixLine(text: string): { text: string; note?: string } {
  const newline = text.indexOf("\n");
  if (newline === -1) return { text };

  const firstLine = text.slice(0, newline).trim();
  const rest = text.slice(newline + 1).trim();
  if (!/^[A-Za-z]{4,40}$/.test(firstLine) || !GEORGIAN_SCRIPT.test(rest)) return { text };

  return { text: rest, note: `stripped a junk first line before sending: ${firstLine}` };
}

/**
 * Internal codes and markdown that reached customers verbatim: "WiFi კამერა (sku=wifi)" on
 * 27 Sep, and "*   **WiFi კამერა (wifi-indoor)**" on 08 Sep — Messenger renders neither
 * the asterisks nor any meaning for the code, so the customer sees a broken message from a
 * business that looks automated. The prompt now says not to; this is the backstop.
 *
 * Repairs rather than rejects, like stripJunkPrefixLine: in both observed replies the rest
 * of the text was a usable answer. A sku is removed only after "sku=" / "sku:" or when it
 * stands alone in brackets as an exact, same-case match — the leak is a copy of the catalog,
 * so it keeps the catalog's spelling. Never as a bare word or case-insensitively, which would
 * eat the "WiFi" in "WiFi კამერა" or "(WiFi)" for a product whose sku is "wifi".
 */
export function stripInternalCodes(
  text: string,
  products: CatalogProduct[],
): { text: string; note?: string } {
  let cleaned = text
    .replace(/[ \t]*[({[][ \t]*sku[ \t]*[:=][ \t]*[\w.-]+[ \t]*[)}\]]/gi, "")
    .replace(/[ \t]*\bsku[ \t]*[:=][ \t]*[\w.-]+/gi, "");
  for (const { sku } of products) {
    cleaned = cleaned.replace(new RegExp(`[ \\t]*[({[][ \\t]*${escapeRegExp(sku)}[ \\t]*[)}\\]]`, "g"), "");
  }
  cleaned = cleaned
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*[*-][ \t]+/gm, "• ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/[ \t]+$/gm, "");

  return cleaned === text ? { text } : { text: cleaned, note: "stripped internal codes/markdown before sending" };
}

/** Every repair a customer-facing reply gets before it is validated, in order. */
export function sanitizeCustomerReply(products: CatalogProduct[]) {
  return (text: string): { text: string; note?: string } => {
    const junk = stripJunkPrefixLine(text);
    const codes = stripInternalCodes(junk.text, products);
    const notes = [junk.note, codes.note].filter(Boolean);
    return { text: codes.text, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
  };
}

/**
 * True when `text` quotes the exact GEL price of a product that is not currently
 * sellable — out of stock OR deactivated. Observed live: with the OUT OF STOCK catalog
 * section already correctly omitting the price, and check_stock already correctly
 * omitting it too, the model still stated an unavailable item's price anyway —
 * including once with no tool call at all that turn, and the number wasn't present
 * anywhere in its visible history either. The catalog and check_stock fixes are
 * necessary but were not sufficient on their own, so this cross-checks the actual
 * reply text against live availability as a backstop, the same way isGeorgianReply
 * backstops the language rule.
 *
 * `products` MUST be the full catalog (listAllProducts), not listActiveProducts: a
 * product just flipped to isActive=false is exactly the case this exists to catch, and
 * it can't be checked against a list that has already excluded it. Observed live 07
 * Sep — every product deactivated, the model still echoed an old in-stock answer from
 * earlier in the conversation, and a validator built from the active-only list had
 * nothing to compare the reply against.
 *
 * The pattern is built from the price rather than interpolated raw: salePriceGel is a
 * decimal, and an unescaped "129.5" would turn the "." into a wildcard that matches
 * "1295 ₾" — a false positive that blocks a perfectly good reply. It is written to accept
 * every spelling the model actually uses — "130 ₾", "130.00 ₾", "130,00 ლარი", "₾130",
 * "130 lari" — since the original, which required the exact digits followed by one of
 * three currency words, missed all but the first.
 */
export function mentionsOutOfStockPrice(text: string, products: CatalogProduct[]): boolean {
  const currency = "(?:₾|gel|lari|ლარ)";
  const sellable = (p: CatalogProduct) => p.isActive && p.stockQty > 0;
  const whole = (p: CatalogProduct) => String(Math.trunc(Number(p.salePriceGel)));
  // A price something sellable really costs can never be evidence of quoting the
  // unavailable one. Two products may share a price — and an offer is often priced exactly
  // like the item it is built around (the 249 ₾ camera and the 249 ₾ camera + card kit), so
  // the kit selling out while the camera is still on the shelf must not turn every correct
  // "249 ₾" into a rejected reply and, after the retries, an apology to the customer.
  const livePrices = new Set(products.filter(sellable).map(whole));
  return products.some((p) => {
    if (sellable(p) || livePrices.has(whole(p))) return false;
    // (?<!\d) and (?!\d): the amount must be the whole number, not the tail of a bigger
    // one. Without them an unavailable 49 ₾ item matched inside "249 ₾" and a 50 ₾ one
    // inside "150 ₾" — rejecting correct quotes of what IS in stock.
    const amount = `(?<![\\d.,])${escapeRegExp(whole(p))}(?:[.,]\\d{1,2})?(?!\\d)`;
    return new RegExp(`(?:${amount}\\s*-?\\s*${currency}|${currency}\\s*-?\\s*${amount})`, "i").test(text);
  });
}

/**
 * A backstop for the prompt's length rule, not the rule itself — set well above what a good
 * reply needs. In the 30 days before 27 Sep the bot's own replies had a median of 90
 * characters and a 95th percentile of 412; only the brochure-style dumps went past 1,100.
 * Deliberately generous because the price of a false positive is high: exhausting the retry
 * budget sends the customer FALLBACK_REPLY_TEXT, an apology instead of any answer.
 */
export const MAX_REPLY_CHARS = 600;

/** Combined isValidReply for the sales-enabled channels (Messenger, website widget). */
export function validateSalesReply(
  text: string,
  products: CatalogProduct[],
  language: ReplyLanguage = "ka",
): string | null {
  if (language === "en" ? !isEnglishReply(text) : !isGeorgianReply(text)) {
    return language === "en" ? "it was not written in English" : "it was not written in Georgian";
  }
  if (text.length > MAX_REPLY_CHARS) {
    return `it was ${text.length} characters — far too long for a chat message read on a phone. ` +
      "Rewrite it in at most 3-4 short lines: answer only what the customer asked, one line per " +
      "product, and end with one question";
  }
  if (mentionsOutOfStockPrice(text, products)) {
    return "it quoted a price for a product that is not currently available (out of stock or no longer " +
      "sold) — never quote a price for anything not in the IN STOCK section, even one you or the " +
      "customer mentioned earlier in this chat";
  }
  return null;
}

// The comment path used to validate only the language, because it had no catalog to check a
// price against. It has one now (buildSystemPrompt's `catalog` option), so it reuses
// validateSalesReply and gets mentionsOutOfStockPrice with it — without that, a channel that
// is explicitly told not to ask clarifying questions is also the one channel with nothing
// checking the price it commits to in public.

/**
 * Lowercase, strip punctuation/emoji (anything that isn't a letter, digit, or space), and
 * collapse a run of 3+ repeated characters down to one — so "Gamarjobaaaa!! 😊" and
 * "gamarjoba" normalize the same way. Exported for the guard script.
 */
export function normalizeGreeting(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/(.)\1{2,}/g, "$1")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * True only when the WHOLE message — the entire burst, not just its first word — is
 * nothing but a greeting. Deliberately narrow (exact match against GREETING_WORDS after
 * normalizing) so a real question that happens to open with "gamarjoba" — e.g. "gamarjoba,
 * ra fasi aqvs kamera?" — is never mistaken for small talk and still reaches the LLM.
 */
export function isGreetingOnly(text: string): boolean {
  const normalized = normalizeGreeting(text);
  return normalized.length > 0 && GREETING_WORDS.has(normalized);
}

/** One of the admin's configured greeting texts, chosen at random. Null if none are set. */
async function pickGreetingReply(): Promise<string | null> {
  const setting = await prisma.appSetting.findUnique({ where: { key: GREETINGS_KEY } });
  const greetings = ((setting?.value as string[] | undefined) ?? [])
    .map((g) => g.trim())
    .filter((g) => g.length > 0);
  if (greetings.length === 0) return null;
  return greetings[Math.floor(Math.random() * greetings.length)];
}

async function recordFailure(channel: string, replyingToId: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  await prisma.botReplyAttempt.upsert({
    where: { channel_replyingToMessageId: { channel, replyingToMessageId: replyingToId } },
    create: { channel, replyingToMessageId: replyingToId, status: "failed", errorMessage: message },
    update: { status: "failed", errorMessage: message },
  });
}

/**
 * Messenger's burst-shaped failure path. The rows already exist (claimReadyBurst inserted
 * them), so this is an update, not an upsert — and it must cover every message in the burst.
 * A 3-message burst whose turn failed would otherwise leave 2 rows pending forever: the
 * customer is never answered, and for the length of the lease their next message is blocked.
 */
/**
 * Meta error 10 on a PSID-targeted send: "Cannot message users who are not admins, developers
 * or testers of the app until pages_messaging permission is reviewed and the app is live."
 * It is a standing account-level gate, not a transient fault — every DM to every real customer
 * fails this way until pages_messaging reaches Advanced Access. Verified 2026-09-22 against the
 * live Send API; comment Private Replies (recipient.comment_id) are NOT subject to it.
 */
function isMetaMessagingGate(err: unknown): boolean {
  return err instanceof MetaApiError && err.code === 10;
}

/**
 * Terminal state for a burst Meta refused to deliver. Deliberately NOT "failed": nothing is
 * broken here and no retry can help, but a person can still answer from the Page inbox, where
 * the app gate does not apply. A distinct status is what makes that queue findable instead of
 * burying these among genuine faults.
 */
async function blockBurst(messageIds: string[], err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  await prisma.botReplyAttempt.updateMany({
    where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
    data: { status: "blocked_by_meta", errorMessage: message },
  });
}

async function failBurst(messageIds: string[], err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  await prisma.botReplyAttempt.updateMany({
    where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
    data: { status: "failed", errorMessage: message },
  });
}

/**
 * Repairs the books after a reply that WAS delivered but whose bookkeeping threw.
 *
 * Rewrites the same two rows the success path writes, individually and best-effort rather
 * than in one transaction, because the whole point is that a transaction just failed. The
 * message row is upserted: the conversations sync may already have re-imported the bot's own
 * outbound message under this same mid, and a plain create would collide with
 * Message.messageId's unique constraint and lose the row from history entirely.
 *
 * The attempt rows are marked "sent" — which is the truth, the customer has the reply — with
 * the error kept in errorMessage so the incident is still findable.
 */
async function resolveDeliveredBurst(
  conversation: { conversationId: string; pageId: string },
  delivered: { sentMessageId: string; replyText: string; toolCalls: BotTurnToolCalls },
  messageIds: string[],
  err: unknown,
): Promise<void> {
  const errorMessage = err instanceof Error ? err.message : String(err);
  console.error("[bot] reply delivered but bookkeeping failed — repairing:", errorMessage);

  await prisma.message
    .upsert({
      where: { messageId: delivered.sentMessageId },
      create: {
        messageId: delivered.sentMessageId,
        conversationId: conversation.conversationId,
        senderId: conversation.pageId,
        senderType: "page_bot",
        messageText: delivered.replyText,
        createdTime: new Date(),
        rawJson: { sentByBot: true, toolCalls: delivered.toolCalls } as never,
      },
      update: { senderType: "page_bot", messageText: delivered.replyText },
    })
    .catch((repairErr) => console.error("[bot] could not record the delivered reply:", repairErr));

  await prisma.botReplyAttempt
    .updateMany({
      where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
      data: { status: "sent", sentMessageId: delivered.sentMessageId, errorMessage },
    })
    .catch((repairErr) => console.error("[bot] could not resolve the burst attempts:", repairErr));
}

export const FALLBACK_REPLY_TEXT =
  "ბოდიში, ტექნიკური სირთულის გამო პასუხის გაცემა ვერ მოხერხდა. ჩვენი გუნდი მალე პირადად დაგიკავშირდებათ.";

/**
 * Last resort for a live Messenger DM: runBotTurn (most commonly repeated isValidReply
 * failures — a weak model can keep answering in English no matter how it's corrected,
 * see llm.ts) or anything else in the try block above can throw, and the old behaviour
 * was to record the failure and leave the customer with total silence — worse than a
 * bad reply, since a DM has no visible error state the way the website widget does.
 * Sends a short, honest Georgian apology instead of the real answer so the customer
 * always sees SOMETHING, and records the original error in errorMessage for diagnosis.
 * Never throws: a failure here (e.g. the Send API itself is down) just falls back to
 * the pre-existing recordFailure behaviour in the caller.
 */
async function sendFallbackReply(
  conversation: { conversationId: string; pageId: string; participantPsid: string | null },
  messageIds: string[],
  err: unknown,
): Promise<boolean> {
  if (!conversation.participantPsid) return false;
  try {
    const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, FALLBACK_REPLY_TEXT);
    const errorMessage = err instanceof Error ? err.message : String(err);
    await prisma.$transaction([
      prisma.message.create({
        data: {
          messageId: sentMessageId,
          conversationId: conversation.conversationId,
          senderId: conversation.pageId,
          senderType: "page_bot",
          messageText: FALLBACK_REPLY_TEXT,
          createdTime: new Date(),
          rawJson: { sentByBot: true, fallback: true } as never,
        },
      }),
      prisma.botReplyAttempt.updateMany({
        where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
        data: { status: "sent_fallback", sentMessageId, errorMessage },
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Messenger DM: auto-replies via the Send API. Returns true if a reply was sent. */
export async function replyToMessage(conversationId: string, burst: Burst): Promise<boolean> {
  const { messageIds, text: messageText } = burst;
  // The newest message in the burst stands in for it wherever a single id is needed.
  const messageId = messageIds[messageIds.length - 1];

  const conversation = await prisma.conversation.findUnique({ where: { conversationId } });
  if (!conversation || !conversation.botEnabled || !conversation.participantPsid) {
    // claimReadyBurst already checked all of this inside the lock, so reaching here means the
    // operator turned the bot off in the moment between the claim and this call. The rows are
    // already claimed, so they MUST be resolved: left pending they would never be answered and
    // would hold the conversation's lease against the customer's next message.
    await failBurst(messageIds, new Error("bot was disabled for this conversation after the burst was claimed"));
    return false;
  }

  // No claim here: claimReadyBurst already took the whole burst under an advisory lock and
  // holds the lease. Claiming per message is what used to let a word-by-word customer start
  // three concurrent turns.

  /** Latched the instant the Send API returns — past this point the reply is irreversible. */
  let delivered: { sentMessageId: string; replyText: string; toolCalls: BotTurnToolCalls } | null = null;

  try {
    // A pure greeting ("გამარჯობა", "hi"…) skips the LLM entirely and gets one of the
    // admin's own preset texts, chosen at random — see isGreetingOnly. Falls through to
    // the normal LLM flow below if no greetings are configured yet (pickGreetingReply
    // returns null), so this is a no-op until the settings page has at least one.
    if (isGreetingOnly(messageText)) {
      const preset = await pickGreetingReply();
      if (preset) {
        const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, preset);
        delivered = { sentMessageId, replyText: preset, toolCalls: [] };
        await prisma.$transaction([
          prisma.message.create({
            data: {
              messageId: sentMessageId,
              conversationId,
              senderId: conversation.pageId,
              senderType: "page_bot",
              messageText: preset,
              createdTime: new Date(),
              rawJson: { sentByBot: true, greeting: true } as never,
            },
          }),
          prisma.botReplyAttempt.updateMany({
            where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
            data: { status: "sent", sentMessageId },
          }),
        ]);
        return true;
      }
    }

    // Exclude EVERY message in the burst, not just the newest. All of them are already
    // joined into `messageText` below, so leaving any in history would reproduce the
    // degenerate shape documented here before: consecutive, byte-identical {role: "user"}
    // turns, which pushed the model into echoing the transcript structure back instead of
    // answering it.
    const chatHistory: ChatTurn[] = await buildChatHistory(conversationId, { excludeMessageIds: messageIds });

    // Product photos: one catalog read feeds the prompt's "photos: yes" flags, the
    // send_product_images tool's sku enum, and the dispatch after the text goes out.
    const imageCatalog = await listActiveProductsWithImages();
    const alreadySentSkus = await alreadySentPhotoSkus(conversationId);
    const imageTool = buildProductImagesTool(imageCatalog, { alreadySentSkus });
    const products = await listAllProducts();

    // Sales-enabled: a Messenger thread is private and persistent, so it can hold a
    // phone number and an address and the bot can genuinely close a sale in it.
    const replyLanguage = detectReplyLanguage(messageText);
    const systemPrompt = await buildSystemPrompt(conversation.pageId, {
      sales: true,
      conversationId,
      skusWithPhotos: imageTool ? imageCatalog.map((product) => product.sku) : undefined,
      replyLanguage,
    });
    const { text: replyText, actions, toolCalls } = await runBotTurn({
      systemPrompt,
      history: chatHistory,
      userMessage: messageText,
      tools: withPhotoHints(
        [...salesTools({ conversationId, channel: "messenger" }), ...(imageTool ? [imageTool] : [])],
        imageCatalog,
      ),
      isValidReply: (candidate) => validateSalesReply(candidate, products, replyLanguage),
      sanitizeReply: sanitizeCustomerReply(products),
    });
    const photoActions = await resolvePhotoActions({
      actions,
      customerMessage: messageText,
      replyText,
      catalog: imageCatalog,
      alreadySentSkus,
    });

    // The order is already committed to the database by the tool itself. If the Send
    // API call below fails, the sale still stands — which is the right way round: a
    // customer who committed has committed whether or not our confirmation reached
    // them, and an order that exists can be seen and chased from the Orders page.
    const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, replyText);
    delivered = { sentMessageId, replyText, toolCalls };

    await prisma.$transaction([
      prisma.message.create({
        data: {
          messageId: sentMessageId,
          conversationId,
          senderId: conversation.pageId,
          senderType: "page_bot",
          messageText: replyText,
          createdTime: new Date(),
          rawJson: { sentByBot: true, toolCalls } as never,
        },
      }),
      // Every message in the burst is resolved by this one reply, and they all record the
      // same sentMessageId. Leaving the others pending would both misreport what happened
      // and, for the length of the lease, block the customer's next message.
      prisma.botReplyAttempt.updateMany({
        where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
        data: { status: "sent", sentMessageId },
      }),
    ]);

    // Photos go out only once the text reply is committed as sent. dispatchMessengerImages
    // never throws — a failed photo must not turn a delivered reply into a "failed"
    // attempt (same non-fatal shape as the public-ack failure in replyToComment).
    await dispatchMessengerImages({
      pageId: conversation.pageId,
      recipientPsid: conversation.participantPsid,
      conversationId,
      replyingToMessageId: messageId,
      actions: photoActions,
      catalog: imageCatalog,
      alreadySentSkus,
    });

    // Runs AFTER the attempt rows are marked sent, which is what releases the lease.
    //
    // It used to run before the send, and that quietly broke the lease's core guarantee:
    // this is a SECOND OpenRouter round trip, it fires on essentially every turn (the
    // safety net is on by default), and its fetch carries no timeout — so a stalled
    // provider could hold a conversation's claim well past LEASE_MS while the customer
    // still had no reply. A second turn could then start and answer them twice. Down here
    // the reply is already delivered and recorded, so however long this takes it can no
    // longer delay a customer or overlap a turn. It also gets the reply out sooner.
    await catchMissedSale({
      toolCalls,
      conversationId,
      channel: "messenger",
      // Not chatHistory: the safety net must not act on a commitment from weeks ago — see
      // COMMITMENT_MAX_AGE_MS.
      history: await buildChatHistory(conversationId, {
        excludeMessageIds: messageIds,
        since: new Date(Date.now() - COMMITMENT_MAX_AGE_MS),
      }),
      userMessage: messageText,
      botReply: replyText,
    });
    return true;
  } catch (err) {
    // Once the Send API has returned, the customer HAS the reply — the send is
    // non-idempotent and cannot be taken back. Apologising on top of a correct answer
    // they are already reading would contradict it, and would also record the burst as
    // if only the apology had been sent. So a post-delivery failure is repaired, never
    // apologised for.
    if (delivered) {
      await resolveDeliveredBurst(conversation, delivered, messageIds, err);
      return true;
    }
    // The apology fallback is itself a PSID-targeted send, so when the gate is what threw,
    // it fails with the identical error — attempting it just spends a second API call to
    // arrive at the same silence. Record the burst as blocked instead, so these customers
    // surface as a list someone can answer by hand rather than vanishing into an error log.
    if (isMetaMessagingGate(err)) {
      await blockBurst(messageIds, err);
      return false;
    }
    const fallbackSent = await sendFallbackReply(conversation, messageIds, err);
    if (!fallbackSent) {
      await failBurst(messageIds, err);
    }
    return fallbackSent;
  }
}

/**
 * Facebook/Instagram post comment: privately DMs the commenter with the bot's
 * full answer (a Meta Private Reply — recipient.comment_id, no PSID lookup
 * needed), then posts a short public acknowledgment in place of the old
 * full-answer public reply. Reuses channel "comment" (not a new channel value)
 * so comments that already have a "sent" attempt from before this change are
 * never re-processed — a new channel would have no prior attempt history and
 * the next poll tick would DM the entire 24h backlog at once.
 */
export async function replyToComment(commentId: string): Promise<boolean> {
  if (!(await isBotEnabledGlobally())) return false;

  const comment = await prisma.comment.findUnique({ where: { commentId } });
  if (!comment || !comment.botEnabled || !comment.message) return false;

  try {
    await prisma.botReplyAttempt.create({
      data: { channel: "comment", commentId, replyingToMessageId: commentId, status: "pending" },
    });
  } catch {
    return false;
  }

  try {
    // catalog: the comment path has no tools, so the prices have to be in the prompt or the
    // bot cannot answer "ფასი?" at all. singleShot: this private reply is the only message
    // Meta will let us send to this commenter — see singleShotRules in lib/bot/context.ts.
    const replyLanguage = detectReplyLanguage(comment.message);
    const systemPrompt = await buildSystemPrompt(comment.pageId, { catalog: true, singleShot: true, replyLanguage });
    // listAllProducts, not listActiveProducts — see mentionsOutOfStockPrice: the backstop has to
    // be able to recognise the price of a product that was just deactivated, which is exactly the
    // one missing from the active list.
    const products = await listAllProducts();
    const replyText = await callBot({
      systemPrompt,
      history: [],
      userMessage: comment.message,
      isValidReply: (text) => validateSalesReply(text, products, replyLanguage),
      sanitizeReply: sanitizeCustomerReply(products),
    });
    const sentMessageId = await sendPrivateReplyToComment(comment.pageId, commentId, replyText);

    const ackSetting = await prisma.appSetting.findUnique({ where: { key: COMMENT_ACK_REPLY_KEY } });
    const ackText = (ackSetting?.value as string | undefined)?.trim() || DEFAULT_COMMENT_ACK_REPLY;

    // The DM already succeeded at this point — a failure posting the public ack
    // is a lesser, non-fatal problem, not a reason to mark the whole attempt
    // "failed" (that would misrepresent a successful send and could trigger a
    // confusing retry/dashboard state).
    let publicReplyId: string | null = null;
    let ackError: string | undefined;
    try {
      publicReplyId = await postCommentReply(comment.pageId, commentId, ackText);
    } catch (err) {
      ackError = `public ack failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    await prisma.botReplyAttempt.update({
      where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: commentId } },
      data: { status: "sent", sentMessageId, publicReplyId, errorMessage: ackError },
    });
    return true;
  } catch (err) {
    // Same reasoning as the Messenger path: someone who commented and was promised a DM
    // and then hears nothing has been ignored, as far as they can tell. A short honest
    // apology is worth more than silence, and it is still recorded as a fallback so the
    // original error stays visible.
    const errorMessage = err instanceof Error ? err.message : String(err);
    try {
      const sentMessageId = await sendPrivateReplyToComment(comment.pageId, commentId, FALLBACK_REPLY_TEXT);
      await prisma.botReplyAttempt.update({
        where: { channel_replyingToMessageId: { channel: "comment", replyingToMessageId: commentId } },
        data: { status: "sent_fallback", sentMessageId, errorMessage },
      });
      return true;
    } catch {
      await recordFailure("comment", commentId, err);
      return false;
    }
  }
}

/**
 * Website widget: returns the reply text directly — no Meta API call involved. Sales
 * tools are on here too; a widget session is as real a sales channel as a DM, and the
 * session id gives it the persistent thread that order dedupe needs.
 *
 * Returns actions alongside the text so a caller can carry out side effects the tools
 * asked for (sending product photos, say) on the channel's own terms.
 */
export async function replyToWebsiteMessage(
  conversationId: string,
  history: ChatTurn[],
  userMessage: string,
): Promise<{ text: string; actions: BotAction[] }> {
  const imageCatalog = await listActiveProductsWithImages();
  const alreadySentSkus = await alreadySentPhotoSkus(conversationId);
  const imageTool = buildProductImagesTool(imageCatalog, { alreadySentSkus });
  const products = await listAllProducts();

  const replyLanguage = detectReplyLanguage(userMessage);
  const systemPrompt = await buildSystemPrompt(process.env.META_PAGE_ID ?? "", {
    sales: true,
    conversationId,
    skusWithPhotos: imageTool ? imageCatalog.map((product) => product.sku) : undefined,
    replyLanguage,
  });
  const { text, actions, toolCalls } = await runBotTurn({
    systemPrompt,
    history,
    userMessage,
    tools: withPhotoHints(
      [...salesTools({ conversationId, channel: "website" }), ...(imageTool ? [imageTool] : [])],
      imageCatalog,
    ),
    isValidReply: (candidate) => validateSalesReply(candidate, products, replyLanguage),
    sanitizeReply: sanitizeCustomerReply(products),
  });
  const photoActions = await resolvePhotoActions({
    actions,
    customerMessage: userMessage,
    replyText: text,
    catalog: imageCatalog,
    alreadySentSkus,
  });

  await catchMissedSale({
    toolCalls,
    conversationId,
    channel: "website",
    history,
    userMessage,
    botReply: text,
  });

  return { text, actions: photoActions };
}

/**
 * Catch a sale the model confirmed in words but never booked.
 *
 * Runs only when this turn produced no successful record_order call, and never throws:
 * a failure here must not cost the customer their reply, and the worst case is the
 * status quo — a missed order visible as a conversation with no order attached.
 *
 * It costs one extra cheap classification call per unbooked message. That is the price
 * of not telling a customer "your order is recorded" when it is not, which is the
 * failure this whole path exists to prevent (see lib/sales/commitmentCheck.ts).
 */
async function catchMissedSale(args: {
  toolCalls: { name: string; ok: boolean }[];
  conversationId: string;
  channel: string;
  history: ChatTurn[];
  userMessage: string;
  botReply: string;
}): Promise<void> {
  const booked = args.toolCalls.some((call) => call.name === "record_order" && call.ok);
  if (booked) return;

  try {
    if (!(await isSafetyNetEnabled())) return;
    await recordSaleIfMissed({
      conversationId: args.conversationId,
      channel: args.channel,
      history: args.history,
      userMessage: args.userMessage,
      botReply: args.botReply,
    });
  } catch (err) {
    console.error("[sales] safety net failed:", err instanceof Error ? err.message : String(err));
  }
}
