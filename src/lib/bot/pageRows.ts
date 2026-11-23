import { isPageNotice, isThreadStartNotice } from "@/lib/meta/pageNotices";
import { isFallbackReplyText } from "@/lib/bot/fallbackText";
import { readNumber, readSwitch } from "@/lib/bot/switches";

/**
 * Who a Page-side message came from, decided only from what a stored row durably shows: its sender
 * type, its text and its place in the thread. rawJson is deliberately not read — the conversations
 * sync rewrites it with Graph's copy minutes after any writer set it.
 *
 * Why this exists: `page_human` is the default for every Page message the reply log cannot
 * attribute to the bot, so it mixes the owner's typed replies with Meta's own lines ("X replied to an
 * ad.", the ad greeting, an ad question's automatic answer) and the Page's photo labels. As long as
 * those rows reached the database a minute or two late, treating them all alike was harmless. Once
 * they arrive within a second (webhook echoes, the thread read before a claim) a wrong reading costs
 * a customer: an automatic line taken for the owner would end the burst and nobody would answer.
 *
 * So the classification is one-sided on purpose. Only positive evidence makes a row the owner's. A
 * row that might be automatic is treated as automatic, because the two mistakes are not equal: a
 * wrong "owner" silences the bot, a wrong "automatic" only makes the bot answer as it does today.
 *
 * Pure: no database, no clock, no network. The claim path, the history, the pre-send check and the
 * read-only replay (scripts/replay-owner-rules.ts) all run exactly these functions.
 */

export type ThreadRow = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
};

/**
 * bot: the reply log says the bot sent it (or it is the bot's fixed apology). notice: Meta's own line
 * (lib/meta/pageNotices.ts). automation: sent by the Page without a person typing it for this
 * customer. broadcast: sent by Claude's send_message, which the audit log says (lib/bot/broadcasts.ts):
 * the model reads it as plain Page text, and for everything else it is as if it were not there — it
 * answers no customer message, ends no burst, holds no reply back, is no evidence that a person is in
 * the chat and carries no price. owner: everything left.
 */
export type PageKind = "bot" | "notice" | "automation" | "owner" | "broadcast";

/** What a row can be when no broadcast ids were given: only those ids ever make a row a broadcast. */
export type PageKindWithoutBroadcasts = Exclude<PageKind, "broadcast">;

export type ClassifyOptions = {
  /** The customer's profile name: a notice in a language the fixed list lacks opens with it. */
  participantName?: string | null;
  /**
   * Message ids the reply log proves the bot sent (bot_reply_attempt.sentMessageId), whatever their
   * senderType says. In the 12 days before this was written one bot reply was stored as page_human;
   * without this it would read as the owner's word.
   */
  botMessageIds?: ReadonlySet<string>;
  /**
   * Message ids Claude's send_message sent to this chat (lib/bot/broadcasts.ts loadBroadcastMessageIds).
   * They are stored as page_human like the owner's own lines, and a broadcast is not the owner talking
   * to this customer: it answers nothing, and its price stops being the owner's word once its day is
   * over. Rows are plain Page text without them, exactly as before.
   */
  broadcastMessageIds?: ReadonlySet<string>;
};

/**
 * A Page message this soon after the customer's latest one was not typed in answer to it: Meta's
 * automatic lines land a median 2 s after the tap that triggers them (p90 3 s, 24 Oct–3 Nov), and
 * nobody reads and types a reply in under four. Plain milliseconds (readNumber): a typo in .env is the
 * default with a line in the log, not NaN, which read every owner line as automatic without a word.
 */
export const ANSWER_MIN_GAP_MS = readNumber("BOT_ANSWER_MIN_GAP_MS", 4_000, { atLeast: 0 });

/** Graph stamps a message in whole seconds, the webhook in milliseconds: up to a second apart for the same instant. */
export const GRAPH_ROUNDING_MS = 1_000;

/** How far back a sign that a person is in the chat still counts. */
export const OWNER_CONTEXT_MS = 2 * 60_000;

/** The ad greeting is stamped within a second or two of the "replied to an ad" notice it comes with. */
export const THREAD_START_NEAR_MS = 3_000;

