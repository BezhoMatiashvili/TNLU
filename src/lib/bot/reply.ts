import { prisma } from "@/lib/db";
import { callBot, DEFAULT_TURN_DEADLINE_MS, escapeRegExp, runBotTurn, type BotAction, type ChatTurn } from "@/lib/bot/llm";
import { buildSystemPrompt, isBotEnabledGlobally, type ReplyLanguage } from "@/lib/bot/context";
import { phoneGateOf, salesTools, voiceGateOf, type VoiceGate } from "@/lib/bot/tools";
import { listAllProducts, type CatalogProduct } from "@/lib/sales/catalog";
import { specialOffersFor } from "@/lib/sales/specialOffers";
import { appendNote, COMMITMENT_MAX_AGE_MS, isSafetyNetEnabled, recordSaleIfMissed } from "@/lib/sales/commitmentCheck";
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
import { buildChatHistory, CLAIM_MARGIN_MS, isBlankText, loadChatHistory, ownerMarkersEnabled, type ChatHistory } from "@/lib/bot/history";
import { containsAngleBracket, containsOwnerTag, customerLatestMs, GRAPH_ROUNDING_MS, neutralizeMarkerLookalikes, ownerRulesEnabled, stripLeadingOwnerTag } from "@/lib/bot/pageRows";
import { findOwnerAnswer, refreshThread, type OwnerAnswer } from "@/lib/bot/threadRefresh";
import { loadMediaByMessage, loadVoiceContext } from "@/lib/bot/media";
import { mentionsMediaNote } from "@/lib/bot/mediaCore";
import { FALLBACK_REPLY_TEXT } from "@/lib/bot/fallbackText";
import {
  OWNER_PRICE_AFTER_BOOKING_NOTE,
  OWNER_TERMS_MAX_AGE_MS,
  afterBookingFloor,
  checkPriceNoteFor,
  orderCarriesOwnerPrice,
  ownerMentionedMoneyOrGift,
  ownerPriceAfterBooking,
  type OwnerLine,
} from "@/lib/sales/ownerTerms";
import { getOpenOrderForConversation } from "@/lib/sales/orders";
import { lockingWestoreShipment } from "@/lib/westore/guard";
import { readSwitch } from "@/lib/bot/switches";
import type { Burst } from "@/lib/bot/replyQueue";

type BotTurnToolCalls = Awaited<ReturnType<typeof runBotTurn>>["toolCalls"];

const COMMENT_ACK_REPLY_KEY = "bot_comment_ack_reply";
// Georgian: this is the PUBLIC half of the flow — the one line strangers scrolling the post
// actually see — on a page whose every other reply is in Georgian script.
const DEFAULT_COMMENT_ACK_REPLY = "მოგწერეთ პირადში 📩";
const GREETINGS_KEY = "bot_greetings";
/**
 * How far back a Messenger thread is read as conversation history (see replyToMessage). The same week an owner line stays
 * binding (OWNER_TERMS_MAX_AGE_MS): a test pins that they are equal, so one of them cannot be raised alone.
 */
export const HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How far back the phone-number gate reads the customer's voice messages and what was written in the chat: as far back
 * as anything the model can be shown, the reply's history and the silent booking turn's alike. The gate used to look back
 * a day while the model was shown a week of transcripts, so a number heard only by voice was booked with no read-back once
 * the voice note was a day old (R2-VOICE-GATE-1). One constant for both call sites, so the windows cannot drift apart again.
 * The net's own history stays a day (COMMITMENT_MAX_AGE_MS): a wider gate does not widen what it acts on.
 */
export const VOICE_GATE_WINDOW_MS = Math.max(HISTORY_MAX_AGE_MS, OWNER_TERMS_MAX_AGE_MS);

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
 * The text the reply language is read from. What the customer wrote or said, never the notes the burst
 * is wrapped in: an English transcript inside a Georgian note would otherwise force Georgian, and an
 * English sentence read off a photo could turn the reply English. A message that is only a photo says
 * nothing about it, so it is answered in the language of what they last typed, then Georgian (the
 * default of detectReplyLanguage on an empty text). A burst that was not rendered with its media
 * (`spoken` unset: BOT_MEDIA off, or nothing known) is its stored text, as it always was.
 */
export function replyLanguageSource(a: { messageText: string; spoken?: string; lastCustomerTyped?: string | null }): string {
  return a.spoken === undefined ? a.messageText : a.spoken.trim() || a.lastCustomerTyped || "";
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
    // First, so the junk-line and markdown repairs see the reply as it will be sent.
    const tag = stripLeadingOwnerTag(text);
    const junk = stripJunkPrefixLine(tag.text);
    const codes = stripInternalCodes(junk.text, products);
    const notes = [tag.note, junk.note, codes.note].filter(Boolean);
    return { text: codes.text, ...(notes.length > 0 ? { note: notes.join("; ") } : {}) };
  };
}

/**
 * A Georgian bank account number, with or without the spaces people type into one
 * ("GE29 NB00 0000 0101 9049 17"). The owner sometimes sends the shop's account to a customer who
 * pays by transfer; that line is in the bot's history and the bot must never be the one to repeat
 * it — one digit wrong, or the number sent to the wrong chat, is somebody's money gone.
 */
const IBAN_LIKE = /GE[\s-]*\d{2}[\s-]*[A-Z]{2}[\s-]*(?:\d[\s-]*){16}/i;

export function mentionsBankAccount(text: string): boolean {
  return IBAN_LIKE.test(text);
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
export function mentionsOutOfStockPrice(
  text: string,
  products: CatalogProduct[],
  personalPrices: number[] = [],
): boolean {
  const currency = "(?:₾|gel|lari|ლარ)";
  // A line in this conversation's own order stays quotable even if it was switched off after
  // booking: the customer is owed a straight answer about what they already bought.
  const sellable = (p: CatalogProduct) => (p.isActive && p.stockQty > 0) || (p.reservedQty ?? 0) > 0;
  const whole = (p: CatalogProduct) => String(Math.trunc(Number(p.salePriceGel)));
  // A price something sellable really costs can never be evidence of quoting the
  // unavailable one. Two products may share a price — and an offer is often priced exactly
  // like the item it is built around (the 249 ₾ camera and the 249 ₾ camera + card kit), so
  // the kit selling out while the camera is still on the shelf must not turn every correct
  // "249 ₾" into a rejected reply and, after the retries, an apology to the customer.
  // A personal price this conversation was offered (lib/sales/specialOffers.ts) is live too:
  // on 30 Oct the 220 ₾ weekend price collided with an old, inactive 220 ₾ product and every
  // correct quote of it was rejected into the apology.
  const livePrices = new Set([
    ...products.filter(sellable).map(whole),
    ...personalPrices.map((price) => String(Math.trunc(price))),
  ]);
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
  personalPrices: number[] = [],
): string | null {
  // Before the language test: a reply spoiled by the tag would otherwise come back as "not written
  // in Georgian" (the tag's own letters are Latin) and the retry would not know what to fix.
  if (containsOwnerTag(text)) {
    return "it contained an <owner> tag. That tag is written only by the system, never by you — write " +
      "the reply as plain text, in your own words, without repeating the owner's line";
  }
  // The escaped forms ("&lt;owner", "&#60;owner") and a bracket with an invisible character after it are
  // not the tag as such, and are exactly what a model copies out of a history it has read: no reply
  // the customer is meant to read needs an angle bracket, so any of them sends it back.
  // Only while the owner's lines are marked (BOT_OWNER_MARKERS): that is the one case the tag exists in. With
  // the marks off nothing in the history looks like a tag, and "<3" or "2 < 3" in a reply is ordinary text that this
  // check would send back until the customer got the apology (R2-XC-6). The owner-tag, bank account and media-note
  // checks around it stay unconditional.
  if (ownerMarkersEnabled() && containsAngleBracket(text)) {
    return "it contained an angle bracket or HTML code (\"<\", \"&lt;\", \"&#60;\"). Write the reply as plain " +
      "text only, in your own words, without markup of any kind and without repeating the owner's line";
  }
  if (mentionsBankAccount(text)) {
    return "it contained a bank account number. Never write or repeat an account number — if the customer " +
      "needs it, say that the owner will send it to them";
  }
  // The bracketed notes about photos and voice messages are written by the system, in Georgian: the
  // language test below would let a reply that repeats one through. (Today's stored "please ask them to
  // write it" placeholder has the same shape, and the customer must not be sent that either.)
  if (mentionsMediaNote(text)) {
    return "it repeated one of the bracketed notes about a photo or a voice message. The system writes those " +
      "notes and the customer never sees them — answer in your own words, without the note, its brackets or its wording";
  }
  if (language === "en" ? !isEnglishReply(text) : !isGeorgianReply(text)) {
    return language === "en" ? "it was not written in English" : "it was not written in Georgian";
  }
  if (text.length > MAX_REPLY_CHARS) {
    return `it was ${text.length} characters — far too long for a chat message read on a phone. ` +
      "Rewrite it in at most 3-4 short lines: answer only what the customer asked, one line per " +
      "product, and at most one question";
  }
  if (mentionsOutOfStockPrice(text, products, personalPrices)) {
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

/**
 * The row for a message the bot has just sent. An upsert that forces the sender and the text, never
 * a plain create: the row may already be there. A thread read (lib/bot/threadRefresh.ts) or an echo
 * can store the bot's own message under Meta's id a moment before this runs, as a page_human row —
 * and a create would then fail on the id, leaving the bot's words in the database as the owner's:
 * an apology delivered but recorded as failed, a reply the next turn would obey as an owner line.
 */
function ownMessageRow(row: { messageId: string; conversationId: string; pageId: string; text: string; rawJson: unknown }) {
  return prisma.message.upsert({
    where: { messageId: row.messageId },
    create: {
      messageId: row.messageId,
      conversationId: row.conversationId,
      senderId: row.pageId,
      senderType: "page_bot",
      messageText: row.text,
      createdTime: new Date(),
      rawJson: row.rawJson as never,
    },
    update: { senderType: "page_bot", messageText: row.text, rawJson: row.rawJson as never },
  });
}

/** What the model may still use of a turn, once the time since the claim is taken off. */
const MIN_TURN_DEADLINE_MS = 10_000;

/**
 * The model's deadline for this turn. The lease (120 s, replyQueue.ts) runs from the claim, and the
 * turn's 90 s were sized to leave 30 s of it for everything around the model. That margin now also
 * pays for the thread read before the send, so whatever the turn has already spent when the model is
 * called comes off the model's time — the lease still covers the whole turn.
 */
function turnDeadlineMs(claimedAt: Date): number {
  const spent = Math.max(0, Date.now() - claimedAt.getTime());
  return Math.max(MIN_TURN_DEADLINE_MS, DEFAULT_TURN_DEADLINE_MS - spent);
}

/**
 * Has the owner answered this burst? Asked right before anything is sent, after reading the thread
 * from Meta once more: the model has been writing for seconds, and the owner types in that time
 * (14 of the 19 bot answers that contradicted the owner came within minutes of the owner's reply).
 *
 * Never throws. Any failure reads as "no", and the bot answers as it always has.
 */
async function ownerAnsweredBurst(
  conversationId: string,
  messageIds: string[],
  opts: { refresh: boolean },
): Promise<OwnerAnswer | null> {
  try {
    if (!ownerRulesEnabled()) return null;
    if (opts.refresh) await refreshThread(conversationId);
    return await findOwnerAnswer(conversationId, messageIds);
  } catch (err) {
    console.error("[bot] could not check whether the owner has answered; replying:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Longest draft or error kept on an attempt row. */
const ATTEMPT_NOTE_MAX_CHARS = 2_000;

/**
 * Terminal state for a burst the bot leaves to the owner: the owner's reply reached the customer
 * while the bot was still writing. Not "failed" — nothing went wrong — and not "sent". `note` keeps
 * what the bot would have said (or why its turn had failed), so the record shows what was held back.
 */
async function leaveBurstToOwner(messageIds: string[], note: string) {
  await prisma.botReplyAttempt.updateMany({
    where: { channel: "messenger", replyingToMessageId: { in: messageIds } },
    data: { status: "owner_answered", errorMessage: note.slice(0, ATTEMPT_NOTE_MAX_CHARS) },
  });
}

// Defined in lib/bot/fallbackText.ts so history.ts can recognise the apology without importing this
// file; re-exported because the website widget's route and the verification scripts read it here.
export { FALLBACK_REPLY_TEXT };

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
      ownMessageRow({
        messageId: sentMessageId,
        conversationId: conversation.conversationId,
        pageId: conversation.pageId,
        text: FALLBACK_REPLY_TEXT,
        rawJson: { sentByBot: true, fallback: true },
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

/**
 * What the customer's voice messages of the last week say (VOICE_GATE_WINDOW_MS: as far back as the model can be shown
 * them), and everything written in the chat in that time, as the gate on a voice-only phone number needs it
 * (lib/bot/tools.ts voiceGateOf). Read ONCE, before the model is called, and the same reading serves the order tool
 * and the sale safety net: a read after the reply is stored would find the bot's own read-back of this turn and count
 * the number as confirmed before the customer has answered. Undefined when there is no voice message, and on any
 * failure — which is "nothing to gate", as it was before voice messages were understood.
 */
async function snapshotVoiceGate(conversationId: string): Promise<VoiceGate | undefined> {
  try {
    return voiceGateOf(await loadVoiceContext(conversationId, new Date(Date.now() - VOICE_GATE_WINDOW_MS)));
  } catch (err) {
    console.error("[bot] could not read the voice messages for the phone-number check:", err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

/** Messenger DM: auto-replies via the Send API. Returns true if a reply was sent. */
export async function replyToMessage(conversationId: string, burst: Burst): Promise<boolean> {
  const { messageIds, text: messageText } = burst;
  // A burst always carries the moment it was claimed. If a caller ever passes one without it, the
  // turn starts its clock now rather than throwing inside the try below — which would send the
  // customer an apology for a programming slip.
  const claimedAt = burst.claimedAt instanceof Date ? burst.claimedAt : new Date();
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
  /**
   * Latched the instant the turn decides to say nothing because the owner has answered. From here
   * on nothing may be sent, whatever fails afterwards: an apology on top of the owner's answer is
   * the very message this exists to prevent.
   */
  let leftToOwner: OwnerAnswer | null = null;

  try {
    // A pure greeting ("გამარჯობა", "hi"…) skips the LLM entirely and gets one of the
    // admin's own preset texts, chosen at random — see isGreetingOnly. Falls through to
    // the normal LLM flow below if no greetings are configured yet (pickGreetingReply
    // returns null), so this is a no-op until the settings page has at least one.
    if (isGreetingOnly(messageText)) {
      const preset = await pickGreetingReply();
      if (preset) {
        // No second read of the thread here: the claim read it milliseconds ago and no model has
        // run since. The stored rows are still checked, for an owner reply that landed in between.
        leftToOwner = await ownerAnsweredBurst(conversationId, messageIds, { refresh: false });
        if (leftToOwner) {
          await leaveBurstToOwner(messageIds, "the owner answered first; the greeting was not sent");
          return false;
        }
        const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, preset);
        delivered = { sentMessageId, replyText: preset, toolCalls: [] };
        await prisma.$transaction([
          ownMessageRow({
            messageId: sentMessageId,
            conversationId,
            pageId: conversation.pageId,
            text: preset,
            rawJson: { sentByBot: true, greeting: true },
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
    //
    // Only the last week of the thread: older turns carry prices and products that no longer
    // apply (observed 26 Oct: a 9 Sep "149 ₾" and an Aug 2025 thread both leaked into replies).
    //
    // And only customer messages up to the claim. One that landed after it belongs to the next
    // burst (the queue rescues it), so showing it here as well would get it answered twice.
    //
    // Earlier voice messages and photos read as what they were understood to be, in the same notes the
    // burst is written in (mediaMode; nothing is read with BOT_MEDIA off).
    const history = await loadChatHistory(conversationId, {
      excludeMessageIds: messageIds,
      since: new Date(Date.now() - HISTORY_MAX_AGE_MS),
      customerUntil: new Date(claimedAt.getTime() + CLAIM_MARGIN_MS),
      mediaMode: "history",
    });
    const chatHistory: ChatTurn[] = history.turns;

    // Product photos: one catalog read feeds the prompt's "photos: yes" flags, the
    // send_product_images tool's sku enum, and the dispatch after the text goes out.
    const imageCatalog = await listActiveProductsWithImages();
    const alreadySentSkus = await alreadySentPhotoSkus(conversationId);
    const imageTool = buildProductImagesTool(imageCatalog, { alreadySentSkus });
    // As this conversation sees the shelf, so its own booked units are not "out of stock" to the
    // price backstop either (lib/sales/catalog.ts CatalogOptions).
    const products = await listAllProducts({ conversationId });

    // Sales-enabled: a Messenger thread is private and persistent, so it can hold a
    // phone number and an address and the bot can genuinely close a sale in it.
    //
    // From what the customer wrote or said, not from the notes around it (replyLanguageSource).
    const replyLanguage = detectReplyLanguage(
      replyLanguageSource({ messageText, spoken: burst.spoken, lastCustomerTyped: history.lastCustomerTyped }),
    );
    // A price the owner named to this customer is live for this chat, like a personal offer: a
    // promised 220 ₾ otherwise collides with an old, inactive 220 ₾ product, the backstop rejects
    // every correct mention of it, and the customer gets the apology (the 30 Oct incident again).
    // So is a price the chat's own order stands at: "how much was it?" a day after the booking.
    const personalPrices = [
      ...(await specialOffersFor(conversationId)).map((offer) => offer.priceGel),
      ...history.ownerPrices,
      ...(await openOrderPrices(conversationId)),
    ];
    // And a price this turn's record_order really booked, whatever wording the owner used for it: the guard
    // agrees with the database by construction. ownerQuotedPrices only knows a lari word or "-ად", so an owner
    // who wrote "ფასი 220 იქნება" booked 220 and then had the confirmation rejected as the price of an inactive
    // 220 ₾ product, three times, into the apology (GUARD-2). Only prices the database holds come in here: one the
    // tool refused (a customer's claim, a phone number's digits) stays unquotable.
    const bookedPrices: number[] = [];
    // Before the model is called, and kept: see snapshotVoiceGate.
    const voice = await snapshotVoiceGate(conversationId);
    const systemPrompt = await buildSystemPrompt(conversation.pageId, {
      sales: true,
      conversationId,
      skusWithPhotos: imageTool ? imageCatalog.map((product) => product.sku) : undefined,
      replyLanguage,
      ownerInThread: history.ownerInThread,
      // Only when the model is shown a note about a photo or a voice message, in the message or in the
      // history: the section that explains them comes and goes with them.
      ...(burst.mediaNotes || history.mediaInThread ? { media: true } : {}),
    });
    const { text: replyText, actions, toolCalls } = await runBotTurn({
      systemPrompt,
      history: chatHistory,
      // The customer's own words get the same treatment as every stored text: a typed "<owner …>", or
      // the opening of the bot's own retry note, must reach the model as plain text. Left alone when
      // the marks are switched off, so that switch really does put everything back.
      userMessage: ownerMarkersEnabled() ? neutralizeMarkerLookalikes(messageText) : messageText,
      tools: withPhotoHints(
        [
          ...salesTools({
            conversationId,
            channel: "messenger",
            // Only when the model is shown an owner line: the tool's owner arguments and the
            // prompt section that explains them come and go together. And only the lines it was shown:
            // a price is checked against what the model could read, not against a refusal the caps cut.
            ...(history.ownerInThread ? { ownerLines: history.shownOwnerLines } : {}),
            // A phone number heard only in a voice message is refused until it has been read back.
            ...(voice ? { voice } : {}),
            onBooked: ({ unitPrices, totalGel }) => void bookedPrices.push(...unitPrices, totalGel),
          }),
          ...(imageTool ? [imageTool] : []),
        ],
        imageCatalog,
      ),
      // Read when the reply is judged, not when the turn starts: the booking comes in the middle of it.
      isValidReply: (candidate) => validateSalesReply(candidate, products, replyLanguage, [...personalPrices, ...bookedPrices]),
      sanitizeReply: sanitizeCustomerReply(products),
      deadlineMs: turnDeadlineMs(claimedAt),
    });
    const photoActions = await resolvePhotoActions({
      actions,
      // What the customer wrote or said: a photo's note contains the word for photo, and the helper
      // would read "the customer sent a photo of a camera" as a request to be sent photos.
      customerMessage: burst.spoken ?? messageText,
      replyText,
      catalog: imageCatalog,
      alreadySentSkus,
    });

    // The owner may have answered while the model was writing. Then the bot says nothing: its
    // reply would arrive second, and where the two differ it would contradict the owner.
    //
    // Unless this turn changed an order. Then the customer and the owner both need to see what
    // was booked or cancelled, and the reply is the only place that says it. "Changed" is the
    // tool's own verdict (resultOk), not "the call did not throw": record_order answers ok:false
    // without throwing when the parcel is already with the courier.
    const changedOrder = toolCalls.some(
      (call) => (call.name === "record_order" || call.name === "cancel_order") && call.resultOk,
    );
    if (!changedOrder) {
      leftToOwner = await ownerAnsweredBurst(conversationId, messageIds, { refresh: true });
      if (leftToOwner) {
        await leaveBurstToOwner(messageIds, `the owner answered first; unsent draft: ${replyText}`);
        await catchSaleLeftToOwner({
          conversationId,
          messageIds,
          customerText: burst.commitmentText ?? messageText,
          ownerMessageId: leftToOwner.messageId,
          ownerText: leftToOwner.text,
        });
        return false;
      }
    }

    // The order is already committed to the database by the tool itself. If the Send
    // API call below fails, the sale still stands — which is the right way round: a
    // customer who committed has committed whether or not our confirmation reached
    // them, and an order that exists can be seen and chased from the Orders page.
    const sentMessageId = await sendMessengerMessage(conversation.pageId, conversation.participantPsid, replyText);
    delivered = { sentMessageId, replyText, toolCalls };

    await prisma.$transaction([
      ownMessageRow({
        messageId: sentMessageId,
        conversationId,
        pageId: conversation.pageId,
        text: replyText,
        rawJson: { sentByBot: true, toolCalls },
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
        // The classifier reads CUSTOMER / PAGE lines and knows nothing of the owner tag.
        ownerMarkers: false,
        // A transcript is marked as machine-written and a photo is only "[photo]": a screenshot that
        // quotes "ვიყიდი" is not the customer committing.
        mediaMode: "commitment",
      }),
      userMessage: burst.commitmentText ?? messageText,
      botReply: replyText,
      // The snapshot from before the turn, not a new read: the reply is stored by now.
      phoneGate: phoneGateOf(voice),
    });
    // The owner may have typed a price or a gift AFTER this order was booked, in the seconds this turn took or
    // in the minutes since: nothing reprices an order by itself, so the order is marked for a person (TURN-1,
    // AFTER-4). After a turn that changed an order the thread is read again first: that turn skipped the
    // owner check before the send, so a line typed while it ran may not be stored yet.
    await flagOwnerPriceAfterBooking(conversationId, { refresh: changedOrder });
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
    // The turn had already decided to stay silent for the owner, and something after that threw
    // (the status write, the safety net). Nothing is sent: the status is written once more, and if
    // that fails too the rows age out as abandoned — still silence, which is what was decided.
    if (leftToOwner) {
      console.error("[bot] bookkeeping failed after leaving a burst to the owner:", err instanceof Error ? err.message : String(err));
      await leaveBurstToOwner(messageIds, "the owner answered first; recording that failed once").catch((repairErr) =>
        console.error("[bot] could not record a burst as answered by the owner:", repairErr),
      );
      return false;
    }
    // The apology fallback is itself a PSID-targeted send, so when the gate is what threw,
    // it fails with the identical error — attempting it just spends a second API call to
    // arrive at the same silence. Record the burst as blocked instead, so these customers
    // surface as a list someone can answer by hand rather than vanishing into an error log.
    if (isMetaMessagingGate(err)) {
      await blockBurst(messageIds, err);
      return false;
    }
    // The turn failed, and the owner has answered in the meantime: "sorry, a technical difficulty,
    // our team will contact you" under the owner's own answer helps nobody.
    const ownerAnswer = await ownerAnsweredBurst(conversationId, messageIds, { refresh: true });
    if (ownerAnswer) {
      const reason = err instanceof Error ? err.message : String(err);
      const recorded = await leaveBurstToOwner(messageIds, `the owner answered first; the bot's own turn had failed: ${reason}`).then(
        () => true,
        (repairErr: unknown) => {
          console.error("[bot] could not record a burst as answered by the owner:", repairErr);
          return false;
        },
      );
      if (recorded) {
        await catchSaleLeftToOwner({
          conversationId,
          messageIds,
          customerText: burst.commitmentText ?? messageText,
          ownerMessageId: ownerAnswer.messageId,
          ownerText: ownerAnswer.text,
        });
      }
      return false;
    }
    const fallbackSent = await sendFallbackReply(conversation, messageIds, err);
    if (!fallbackSent) {
      await failBurst(messageIds, err);
    } else {
      // The same net the success path runs (catchMissedSale), after the apology (R3-XC-DEFER-1). A booking that the silent
      // turn and the net handed to "the turn that answers the customer's next message" (the customer wrote again after the
      // owner's answer) is lost when that turn fails: the success path is the only one that ran the net. The net re-reads
      // the open order first, so a turn that did book (phone and address on file) makes this a no-op; it books at the
      // catalog price and flags CHECK PRICE, never at the owner's price (the net cannot apply it). Fails open and logs.
      try {
        await catchMissedSale({
          toolCalls: [],
          conversationId,
          channel: "messenger",
          history: await buildChatHistory(conversationId, {
            excludeMessageIds: messageIds,
            since: new Date(Date.now() - COMMITMENT_MAX_AGE_MS),
            ownerMarkers: false,
            mediaMode: "commitment",
          }),
          userMessage: burst.commitmentText ?? messageText,
          botReply: FALLBACK_REPLY_TEXT,
          phoneGate: phoneGateOf(await snapshotVoiceGate(conversationId)),
        });
        await flagOwnerPriceAfterBooking(conversationId, {});
      } catch (netErr) {
        console.error("[sales] safety net after an apology failed:", netErr instanceof Error ? netErr.message : String(netErr));
      }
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
    // bot cannot answer "ფასი?" at all. singleShot: this private reply must stand on its own —
    // most commenters never write back (see singleShotRules in lib/bot/context.ts).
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
  const products = await listAllProducts({ conversationId });

  const replyLanguage = detectReplyLanguage(userMessage);
  const personalPrices = (await specialOffersFor(conversationId)).map((offer) => offer.priceGel);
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
    isValidReply: (candidate) => validateSalesReply(candidate, products, replyLanguage, personalPrices),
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
  toolCalls: { name: string; resultOk: boolean }[];
  conversationId: string;
  channel: string;
  history: ChatTurn[];
  userMessage: string;
  botReply: string;
  phoneGate?: (phone: string | null) => boolean;
}): Promise<void> {
  // resultOk, not ok: a record_order that answered "already with the courier, nothing changed"
  // did not throw, and used to count here as a booking.
  const booked = args.toolCalls.some((call) => call.name === "record_order" && call.resultOk);
  if (booked) return;

  try {
    if (!(await isSafetyNetEnabled())) return;
    const bookedBySafetyNet = await recordSaleIfMissed({
      conversationId: args.conversationId,
      channel: args.channel,
      history: args.history,
      userMessage: args.userMessage,
      botReply: args.botReply,
      ...(args.phoneGate ? { phoneGate: args.phoneGate } : {}),
    });
    // Same reason as after an owner answer (catchSaleLeftToOwner): this booking is at the catalog or
    // special-offer price, and when the owner typed an amount or a gift earlier in this chat nobody
    // agreed to that price. Only a booking pays for the extra read, and a website chat has no owner lines.
    // Not an order that carries a price the owner arranged: the net only completed it, at the price he arranged.
    // (His words alone are not that: orderCarriesOwnerPrice.)
    if (bookedBySafetyNet) {
      const order = await prisma.order.findUnique({ where: { id: bookedBySafetyNet.orderId }, select: { notes: true } });
      if (!orderCarriesOwnerPrice(order?.notes) && (await ownerTalkedMoney(args.conversationId, []))) {
        const note = checkPriceNoteFor({ ownerTalkedMoney: true, notes: order?.notes });
        if (note) {
          await prisma.order.update({
            where: { id: bookedBySafetyNet.orderId },
            data: { notes: appendNote(order?.notes ?? null, note) },
          });
        }
      }
    }
  } catch (err) {
    console.error("[sales] safety net failed:", err instanceof Error ? err.message : String(err));
  }
}

/** One log line per process for a failure that would otherwise repeat on every owner answer. */
function logOnce(key: string, what: string, err: unknown): void {
  const state = globalThis as unknown as { __tnluReplyLogged?: Set<string> };
  const logged = (state.__tnluReplyLogged ??= new Set());
  if (logged.has(key)) return;
  logged.add(key);
  console.error(`[sales] ${what}:`, err instanceof Error ? err.message : String(err));
}

/**
 * The thread as the model reads it, with what the owner said in it, for the last 7 days — the week an owner
 * line stays binding (lib/sales/ownerTerms.ts). Only lines the owner typed count in ownerLines: not Meta's
 * automatic lines, not a broadcast Claude sent. The owner's answer to the burst itself is included (it is
 * often the line with the amount), and the marks are asked for explicitly: BOT_OWNER_MARKERS=0 must not
 * silently turn the note off.
 *
 * Never throws. A failed read is null with one log line, as it was before the note existed.
 */
async function readOwnerSide(
  conversationId: string,
  burstMessageIds: string[],
  extra: { customerUntil?: Date; withMedia?: boolean } = {},
): Promise<ChatHistory | null> {
  try {
    return await loadChatHistory(conversationId, {
      // Hidden from the turns, still read: they are what tells the owner's rows from Meta's.
      excludeMessageIds: burstMessageIds,
      since: new Date(Date.now() - OWNER_TERMS_MAX_AGE_MS),
      ownerMarkers: true,
      ...(extra.customerUntil ? { customerUntil: extra.customerUntil } : {}),
      ...(extra.withMedia ? { mediaMode: "history" as const } : {}),
    });
  } catch (err) {
    logOnce("owner-money-read", "could not check whether the owner named a price in this chat", err);
    return null;
  }
}

/** Did the owner type an amount or a gift to this customer in the last 7 days? See readOwnerSide. */
async function ownerTalkedMoney(conversationId: string, burstMessageIds: string[]): Promise<boolean> {
  const history = await readOwnerSide(conversationId, burstMessageIds);
  return history ? ownerMentionedMoneyOrGift(history.ownerLines) : false;
}

/** The prices the chat's open order stands at: each line's unit price and the total. Never throws: with no answer, none. */
async function openOrderPrices(conversationId: string): Promise<number[]> {
  try {
    const order = await getOpenOrderForConversation(conversationId);
    if (!order) return [];
    return [...order.items.map((item) => Number(item.unitPriceGel)), Number(order.totalGel)].filter((price) => Number.isFinite(price));
  } catch (err) {
    logOnce("open-order-prices", "could not read the open order's prices for the reply guard", err);
    return [];
  }
}

/**
 * The owner typed a price or a gift in this chat AFTER the order was booked and nothing repriced it
 * (lib/sales/ownerTerms.ts ownerPriceAfterBooking): the order gets a CHECK OWNER PRICE line, once, so a
 * person looks before the parcel goes. A note, never a change of price: whether the owner meant this order,
 * and for how long, is his to say. Only what is already stored is read, except after a turn that changed an
 * order (`refresh`), when the owner's line may be at Meta and not yet here.
 *
 * Never throws. Every step is optional: without it the order stands as it was before this existed.
 */
async function flagOwnerPriceAfterBooking(conversationId: string, opts: { refresh?: boolean; ownerLines?: readonly OwnerLine[] } = {}): Promise<void> {
  try {
    const open = await getOpenOrderForConversation(conversationId);
    // The cheap exits first: no order, or one that already carries a price the owner arranged (his words alone
    // do not count: a stamp with no price on the order is exactly the booking that did not follow him).
    if (!open || orderCarriesOwnerPrice(open.notes) || (open.notes ?? "").includes(OWNER_PRICE_AFTER_BOOKING_NOTE)) return;
    let ownerLines = opts.ownerLines;
    if (opts.refresh || !ownerLines) {
      if (opts.refresh && ownerRulesEnabled()) await refreshThread(conversationId).catch(() => undefined);
      // A Page row that is not the bot's, stored after the booking, is the least a typed line needs: most turns
      // in a chat with an open order have none, and the full read (200 rows, every row classified) is for those that do.
      const spoken = await prisma.message.findFirst({
        where: { conversationId, senderType: "page_human", createdTime: { gte: afterBookingFloor(open.createdAt) } },
        select: { messageId: true },
      });
      if (!spoken) return;
      ownerLines = (await readOwnerSide(conversationId, []))?.ownerLines;
    }
    if (!ownerLines) return;
    const order = { createdAt: open.createdAt, notes: open.notes, items: open.items.map((item) => ({ unitPriceGel: Number(item.unitPriceGel) })) };
    if (!ownerPriceAfterBooking(order, ownerLines)) return;
    // Read the notes again for the write: they are appended to, never written over.
    const latest = await prisma.order.findUnique({ where: { id: open.id }, select: { notes: true } });
    await prisma.order.update({ where: { id: open.id }, data: { notes: appendNote(latest?.notes ?? null, OWNER_PRICE_AFTER_BOOKING_NOTE) } });
  } catch (err) {
    logOnce("owner-price-after-booking", "could not check the order against what the owner typed after it was booked", err);
  }
}

/**
 * Has the customer written something after `answeredUntil` (the newest message of the burst the owner answered) that a
 * turn of the bot will still answer? The detached writers for an owner-answered burst (the silent booking turn and the
 * safety net) act only while the owner's answer is the customer's last word: what the customer wrote after it belongs to
 * a live turn, which reads the whole thread, books what it finds and has its own net behind it. A writer that acted
 * anyway wrote from a reading that turn was about to replace (R2-SILENT-RACE-1).
 *
 * What counts is what a live turn would answer: a row with text, and a blank row only when something is known of a photo
 * or a voice note it carries that is not skipped (hasReadMedia: the sync stores such a message with no text before the
 * webhook's rows exist). A like or a sticker is blank with no media: no turn answers it, so a writer that yielded to it
 * would leave the sale unbooked.
 *
 * Never throws; a read that fails answers "no", and the writer acts as it did before this check existed.
 */
async function customerWroteAfter(conversationId: string, answeredUntil: Date, answeredIds: readonly string[] = []): Promise<boolean> {
  try {
    // Read from the START of the second `answeredUntil` falls in, and judge each row by the latest instant it can have arrived
    // (pageRows.ts customerLatestMs, the claim's own reading): a thread read or the sync stamps a message with the start of its
    // second, so a message that came after the answered one (a webhook's millisecond stamp) can be stored below it
    // (R3-FC2-STAMP-4). The answered messages themselves are left out by id.
    const from = new Date(Math.floor(answeredUntil.getTime() / GRAPH_ROUNDING_MS) * GRAPH_ROUNDING_MS);
    const found = await prisma.message.findMany({
      where: {
        conversationId,
        senderType: "customer",
        createdTime: { gte: from },
        ...(answeredIds.length > 0 ? { messageId: { notIn: [...answeredIds] } } : {}),
      },
      select: { messageId: true, messageText: true, createdTime: true },
    });
    const rows = found.filter((row) => customerLatestMs(row) > answeredUntil.getTime());
    if (rows.some((row) => !isBlankText(row.messageText))) return true;
    if (rows.length === 0) return false;
    // Only blank rows are left. Loaded when first needed, not imported at the top: the queue imports this file, and it
    // registers a handler of its own when it loads (the same reason threadRefresh.ts loads conversationsSync late).
    const [{ hasReadMedia }, media] = await Promise.all([
      import("@/lib/bot/replyQueue"),
      loadMediaByMessage({ messageIds: rows.map((row) => row.messageId) }),
    ]);
    return rows.some((row) =>
      hasReadMedia({ messageId: row.messageId, senderType: "customer", messageText: row.messageText, createdTime: row.createdTime, media: media.get(row.messageId) }),
    );
  } catch (err) {
    logOnce("customer-wrote-after", "could not check whether the customer wrote again before a booking for the owner's answer", err);
    return false;
  }
}

/**
 * What a booking turn can overwrite: the open order's id, its lines (sku, quantity, unit price) and its customer
 * details, or "none". Not the notes or the update time, which change for harmless reasons (a CHECK PRICE line, "Owner
 * answered in the chat"). Undefined when the read fails: no check is made then, and the write goes ahead as before.
 */
async function orderSignature(conversationId: string): Promise<string | undefined> {
  try {
    const order = await getOpenOrderForConversation(conversationId);
    if (!order) return "none";
    const lines = order.items.map((line) => `${line.product.sku}:${line.quantity}:${Number(line.unitPriceGel)}`).sort().join(",");
    return [order.id, lines, order.customerName ?? "", order.customerPhone ?? "", order.deliveryAddress ?? ""].join("|");
  } catch (err) {
    logOnce("order-signature", "could not read the open order to check that it did not change under a booking", err);
    return undefined;
  }
}

/**
 * Why the silent booking turn must not run for this chat, or null (R2-SILENT-REBOOK-1). The net that follows it
 * has guards against re-booking a commitment that was already acted on (a 24-hour horizon, a cancelled order inside
 * it); the silent turn reads a WEEK of the thread, where a delivered or cancelled order's old "ვიყიდი" with its name,
 * phone and address is still in view, and its tool books a new pending order for any complete basket. So no silent
 * turn when:
 *  - the chat has no open order and has a closed one (delivered, or cancelled by anything but the safety net's own
 *    supersede and dismiss) created or closed within the owner-terms week: a buyer who comes back and writes "thanks"
 *    while the owner's price from the first deal is still in view. The net then runs as before, at the catalog price
 *    with CHECK PRICE: a repeat buyer with an owner price gets the catalog price and a flag, not a phantom second order;
 *  - the open order is with Westore: a record_order could only write an attention row for the owner.
 * An open order that is not at Westore does NOT skip it: the silent turn reprices it when the owner priced it later.
 *
 * Never throws; a read that fails runs the turn, as before this check existed.
 */
async function silentTurnSkipReason(conversationId: string): Promise<string | null> {
  try {
    const open = await getOpenOrderForConversation(conversationId);
    if (open) return (await lockingWestoreShipment(prisma, open.id)) ? `order #${open.orderNumber} is with Westore` : null;
    const since = new Date(Date.now() - OWNER_TERMS_MAX_AGE_MS);
    const closed = await prisma.order.findFirst({
      where: {
        conversationId,
        AND: [
          { OR: [{ status: "delivered" }, { status: "cancelled", source: { notIn: ["bot-safety-net-booked", "bot-safety-net-lost"] } }] },
          { OR: [{ createdAt: { gte: since } }, { deliveredAt: { gte: since } }, { cancelledAt: { gte: since } }] },
        ],
      },
      select: { orderNumber: true, status: true },
    });
    return closed ? `the chat has a ${closed.status} order (#${closed.orderNumber}) from the last week` : null;
  } catch (err) {
    logOnce("silent-skip-read", "could not check the chat's other orders before a silent booking turn", err);
    return null;
  }
}

/**
 * BOT_OWNER_SILENT_BOOKING=0 (or off, false, no) is the way back to booking what the owner closed at the catalog
 * price only. Default on. Read on every call, so it works without a restart where the environment is edited live.
 */
function silentBookingEnabled(): boolean {
  return readSwitch("BOT_OWNER_SILENT_BOOKING", true);
}

/**
 * The longest the silent booking turn may take. It holds no lease and no turn slot, but a provider that accepts
 * the request and goes silent must not pin a detached promise for the runtime's five minutes; 45 s is the
 * classifier's own bound (lib/sales/commitmentCheck.ts), and a Sonnet turn with its tool rounds takes a few seconds.
 */
const SILENT_BOOKING_DEADLINE_MS = 45_000;

/**
 * The silent booking turn: the owner answered a customer who committed, in a chat where he also named a price or
 * promised a gift, before the bot's turn could run (or while it was writing). Nothing is sent: the owner's answer
 * stands alone, as decision 2 says. But the bot's turn is the only thing that books orders, and the safety net
 * behind it books the catalog price: the customer was promised 220 in writing and the order, and the courier's
 * cash, said 250 (PT-1, decision 3). So the model gets one turn to book it: the same prompt, history and sales
 * tools as a reply (record_order takes ownerTerms and unitPriceGel, and the code verifies them against the owner's
 * own lines exactly as for a reply), with no photo tool, no cancel_order, and a last section that says nothing it
 * writes is sent. The owner's answer is in the history as an <owner> block; the customer's messages after the
 * burst are not shown.
 *
 * Returns true when the turn changed an order. That is read from the tool's own verdict, kept by a wrapper around
 * record_order, and not from what the loop returns: an answer with no text makes the loop retry three times and then
 * throw, long after the order was written, and a throw must not read as "nothing booked". Never throws: any failure
 * is one log line and the net behind it books the catalog price, as it did before this turn existed.
 *
 * It runs detached, with no lease and no turn slot, and its model call can take as long as the provider likes (the
 * bound is 45 s). Its prompt was built from the thread as it stood when it started, so a write at the end of it is a
 * write from an old reading, beside a live turn that answers what the customer typed meanwhile: the late write
 * restated the older basket over the live turn's (a card back on the shelf, a corrected phone put back) or booked an
 * order for a customer who had just withdrawn (R2-SILENT-RACE-1, R2-XC-1). So right before record_order runs, the
 * wrapper checks two things and refuses the write when either has moved, leaving the order as the newer writer left it:
 *  - the customer has written since the answer this turn is for (`answeredUntil`): the turn that answers THAT message
 *    books, with its own net behind it (no hold and no lease: the owner decided the customer's next message is answered
 *    as usual);
 *  - the open order is no longer the one this turn started from (`orderBefore`, taken before anything was read): a
 *    live turn, the net or a person changed it. This turn's own writes update that expectation.
 * Both fail open: a check that cannot be made does not stop the write.
 */
async function silentBookingTurn(args: {
  conversationId: string;
  customerText: string;
  history: ChatHistory;
  voice: VoiceGate | undefined;
  /** The newest message of the answered burst: what the customer wrote after it is not this turn's to book. */
  answeredUntil?: Date;
  /** The answered burst's own messages, which never count as "the customer wrote again". */
  answeredIds?: readonly string[];
  /** The open order's signature (orderSignature) from before the turn read anything. */
  orderBefore?: string;
}): Promise<boolean> {
  let changedOrder = false;
  try {
    // From the start of catchSaleLeftToOwner when it was taken there, else now: before the prompt is built either way.
    let expected = args.orderBefore ?? (await orderSignature(args.conversationId));
    const conversation = await prisma.conversation.findUnique({ where: { conversationId: args.conversationId }, select: { pageId: true } });
    if (!conversation) return false;
    const { history, voice } = args;
    /** Why a write must not happen now, as the tool result the model reads, or null. */
    const staleWrite = async (): Promise<Record<string, unknown> | null> => {
      if (args.answeredUntil && (await customerWroteAfter(args.conversationId, args.answeredUntil, args.answeredIds))) {
        console.warn(`[sales] silent booking turn for ${args.conversationId}: the customer wrote again, so nothing was written (the turn that answers them books)`);
        return {
          ok: false,
          customerWroteAgain: true,
          instruction: "Nothing was saved: the customer wrote again, and the turn that answers that message books. Do not call record_order again; answer DONE.",
        };
      }
      const now = expected === undefined ? undefined : await orderSignature(args.conversationId);
      if (expected !== undefined && now !== undefined && now !== expected) {
        console.warn(`[sales] silent booking turn for ${args.conversationId}: the chat's order changed while it was working, so nothing was written`);
        return {
          ok: false,
          orderChanged: true,
          instruction:
            "Nothing was saved: this chat's order was changed while you were working (the customer wrote again and was answered, or a person edited it). " +
            "Do not change it and do not call record_order again; answer DONE.",
        };
      }
      return null;
    };
    const tools = salesTools({
      conversationId: args.conversationId,
      channel: "messenger",
      ownerLines: history.ownerInThread ? history.shownOwnerLines : [],
      ...(voice ? { voice } : {}),
    })
      // A turn that books has no business cancelling: only the customer's own words do that, in a turn that answers them.
      .filter((tool) => tool.name !== "cancel_order")
      .map((tool) =>
        tool.name === "record_order"
          ? {
              ...tool,
              execute: async (toolArgs: Record<string, unknown>) => {
                const refused = await staleWrite();
                if (refused) return { content: refused };
                const execution = await tool.execute(toolArgs);
                if ((execution.content as { ok?: unknown } | null)?.ok === true) {
                  changedOrder = true;
                  // This turn's own write is not "the order moved": its next call (the address that was missing) compares with it.
                  expected = await orderSignature(args.conversationId);
                }
                return execution;
              },
            }
          : tool,
      );
    const systemPrompt = await buildSystemPrompt(conversation.pageId, {
      sales: true,
      conversationId: args.conversationId,
      replyLanguage: detectReplyLanguage(args.customerText),
      ownerInThread: history.ownerInThread,
      ...(history.mediaInThread || mentionsMediaNote(args.customerText) ? { media: true } : {}),
      silentOwnerBooking: true,
    });
    await runBotTurn({
      systemPrompt,
      history: history.turns,
      userMessage: ownerMarkersEnabled() ? neutralizeMarkerLookalikes(args.customerText) : args.customerText,
      tools,
      // No isValidReply, no sanitizeReply: what it answers is thrown away, so a stray English word or a Latin
      // spelling must not spend the retries.
      deadlineMs: SILENT_BOOKING_DEADLINE_MS,
    });
  } catch (err) {
    // An answer with no text after a booking is how this turn usually ends (runBotTurn retries it and throws): the
    // order stands, and the line says so instead of reading as a failure.
    console.warn(
      `[sales] silent booking turn for ${args.conversationId} ended with: ${err instanceof Error ? err.message : String(err)} ` +
        `(${changedOrder ? "an order was written before it" : "nothing was written"})`,
    );
  }
  return changedOrder;
}

/**
 * What the owner wrote back, and whether his words about money are not in the price the order carries, go on the
 * order the net or the silent turn left: "Owner answered in the chat: «…»", and CHECK PRICE when the owner typed an
 * amount or a gift in the last week and the order does not carry a price he arranged (checkPriceNoteFor). Appended to
 * a fresh read of the notes, never written over them.
 */
async function annotateOwnerAnswered(orderId: string, args: { ownerText: string; ownerTalkedMoney: boolean }): Promise<void> {
  const quote = args.ownerText.replace(/\s+/g, " ").trim().slice(0, 300);
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { notes: true } });
  let notes = order?.notes ?? null;
  const checkPrice = checkPriceNoteFor({ ownerTalkedMoney: args.ownerTalkedMoney, notes });
  if (!quote && !checkPrice) return;
  if (quote) notes = appendNote(notes, `Owner answered in the chat: «${quote}»`);
  if (checkPrice) notes = appendNote(notes, checkPrice);
  await prisma.order.update({ where: { id: orderId }, data: { notes } });
}

/**
 * The sale safety net for a burst the bot left to the owner.
 *
 * Staying quiet must not lose the order. Since 24 Oct every one of the 16 orders was recorded by
 * the bot (15 by its tool, 1 by the safety net) and none by hand: when the owner closes a sale in
 * the chat — the customer sends name, phone and address, the owner writes "მიღებულია" — nobody
 * enters it anywhere. So the same narrow pass that catches a sale the model forgot to book reads
 * this exchange too, with the owner's reply in the place of the bot's, and books it if the
 * customer committed. It runs once per burst (the caller has already given the messages their
 * attempt rows) and never throws.
 *
 * It books at the catalog price, or the customer's personal one: it has no way to tell which
 * product a number in the owner's reply belongs to — and deriving one from the owner's lines in code
 * would turn a refusal, a six-day-old "only today" or another product's price into a silent under-price.
 * So when the owner typed an amount or a gift anywhere in the last week, a silent booking turn (see
 * silentBookingTurn) runs FIRST: the model reads the owner's lines and books at the price he arranged, through
 * the tool that verifies it. Only when that turn did not book does this fall through to the catalog price, and
 * then the order is marked CHECK PRICE (unless it carries a price the owner arranged): it was booked silently at a
 * price nobody in the chat agreed to, and the order page puts a banner on it. Nothing sends an order to Westore
 * by itself, so the owner sees the note before any parcel goes.
 *
 * Both writers act only while the owner's answer is still the customer's last word (customerWroteAfter): they run
 * detached, with no lease, from a reading of the thread taken at the start, and a live turn that answers what the
 * customer typed after the answer books from the whole thread. If the customer has written since, neither runs (no
 * hold and no change to the claim: the customer's next message is answered as usual, and that turn's own safety net
 * is the backstop). The same check sits in front of record_order inside the silent turn, and in front of the net's
 * write, because the customer can write while either is waiting on its model (R2-SILENT-RACE-1).
 */
export async function catchSaleLeftToOwner(args: {
  conversationId: string;
  messageIds: string[];
  customerText: string;
  ownerMessageId: string | null;
  ownerText: string;
}): Promise<void> {
  try {
    if (!(await isSafetyNetEnabled())) return;
    // Where the owner's answer ends: the newest message of the burst he answered. Taken first, before anything else
    // is read, so that "the customer wrote since" has one meaning for the start, the silent turn and the net.
    const answeredUntil = await lastMessageTime(args.messageIds);
    if (answeredUntil && (await customerWroteAfter(args.conversationId, answeredUntil, args.messageIds))) {
      // Not the silent turn, not the net, and not the after-booking flag: the turn that answers what the customer wrote
      // after the owner reads the whole thread, books from it (at the owner's price when record_order verifies it) and
      // runs the net and the flag itself once it has replied. Every `wait` outcome that carries an owner answer is in
      // this state (the customer is still typing). One line in the log: a sale that is not booked here is booked there.
      console.warn(`[sales] no booking pass for ${args.conversationId} after the owner's answer: the customer wrote again, so the turn that answers them books`);
      return;
    }
    // The order as it stands before the silent turn reads anything it will go by; the turn compares it with the order
    // right before it writes.
    const wantSilent = silentBookingEnabled() && ownerMarkersEnabled();
    const orderBefore = wantSilent ? await orderSignature(args.conversationId) : undefined;
    // No turn of the bot's own here, so the read is made now: what the owner wrote back to the customer
    // is "written by the Page" and a number the owner typed has been seen in writing. Taken before anything
    // that could write a read-back (the silent turn writes none, but the order of reads stays the same).
    const voice = await snapshotVoiceGate(args.conversationId);

    // One marked read of the thread serves the silent booking turn and the CHECK PRICE decision. The customer's
    // messages after the burst are not shown to the silent turn: the owner did not answer them.
    const owner = await readOwnerSide(args.conversationId, args.messageIds, { customerUntil: wantSilent ? answeredUntil : undefined, withMedia: wantSilent });
    const ownerNamedMoney = owner ? ownerMentionedMoneyOrGift(owner.ownerLines) : false;

    // Tier 2 of "book what I promised": the owner's own price, through the tool that verifies it. Not for a buyer whose
    // last order is closed (the net's own re-booking guards apply to that chat) nor for an order that is with Westore.
    // Asked only when the turn would otherwise run, and said once in the journal when it does not: a skipped turn left no trace,
    // and "why was this order booked at the catalog price" is exactly the question the owner asks (R3-XC-SKIPLOG-1).
    const silentWanted = Boolean(owner && wantSilent && owner.ownerInThread && ownerMentionedMoneyOrGift(owner.shownOwnerLines));
    const silentSkipped = silentWanted ? await silentTurnSkipReason(args.conversationId) : null;
    if (silentSkipped) console.info(`[sales] no silent booking turn for ${args.conversationId}: ${silentSkipped}; the safety net books at the catalog price and flags it`);
    if (owner && silentWanted && !silentSkipped) {
      const changed = await silentBookingTurn({ conversationId: args.conversationId, customerText: args.customerText, history: owner, voice, answeredUntil, answeredIds: args.messageIds, orderBefore });
      if (changed) {
        // The model wrote the order, with the customer's details it could read and the price the owner arranged;
        // nothing is left for the net to complete or reprice, and a classifier call would only restate it.
        const order = await getOpenOrderForConversation(args.conversationId);
        if (order) await annotateOwnerAnswered(order.id, { ownerText: args.ownerText, ownerTalkedMoney: ownerNamedMoney });
        return;
      }
    }

    const history = await buildChatHistory(args.conversationId, {
      excludeMessageIds: [...args.messageIds, ...(args.ownerMessageId ? [args.ownerMessageId] : [])],
      since: new Date(Date.now() - COMMITMENT_MAX_AGE_MS),
      ownerMarkers: false,
      mediaMode: "commitment",
    });
    const booked = await recordSaleIfMissed({
      conversationId: args.conversationId,
      channel: "messenger",
      history,
      userMessage: args.customerText,
      botReply: args.ownerText,
      ...(voice ? { phoneGate: phoneGateOf(voice) } : {}),
      // The classifier takes seconds, and a silent turn that was refused falls through to here with the same stale
      // transcript: the net re-asks right before it writes.
      ...(answeredUntil
        ? {
            stillCurrent: async () => {
              const wroteAgain = await customerWroteAfter(args.conversationId, answeredUntil, args.messageIds);
              if (wroteAgain) console.warn(`[sales] safety net for ${args.conversationId}: the customer wrote again while it was reading, so nothing was written (the turn that answers them books)`);
              return !wroteAgain;
            },
          }
        : {}),
    });
    if (!booked) {
      // Nothing booked: the order the chat already has may still have been priced before the owner spoke.
      await flagOwnerPriceAfterBooking(args.conversationId, { ownerLines: owner?.ownerLines });
      return;
    }
    await annotateOwnerAnswered(booked.orderId, { ownerText: args.ownerText, ownerTalkedMoney: ownerNamedMoney });
  } catch (err) {
    console.error("[sales] safety net after an owner answer failed:", err instanceof Error ? err.message : String(err));
  }
}

/** When the newest of these messages was stamped: where the customer's side of the silent turn's history ends. Never throws. */
async function lastMessageTime(messageIds: string[]): Promise<Date | undefined> {
  try {
    const rows = await prisma.message.findMany({ where: { messageId: { in: messageIds } }, select: { messageId: true, createdTime: true } });
    return rows.length > 0 ? new Date(Math.max(...rows.map((row) => row.createdTime.getTime()))) : undefined;
  } catch (err) {
    logOnce("answered-until", "could not read when the answered messages were stamped", err);
    return undefined;
  }
}