/**
 * A chat that an ad, a post or a comment just opened is in Meta's hands for its first minutes: all
 * four automatic answers in the 24 Oct–3 Nov export landed within 10 s of the thread-start notice,
 * while only 1 of the owner's 13 fastest replies fell within 10 minutes of one.
 */
export const AUTOMATIC_OPENING_MS = 10 * 60_000;

/**
 * During that opening an automatic answer can be slow: one landed 7 s after the tap that asked for
 * it, past the 4 s rule, and read as the owner answering. Nobody reads a brand-new chat and types a
 * reply in under ten seconds.
 */
export const OPENING_ANSWER_GAP_MS = 10_000;

// The same prefixes lib/inventory/botTool.ts (photoLabel) and lib/westore/core/setupVideo.ts write.
// Repeated here so this file stays free of the database imports those modules carry;
// pageRows.test.ts fails if either drifts.
const PHOTO_LABEL_PREFIX = "[photo] ";
const VIDEO_LABEL_PREFIX = "[video] ";

/**
 * Text the Page sends without anyone typing it, recognised by its shape. One list, owned by code.
 * Add a line here when a new ad's automatic answer shows up in the replay's "would now be left to
 * the owner" report; the timing rule in classifyPageRows catches most of them, but 1 of the 4
 * automatic answers in the 24 Oct–3 Nov export landed 7 s after the tap, past any timing rule.
 */
export const AUTOMATION_PATTERNS: readonly RegExp[] = [
  // The greeting a Click-to-Messenger ad opens the chat with:
  // "გამარჯობა <profile name>! 👋 <the ad's offer> … რით შეგვიძლია დაგეხმაროთ?" (183 rows, 24 Oct–3 Nov).
  /^გამარჯობა\s+[^\n!]{1,80}!\s*👋/u,
  // Meta's own greeting in Georgian, the twin of "Hi X! Please let us know how we can help you."
  /^გამარჯობა,?\s+[^\n!]{1,80}!\s*გვაცნობეთ, რით შეგვიძლია დაგეხმაროთ\.?$/u,
  // The solar ad's automatic answers to its suggested questions ("რა ღირს?", "როგორ მუშაობს?").
  /^250 ლარში მიიღებთ მზის პანელიან 4G კამერას/u,
  /^მუშაობს მზის ენერგიაზე და SIM ბარათზე/u,
];

/**
 * BOT_OWNER_RULES=0 (or off, false, no) is the way back to the world as it was before the owner's
 * messages were read, and it needs a restart (it is read from the environment). It switches off, together:
 * the thread read before a claim and before a send (threadRefreshEnabled), the storing of echoes
 * (webhookInbox echoMode becomes "log": the page_echo record is still written, no message is stored),
 * the burst rules (bursts end at any Page row again), the hold on a reply when the owner has answered
 * and the owner_answered records.
 *
 * Never the burst walk alone. The old walk (any Page row ends the burst) was measured safe only while
 * Page rows reached the database a minute or two late: 0 customer texts in 12 days had nothing from the
 * Page, because the bot had answered before the sync stored Meta's automatic answer or the owner's
 * line. With the thread read and the echoes still on, such a row lands before the claim, ends the
 * burst, the claim returns nothing and the customer is never answered. What the model is shown is a
 * separate switch, BOT_OWNER_MARKERS.
 *
 * It does not touch the order warnings CHECK PRICE and CHECK OWNER PRICE (reply.ts catchMissedSale,
 * catchSaleLeftToOwner, flagOwnerPriceAfterBooking). They are written whatever any switch says, because with
 * the marks off they are what protects an order from going out at the wrong price. The full rollback is
 * rollback-owner.sh.
 */
export function ownerRulesEnabled(): boolean {
  return readSwitch("BOT_OWNER_RULES", true);
}

function isBlank(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0;
}

/** A photo or video label, or one of the known automatic texts. */
export function isAutomationText(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  if (text.startsWith(PHOTO_LABEL_PREFIX) || text.startsWith(VIDEO_LABEL_PREFIX)) return true;
  const trimmed = text.trim();
  return AUTOMATION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * When a Page message was sent, for classifying it against a customer's millisecond stamp. Graph
 * truncates to the second, so a Page row stamped 15:31:10.000 may have been sent at 15:31:10.700 —
 * after a customer message stamped 15:31:10.400 that it reads as preceding. A whole-second Page stamp
 * therefore counts as the end of its second: right for classifyPageRows, where Meta's automatic answer
 * to a tap is stamped by Graph before the tap and the cost of a wrong guess is only "automatic".
 * NOT for deciding whether the owner answered a customer message (ownerAnswersCustomer): there the
 * same reading would silence the bot on a message that crossed the owner's line.
 */
export function pageStampMs(row: Pick<ThreadRow, "createdTime">): number {
  const ms = row.createdTime.getTime();
  return ms % 1_000 === 0 ? ms + 999 : ms;
}

function isCustomer(row: ThreadRow): boolean {
  return row.senderType === "customer";
}

/** Oldest first; within one instant the customer comes first, as in the history (senderRank). */
function byTime(a: ThreadRow, b: ThreadRow): number {
  const byMs = a.createdTime.getTime() - b.createdTime.getTime();
  if (byMs !== 0) return byMs;
  const rank = Number(!isCustomer(a)) - Number(!isCustomer(b));
  if (rank !== 0) return rank;
  return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
}

/**
 * An owner row someone TYPED. A row with no text is kept as the owner's (it is shown in the history
 * as "sent a photo or file"), but it proves nothing by itself: the bot's own photo is such a row for
 * the instant between Meta accepting it and the label being written, so it never ends a burst,
 * never holds a reply back and never counts as a person being in the chat.
 *
 * Typed text only, on purpose: the history builds what the owner said (the lines, the prices, the
 * terms a promised price is checked against) from this, and a number heard in a voice note is never
 * a price the bot may book. What else answers a customer is ownerRowAnswers.
 */
export function pageRowAnswers(row: ThreadRow, kind: PageKind | undefined): boolean {
  return kind === "owner" && !isBlank(row.messageText);
}

/**
 * What a Page row's media rows say, as far as "did somebody answer by voice" reads them. Structural:
 * lib/bot/mediaCore.ts MediaView is assignable to it, and this file stays free of the media module.
 */
export type SpokenMedia = { kind: string; senderType: string; status: string; text?: string | null; details?: unknown };

/** A thread row that may carry what was understood of its attachments (lib/bot/media.ts). */
export type ThreadRowWithMedia = ThreadRow & { media?: readonly SpokenMedia[] };

function hasSpeech(item: SpokenMedia): boolean {
  if (item.status !== "done" || isBlank(item.text)) return false;
  const speech = typeof item.details === "object" && item.details !== null ? (item.details as { speech?: unknown }).speech : undefined;
  return speech !== "none";
}

/**
 * An owner row with no text that carries a voice note recorded in the Page inbox: positive evidence
 * that a person answered, which a blank row alone is not. The evidence is an audio media row from the
 * Page's side that is still being transcribed or was transcribed with speech in it. The bot never
 * sends audio, so such a row is the owner's or Meta's, never the bot's own. A photo or a file never
 * counts: the bot's own photo is a blank Page row for an instant, and Meta's ad-start attachments are
 * blank Page rows too. With BOT_MEDIA off, or a voice row that was only skipped or failed, there is no
 * evidence and the row answers nothing, as before.
 */
export function pageRowSpoke(row: ThreadRowWithMedia, kind: PageKind | undefined): boolean {
  if (kind !== "owner" || !isBlank(row.messageText)) return false;
  return (row.media ?? []).some(
    (item) => item.kind === "audio" && item.senderType !== "customer" && (item.status === "pending" || hasSpeech(item)),
  );
}

/** Whether this Page row is an answer to the customer: what the owner typed, or a voice note that is positively the owner's. */
export function ownerRowAnswers(row: ThreadRowWithMedia, kind: PageKind | undefined): boolean {
  return pageRowAnswers(row, kind) || pageRowSpoke(row, kind);
}

/** What stands in for a voice-only owner reply wherever its text is quoted: its words are never trusted here, only that it was said. */
export const OWNER_VOICE_TEXT = "[voice message]";

/**
 * The owner's reply as a record or an order note quotes it: what was typed, or OWNER_VOICE_TEXT for a
 * reply that is a voice note, so "the owner answered" is visible on the order and in the safety net's
 * transcript without a machine-heard number being quoted as the owner's word.
 */
export function ownerReplyText(row: ThreadRowWithMedia, kind: PageKind | undefined): string {
  const typed = (row.messageText ?? "").trim();
  return typed || (pageRowSpoke(row, kind) ? OWNER_VOICE_TEXT : "");
}

/**
 * The kind of every Page-side row (customer rows are not in the map). Rows may come in any order.
 *
 * In order, first match wins:
 *  1. the bot's own row (page_bot, proven by the reply log, or the bot's fixed apology);
 *  1b. a message Claude sent for the owner (the audit log's ids): a broadcast;
 *  2. a Meta notice;
 *  3. a photo or video label, or a known automatic text;
 *  4. a row within 3 s either side of a notice that opens a thread (the ad greeting);
 *  5. a row that lands too soon after the customer's latest message to be a typed answer to it —
 *     within 4 s, or within 10 s while the chat is in its automatic opening (a thread-start notice
 *     in the last 10 minutes and nothing typed by the owner since) — plus a second of Graph
 *     rounding, unless a person was plainly in the chat:
 *       a. the owner typed within the last 2 minutes; or
 *       b. the customer had already written 4 s to 2 min earlier, so the owner could have been
 *          typing an answer to that — counted only outside the automatic opening and when nothing
 *          automatic was sent in the last 2 minutes;
 *  6. everything else is the owner's.
 *
 * 5b on its own would be wrong in exactly the chats that matter most: a customer who taps two of an
 * ad's suggested questions "had already written", and the automatic answer to the second tap would
 * read as the owner — the bot's reply to the first would be dropped and the second left unanswered.
 */
// Two signatures because "broadcast" can only come out when the ids were passed in: a caller that
// passes none gets the four kinds it always had (scripts/replay-owner-rules.ts types exactly those).
export function classifyPageRows(
  rows: readonly ThreadRow[],
  opts?: ClassifyOptions & { broadcastMessageIds?: undefined },
): Map<string, PageKindWithoutBroadcasts>;
export function classifyPageRows(rows: readonly ThreadRow[], opts: ClassifyOptions): Map<string, PageKind>;
export function classifyPageRows(rows: readonly ThreadRow[], opts: ClassifyOptions = {}): Map<string, PageKind> {
  const ordered = [...rows].sort(byTime);
  const kinds = new Map<string, PageKind>();
  const customerTimes = ordered.filter(isCustomer).map((row) => row.createdTime.getTime());
  const threadStarts = ordered
    .filter((row) => !isCustomer(row) && isThreadStartNotice(row.messageText))
    .map((row) => row.createdTime.getTime());

  /** Page rows already classified, oldest first: what came from the Page before the row in hand. */
  const earlier: { row: ThreadRow; kind: PageKind; stamp: number }[] = [];

  for (const row of ordered) {
    if (isCustomer(row)) continue;
    const kind = classifyOne(row);
    kinds.set(row.messageId, kind);
    earlier.push({ row, kind, stamp: pageStampMs(row) });
  }
  return kinds;

  function classifyOne(row: ThreadRow): PageKind {
    if (row.senderType === "page_bot" || opts.botMessageIds?.has(row.messageId)) return "bot";
    // The apology is the bot's whatever the row says: a turn that died between the send and its
    // bookkeeping leaves it as the Page's, and "a team member will contact you" must never read as
    // the owner promising a call — or as the owner answering the customer.
    if (isFallbackReplyText(row.messageText)) return "bot";
    // Before every timing rule: a broadcast is nobody typing to this customer, whenever it landed.
    if (opts.broadcastMessageIds?.has(row.messageId)) return "broadcast";
    if (isPageNotice(row.messageText, opts.participantName)) return "notice";
    if (isAutomationText(row.messageText)) return "automation";

    // Under four seconds apart: three on Graph's whole-second stamps, and the fraction of a second a
    // webhook stamp adds when only one of the two rows came through Graph.
    const raw = row.createdTime.getTime();
    if (threadStarts.some((start) => Math.abs(raw - start) < THREAD_START_NEAR_MS + GRAPH_ROUNDING_MS)) {
      return "automation";
    }

    const stamp = pageStampMs(row);
    const ownerTyped = earlier.filter((page) => pageRowAnswers(page.row, page.kind));
    const opening = threadStarts.some(
      (start) =>
        start <= stamp &&
        stamp - start <= AUTOMATIC_OPENING_MS &&
        !ownerTyped.some((page) => page.stamp > start),
    );

    const before = customerTimes.filter((time) => time <= stamp);
    const latest = before.length > 0 ? before[before.length - 1] : null;
    const tooSoon = (opening ? OPENING_ANSWER_GAP_MS : ANSWER_MIN_GAP_MS) + GRAPH_ROUNDING_MS;
    if (latest === null || stamp - latest > tooSoon) return "owner";

    if (ownerTyped.some((page) => stamp - page.stamp <= OWNER_CONTEXT_MS)) return "owner";
    if (opening) return "automation";
    if (earlier.some((page) => page.kind === "automation" && stamp - page.stamp <= OWNER_CONTEXT_MS)) return "automation";

    const hadWrittenEarlier = before.slice(0, -1).some((time) => {
      const age = stamp - time;
      return age >= ANSWER_MIN_GAP_MS && age <= OWNER_CONTEXT_MS;
    });
    return hadWrittenEarlier ? "owner" : "automation";
  }
}

/**
 * The newest row that answers the customer, or null: what the owner typed, or a voice note that is
 * positively the owner's (pageRowSpoke; a row only carries that evidence when its media rows were
 * attached, which they are only with BOT_MEDIA on). "The owner answered" is measured against this
 * row: it answers every customer message it is stamped after (ownerAnswersCustomer).
 */
export function latestOwnerAnswer<T extends ThreadRowWithMedia>(rows: readonly T[], kinds: ReadonlyMap<string, PageKind>): T | null {
  let newest: T | null = null;
  for (const row of rows) {
    if (isCustomer(row) || !ownerRowAnswers(row, kinds.get(row.messageId))) continue;
    // The raw stamps: the answer is measured from the START of a Graph second (see ownerAnswersCustomer).
    if (!newest || row.createdTime.getTime() > newest.createdTime.getTime()) newest = row;
  }
  return newest;
}

/**
 * Epoch ms the owner's newest reply is stamped at (a Graph stamp is the START of its second); 0 when
 * the owner answered nothing. Read it only through ownerAnswersCustomer.
 * No "minus 4 s" here: half of the owner's real replies land within 4 s of the customer's latest
 * fragment while answering the question before it (11 of 22, 24 Oct–3 Nov), and a time rule left
 * that last fragment to be answered alone by the bot a moment later.
 */
export function answeredCutoff(rows: readonly ThreadRowWithMedia[], kinds: ReadonlyMap<string, PageKind>): number {
  const newest = latestOwnerAnswer(rows, kinds);
  return newest ? newest.createdTime.getTime() : 0;
}

/**
 * The latest instant a customer message can have arrived. A whole-second stamp is Graph's truncation
 * (or a webhook event that landed exactly on a second): the message may have come anywhere in it.
 */
export function customerLatestMs(row: Pick<ThreadRow, "createdTime">): number {
  const ms = row.createdTime.getTime();
  return ms % GRAPH_ROUNDING_MS === 0 ? ms + GRAPH_ROUNDING_MS - 1 : ms;
}

/**
 * Whether an owner reply stamped `ownerStampMs` answers this customer message: only when it is stamped
 * strictly after the latest instant the message can have arrived. A Graph-stamped owner row counts from
 * the START of its second here, never the end: nobody reads and answers a message that landed in the
 * same second, so an ambiguous pair reads as "not answered" and the bot answers it, as it always has
 * (a wrong "owner" silences the bot; see the header). Real chats, 24 Oct–3 Nov: a customer message
 * shared the second of an owner's line 3 times; the 2 questions among them were ones that line did
 * not address. The one predicate for the burst walk, the list of answered messages and the check
 * before the send: with two readings a message can fall between them, and the claim and a whole
 * model turn would run only for the send to be held back.
 */
export function ownerAnswersCustomer(ownerStampMs: number, customer: Pick<ThreadRow, "createdTime">): boolean {
  return ownerStampMs > customerLatestMs(customer);
}

// --- The owner tag ----------------------------------------------------------------------------

/**
 * Owner lines reach the model as <owner when="…">…</owner> inside its own earlier turns, and the
 * prompt gives that tag authority over the catalog. So nothing but this code may ever produce it:
 * every stored text is neutralised first and only then wrapped (escape, then wrap), and a reply
 * that contains the tag is never sent.
 */
export const OWNER_TAG_NAME = "owner";

// Every bracket a reader could take for "<": ASCII, full-width, small-form, a single guillemet, the
// CJK and mathematical angle brackets. And the letters a customer could swap in to dodge an exact
// match: Cyrillic and Greek look-alikes, full-width Latin, spaces or zero-width characters between.
const BRACKET = "[<＜﹤‹〈《⟨❬❮˂]";
const GAP = "[\\s\\u200b-\\u200d\\u2060\\ufeff]*";
// The slash is a MANDATORY character inside an optional group, so two unbounded GAP loops are never
// adjacent: written as GAP, an optional slash, GAP, a run of k gap characters could be split between the
// two loops in k ways and the cost was quadratic — one crafted customer message ("<" and 20,000
// zero-width spaces) blocked the whole Node process for seconds, and every later turn in that chat
// neutralised the stored row again. The same strings match and the same text is produced.
const SLASH = "[/／⁄∕]";
const LETTERS = ["[oоοｏ]", "[wｗ]", "[nｎ]", "[eеεｅ]", "[rｒ]"].join(GAP);
const TAG_LOOKALIKE = `(${BRACKET})(${GAP}(?:${SLASH}${GAP})?${LETTERS})`;

/** True when the text holds the owner tag or anything that could pass for it. */
export function containsOwnerTag(text: string | null | undefined): boolean {
  return typeof text === "string" && new RegExp(TAG_LOOKALIKE, "iu").test(text);
}

/**
 * The text with every owner-tag look-alike made harmless ("<owner" → "&lt;owner"). Applied to every
 * row — customer, bot and owner alike — and to the burst text, so a customer who types the tag, or
 * gets the bot to repeat it, never ends up with a line the model reads as the owner's.
 */
export function neutralizeOwnerTags(text: string): string {
  return text.replace(new RegExp(TAG_LOOKALIKE, "giu"), "&lt;$2");
}

// What neutralizeOwnerTags itself writes ("&lt;owner"), in any of the ways HTML spells "<": a model
// that has read its own history may copy the escaped form into a reply, and a reader of HTML takes it
// back for the bracket. With or without the semicolon, any number of leading zeros, and whatever
// character follows: "&ltowner>" and "&#60owner>" read as "<owner>" too, so a letter glued to the escape
// must not hide it. The one thing after "&#60" or "&#x3c" that makes it another character is more digits:
// a decimal escape runs over every digit after it and a hex one over every hex digit ("&#600;" is U+0258,
// "&#x3cc;" is U+03CC). "&lt" has no such continuation a reply could mean (its longer names, such as
// "&ltimes;", need their semicolon), so it counts whatever follows.
const ESCAPED_BRACKET = /&(?:lt|#0*60(?![0-9])|#x0*3c(?![0-9a-f]))/i;
const ANY_BRACKET = new RegExp(BRACKET, "u");

/**
 * True when the text holds an opening angle bracket in any form a reader could take for one (the
 * BRACKET characters above) or an HTML escape of "<". For what the bot is about to SEND: no reply
 * the customer is meant to read needs one, and a look-alike of the owner tag that gets as far as an
 * assistant turn is the one place the tag has authority. Deliberately not containsOwnerTag, which must
 * keep passing the neutraliser's own "&lt;owner" output.
 */
export function containsAngleBracket(text: string | null | undefined): boolean {
  return typeof text === "string" && (ANY_BRACKET.test(text) || ESCAPED_BRACKET.test(text));
}

// The bot's own retry note ("[Internal note — NOT from the customer. The customer has seen nothing: your
// draft reply was blocked …") is the one thing it sends the model as a user turn that says it is not the
// customer. Typed by a customer it would be read the same way, so its opening is made harmless wherever
// customer text is: the bracket becomes "(" and the words are left. Case, spaces, zero-width characters
// and full-width brackets are all the same note; every gap run sits between mandatory characters, so
// the cost stays linear.
const NOTE_SPACE = "[\\s\\u200b-\\u200d\\u2060\\ufeff]+";
const NOTE_OPENER = new RegExp(
  `([\\[［【〔⟦])(?=${GAP}${[..."internal"].join(GAP)}${NOTE_SPACE}${[..."note"].join(GAP)})`,
  "giu",
);

/** The text with the opening of the bot's retry note made harmless ("[Internal note" → "(Internal note"). */
export function neutralizeInternalNote(text: string): string {
  return text.replace(NOTE_OPENER, "(");
}

/**
 * Everything in customer-written (or Page-written) text that could pass for something only this code
 * writes: the owner tag and the retry note. One function, applied wherever neutralizeOwnerTags was and
 * under the same switch (BOT_OWNER_MARKERS): with it off, the text reaches the model as it always did.
 */
export function neutralizeMarkerLookalikes(text: string): string {
  return neutralizeInternalNote(neutralizeOwnerTags(text));
}

/** Tbilisi keeps UTC+4 all year; "today" and "yesterday" are the shop's calendar days. */
const TBILISI_OFFSET_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;

function tbilisiDay(ms: number): number {
  return Math.floor((ms + TBILISI_OFFSET_MS) / DAY_MS);
}

/**
 * How long ago the owner wrote, for the tag. An owner line keeps its authority for the week the
 * history covers, so "ხვალ მოგიტანთ" has to carry the day it was said or it would mean tomorrow
 * on every one of those days.
 */
export function ownerWhen(at: Date, now: Date): string {
  const days = Math.max(0, tbilisiDay(now.getTime()) - tbilisiDay(at.getTime()));
  if (days === 0) return "today";
  return days === 1 ? "yesterday" : `${days} days ago`;
}

/** One run of owner lines as the model sees it. `text` must already be neutralised. */
export function wrapOwnerLines(text: string, when: string): string {
  return `<${OWNER_TAG_NAME} when="${when}">${text}</${OWNER_TAG_NAME}>`;
}

const LEADING_OPEN_TAG = /^\s*<\s*owner\b[^>\n]{0,80}>/i;
const CLOSE_TAG = /<\s*\/\s*owner\s*>/i;

/**
 * A reply that opens with the owner tag, with the tag taken off and the words kept. The model sees
 * its own earlier turns start with the tag and now and then opens a reply the same way; the words
 * inside are its answer, so they are sent and only the wrapper goes. A tag anywhere else is left
 * for the validator to reject.
 */
export function stripLeadingOwnerTag(text: string): { text: string; note?: string } {
  const open = LEADING_OPEN_TAG.exec(text);
  if (!open) return { text };
  const rest = text.slice(open[0].length);
  const close = CLOSE_TAG.exec(rest);
  const cleaned = (close ? `${rest.slice(0, close.index)}${rest.slice(close.index + close[0].length)}` : rest).trim();
  if (!cleaned) return { text };
  return { text: cleaned, note: "stripped a leading <owner> tag before sending" };
}

// --- Prices the owner quoted --------------------------------------------------------------------

// A Georgian mobile number as it is typed: "592 221 684", "592-22-16-84", "+995 592 22 16 84", "(592) 22 16 84",
// "592221684". Nine digits, grouped 3-3 after the prefix or 2-2-2, so a price written right after a number
// ("592 221 684 220-ად") is not swallowed with it. 221 in the real owner line "592 221 684" sat inside the solar
// kit's 125-250 window and verified a price.
const PHONE_SHAPED = /(?<![\d.,])(?:\+?\s*995[\s-]*)?\(?5\d{2}\)?(?:[\s-]*\d{3}[\s-]*\d{3}|[\s-]*\d{2}[\s-]*\d{2}[\s-]*\d{2})(?!\d)/g;

// A number the owner gave a unit that is not money: a card's size, a viewing angle, a duration, a length.
// "დღეს" (today) is not a duration: "250-ის მაგივრად 220 დღეს" is a price. "მ" (metres) is only a unit when
// no Georgian letter follows it ("220 მოგცემთ" is a price). "ცალ" (pieces) is deliberately not here: a quantity
// is a small number no price floor lets through, while "220 ცალზე" is a price per piece.
const NON_MONEY_UNIT = "(?:GB|MB|TB|MP|mAh|გბ|მბ|ტბ|მპ|°|%|დღ(?!ეს)|თვ(?:ე|ის|ით)|წ(?:ელ|ლ)|სმ|მმ|კგ|ვტ|მ(?![ა-ჿ])|days?|months?|years?|cm|mm|kg)";
const NUMBER_WITH_UNIT = new RegExp(`(?<![\\d.,])\\d+(?:[.,]\\d+)?\\s*${NON_MONEY_UNIT}`, "giu");

/**
 * The text with the digits that are not money taken out: a phone number, and a number glued to a unit that is
 * not a currency ("128GB", "150°", "180 დღე"). What is left is what a price can be read from. One function for
 * both readers of the owner's lines: the price the bot may book (lib/sales/ownerTerms.ts) and the prices it
 * may quote (ownerQuotedPrices below).
 */
export function withoutNonMoneyNumbers(text: string): string {
  return text.replace(PHONE_SHAPED, " ").replace(NUMBER_WITH_UNIT, " ");
}

const CURRENCY = "(?:₾|ლარ|lari|gel)";
const QUOTED_PRICE_PATTERNS: readonly RegExp[] = [
  // "220 ₾", "220 ლარი", "240 ლარად", "220-ლარიანი", "129.50 gel"
  new RegExp(`(?<![\\d.,])(\\d{1,5})(?:[.,]\\d{1,2})?\\s*-?\\s*${CURRENCY}`, "giu"),
  // "₾220"
  new RegExp(`${CURRENCY}\\s*-?\\s*(\\d{1,5})(?!\\d)`, "giu"),
  // "220-ად", "220ად": "for 220", how a price is most often promised in a chat.
  /(?<![\d.,])(\d{2,5})\s*-?\s*ად(?![ა-ჿ])/gu,
  // No currency sign, but a price word right beside the number: the owner types "ფასი 220 იქნება", "კარგი, 220 იყოს",
  // "250-ის მაგივრად 220" as often as "220 ლარი" (NET-5). Two to four digits and only these words: "10 საათზე იქნება"
  // and "2 დღეში იქნება" name no price, and a number followed by another group of digits is a phone number.
  /ფას(?:ი|ია|ად|ს)(?![ა-ჿ])\s*[:\-]?\s*(?:არის\s+|იქნება\s+|იყოს\s+)?(\d{2,4})(?![\d.,]?\d)(?!\s+\d)/gu,
  /(?<![\d.,])(\d{2,4})(?![\d.,]?\d)\s*-?\s*(?:ღირს|გახდება|იყოს)(?![ა-ჿ])/gu,
  /(?:მაგივრად|ნაცვლად)\s*(\d{2,4})(?![\d.,]?\d)/gu,
];

/**
 * The amounts in GEL an owner line names as a price, whole lari, each once. Only numbers written as
 * money: a phone number, a quantity, a size or a date is not a price the bot may then quote.
 */
export function ownerQuotedPrices(text: string | null | undefined): number[] {
  if (typeof text !== "string") return [];
  const money = withoutNonMoneyNumbers(text);
  const found = new Set<number>();
  for (const pattern of QUOTED_PRICE_PATTERNS) {
    for (const match of money.matchAll(pattern)) {
      const amount = Number(match[1]);
      if (Number.isFinite(amount) && amount > 0) found.add(amount);
    }
  }
  return [...found];
}
