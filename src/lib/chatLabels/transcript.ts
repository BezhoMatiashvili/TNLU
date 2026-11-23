import { scrubForModel } from "@/lib/competitors/customerVoice";
import { META_NOTICES } from "@/lib/meta/pageNotices";
import { renderMessage, type MediaView } from "@/lib/bot/mediaCore";

/**
 * The Jev state of one chat, the text CHAT_QUESTIONS (taxonomy.ts) are answered about: the
 * messages of its latest episode (facts.ts episodeStartOf) oldest → newest with who said them,
 * the orders saved in that episode, and, as context only, the orders from before it. Pure: rows
 * in, state out, so exactly what leaves for the model is unit-tested.
 *
 * What it keeps out or shortens:
 *   - the messages before the episode: one note says how many there were and until when;
 *   - phone numbers and e-mails, masked by scrubForModel (the same masking customer voice uses);
 *   - the customer's name, masked as "[customer]" (nameMasker). Delivery addresses are NOT masked:
 *     a street and a town have no fixed form to recognise, and whether the customer gave one is
 *     part of what the label judges (hot_lead);
 *   - messages with no text. A customer's photo or sticker becomes "[photo]" / "[sticker]" /
 *     "[attachment]" only when the row shows one: the webhook stores the Messenger event (with
 *     its attachments) and, for a message without text, a Georgian placeholder text. The
 *     conversations sync asks Graph for from,message,created_time only, so its rows carry no
 *     attachment at all and an empty one is skipped. Where the bot has looked at the message's
 *     photos and voice notes (lib/bot/media.ts, passed in as `media`) that is what counts instead:
 *     a transcribed voice note is words the sender said, and a photo is "[photo]" whatever the row
 *     itself shows;
 *   - Meta's own lines in the thread ("X replied to an ad.", the instant greeting, "X assigned
 *     this conversation to Y."): a short note without the customer's name, or nothing;
 *   - the middle of a very long chat. Its ending decides the outcome (did they order, was the
 *     last question answered) and its first customer message says what they came for, so a chat
 *     over the budget keeps those two and says how many messages were left out — unlike
 *     fitJevState (lib/competitors/analyze.ts), which keeps the head of every text.
 */

export type Speaker = "customer" | "bot" | "owner";
export type TranscriptLine = { who: Speaker | "note"; text: string };

/** What the transcript reads of a message's photo or voice note (a message_media row). */
export type TranscriptMedia = Pick<MediaView, "kind" | "status" | "position" | "reason" | "text" | "details">;

/**
 * The Message columns the transcript reads. senderType: customer | page_bot | page_human. `media` is
 * what the bot understood of the message's photos and voice notes, when it was asked for (facts.ts).
 */
export type TranscriptMessage = { senderType: string; messageText: string | null; rawJson: unknown; media?: readonly TranscriptMedia[] };

/** An order saved from the chat (test orders already left out), with what it contained. */
export type ChatOrder = { orderNumber: number; status: string; totalGel: number; items: string[] };

/** An order from before the chat's latest episode: context for Jev, never the label. `day`: Tbilisi day it was booked. */
export type EarlierOrder = { orderNumber: number; status: string; day: string; items: string[] };

/** `earlierOrders` only when there are some, so a one-episode chat's state is unchanged. */
export type ChatState = { messages: TranscriptLine[]; orders: ChatOrder[]; earlierOrders?: EarlierOrder[] };

/** The whole state stays under this: Jev's input cap is ~32.8k tokens, and CHAT_QUESTIONS add ~1.3k. */
export const TRANSCRIPT_BUDGET_TOKENS = 12_000;
/** No single message takes more than this; a pasted wall of text keeps its start. */
export const MAX_MESSAGE_CHARS = 2_000;
/** A clipped chat keeps everything before its first customer message when that costs at most this. */
const MAX_OPENING_TOKENS = 1_000;

const SPEAKERS: Readonly<Record<string, Speaker>> = { customer: "customer", page_bot: "bot", page_human: "owner" };

const GEORGIAN = /[Ⴀ-ჿᲐ-Ჿ]/g;

/**
 * estimateJevTokens of lib/competitors/analyze.ts, copied so this module doesn't load sharp and
 * the ffmpeg helpers with it (transcript.test.ts checks the two agree): Georgian costs ~0.9
 * tokens a character, everything else ~0.3.
 */
export function estimateJevTokens(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  const georgian = (text.match(GEORGIAN) ?? []).length;
  return Math.ceil(georgian * 0.9 + (text.length - georgian) * 0.3);
}

// ─── One message ─────────────────────────────────────────────────────────────────────────

type AttachmentTag = "[photo]" | "[sticker]" | "[attachment]";

/**
 * kind "text": typed text, raw (unscrubbed — facts.ts looks for a phone number in it).
 * kind "attachment": a message that only carried a photo, sticker or file.
 * kind "notice": a line Meta wrote, rewritten as a nameless note.
 */
export type MessageView =
  | { kind: "text"; who: Speaker; text: string }
  | { kind: "attachment"; who: Speaker; text: AttachmentTag }
  | { kind: "notice"; who: "note"; text: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const hasText = (value: unknown) => typeof value === "string" && value.trim().length > 0;

/** Messenger webhook attachments: { type: image|video|audio|file|location|fallback, payload: { url, sticker_id } }. */
function webhookTag(list: unknown[]): AttachmentTag | null {
  const items = list.filter(isRecord);
  if (items.length === 0) return null;
  const real = items.filter((a) => !(isRecord(a.payload) && a.payload.sticker_id != null));
  if (real.length === 0) return "[sticker]";
  return real.every((a) => a.type === "image") ? "[photo]" : "[attachment]";
}

/** Graph `attachments{mime_type,…}`, for a reader that asks for them (the sync doesn't, today). */
function graphTag(list: unknown[]): AttachmentTag | null {
  const items = list.filter(isRecord);
  if (items.length === 0) return null;
  const image = (a: Record<string, unknown>) => (typeof a.mime_type === "string" && a.mime_type.startsWith("image/")) || a.image_data != null;
  return items.every(image) ? "[photo]" : "[attachment]";
}

/** What a stored message without typed text carried, when its rawJson shows it. Exported for tests. */
export function attachmentTag(rawJson: unknown): AttachmentTag | null {
  if (!isRecord(rawJson)) return null;
  const message = rawJson.message;
  // The webhook stores the whole event: { sender, recipient, timestamp, message: { mid, text?, attachments? } }.
  if (isRecord(message)) {
    if (hasText(message.text)) return null;
    return Array.isArray(message.attachments) ? webhookTag(message.attachments) : null;
  }
  // A Graph message: { id, from, message: "text", created_time, attachments?: { data } , sticker? }.
  if (hasText(message)) return null;
  if (hasText(rawJson.sticker)) return "[sticker]";
  const data = isRecord(rawJson.attachments) ? rawJson.attachments.data : undefined;
  return Array.isArray(data) ? graphTag(data) : null;
}

/**
 * The text the webhook stores for a customer message that had none (attachmentPlaceholder in
 * lib/bot/webhookInbox.ts: "[მომხმარებელმა გამოგზავნა: ფოტო — …]", "[მომხმარებელმა გააზიარა
 * ბმული …]"). The conversations sync later overwrites rawJson with Graph's attachment-less copy
 * but keeps this text, so the text itself must be recognised: it is a note to the bot, not words
 * the customer typed.
 */
const PLACEHOLDER = /^\[მომხმარებელმა (?:გამოგზავნა|გააზიარა)/;
const PHOTO_PLACEHOLDER = /^\[მომხმარებელმა გამოგზავნა: ფოტო(?: —|\])/;

/**
 * Meta's own lines, stored like messages (thousands: "X replied to an ad." opens most ad chats).
 * They carry the customer's name and ask nothing, so each becomes a nameless note, or is dropped
 * (null) when it is inbox bookkeeping. The greeting matters: without the note, Jev reads an
 * automatic "how can we help you?" as the shop having answered.
 */
// The list itself lives in lib/meta/pageNotices.ts, shared with the bot's reply path.
const NOTICES = META_NOTICES;

const EPOCH = new Date(0);
const PHOTOS_ONLY = /^\[photo\](?:\n\[photo\])*$/;

/**
 * A message whose photos and voice notes were looked at, as the transcript shows it: typed words and
 * what a voice note said are text — the sender said them — each transcript marked as machine-written,
 * and anything else the message carried is a bare tag. The reply path's own renderer does the work
 * (mode "label": a photo's description and the text read off it are left out, because a screenshot
 * that says "ვიყიდი" is not the customer saying it), so the notes are written once. Null when the
 * media says nothing, and the row is then read as it always was.
 */
function viewMedia(message: TranscriptMessage, who: Speaker): MessageView | null {
  if (!message.media || message.media.length === 0) return null;
  const shown = renderMessage(
    { senderType: message.senderType, messageText: message.messageText, createdTime: EPOCH },
    message.media.map((item): MediaView => ({
      ...item,
      id: "",
      messageId: "",
      senderType: message.senderType,
      attempts: 0,
      startedAt: null,
      createdAt: EPOCH,
    })),
    "label",
  );
  if (shown.text === "") return null;
  if (shown.typed !== "" || shown.voice.length > 0) return { kind: "text", who, text: shown.text };
  return { kind: "attachment", who, text: PHOTOS_ONLY.test(shown.text) ? "[photo]" : "[attachment]" };
}

/** One stored message as the transcript and the facts see it; null = not shown (empty, or bookkeeping). */
export function viewMessage(message: TranscriptMessage): MessageView | null {
  const who = Object.prototype.hasOwnProperty.call(SPEAKERS, message.senderType) ? SPEAKERS[message.senderType] : undefined;
  if (!who) return null;
  // First: the webhook's copy of a voice note says "an attachment", and that must not be all it says.
  const heard = viewMedia(message, who);
  if (heard) return heard;
  const tag = attachmentTag(message.rawJson);
  if (tag) return { kind: "attachment", who, text: tag };
  const text = (message.messageText ?? "").trim();
  if (!text) return null;
  if (PLACEHOLDER.test(text)) return { kind: "attachment", who, text: PHOTO_PLACEHOLDER.test(text) ? "[photo]" : "[attachment]" };
  for (const { re, note } of NOTICES) {
    if (re.test(text)) return note === null ? null : { kind: "notice", who: "note", text: note };
  }
  return { kind: "text", who, text };
}

/** Words the customer typed (not a photo, not a Meta notice): what customerMessageCount counts. */
export function isCustomerText(view: MessageView | null): view is { kind: "text"; who: "customer"; text: string } {
  return view?.kind === "text" && view.who === "customer";
}

// ─── The customer's name ─────────────────────────────────────────────────────────────────

/** What a word of the customer's name becomes in the state. */
export const NAME_MASK = "[customer]";

/** Words of a name shorter than this are initials, or too likely to be part of other words. */
const MIN_NAME_LETTERS = 3;

/** Meta's placeholder for a profile it won't show ("Facebook user", 95 chats): no name to mask. */
const NOT_NAMES: ReadonlySet<string> = new Set(["facebook", "user", "instagram", "messenger"]);

/**
 * Latin letters as Georgians write their names in them, to the Georgian letters they stand for
 * (digraphs first; one Latin letter can be two Georgian ones). Most profiles are in Latin
 * ("Giorgi Beridze") while the customer types "გიორგი ბერიძე" for the delivery: in the 10/31 dump
 * 298 chats had the Georgian form of their Latin profile name in the text, and only 80 have an
 * order whose customerName would cover it.
 */
const LATIN_TO_GEORGIAN: readonly (readonly [string, string])[] = [
  ["sh", "შ"], ["ch", "[ჩჭ]"], ["kh", "ხ"], ["gh", "ღ"], ["zh", "ჟ"], ["ts", "[ცწ]"], ["dz", "ძ"],
  ["a", "ა"], ["b", "ბ"], ["c", "[ცჩ]"], ["d", "დ"], ["e", "ე"], ["f", "ფ"], ["g", "გ"], ["h", "ჰ"],
  ["i", "ი"], ["j", "ჯ"], ["k", "[კქ]"], ["l", "ლ"], ["m", "მ"], ["n", "ნ"], ["o", "ო"], ["p", "[პფ]"],
  ["q", "[ქყ]"], ["r", "რ"], ["s", "ს"], ["t", "[თტ]"], ["u", "უ"], ["v", "ვ"], ["w", "წ"], ["x", "ხ"],
  ["y", "ი"], ["z", "ზ"],
];

/**
 * Georgian case endings and postpositions a name takes in a sentence (გიორგის, ნინომ, ბერიძესთან).
 * A name ending in ი or ე can also drop it before them (ლევანი → ლევანს, ბერიძე → ბერიძის).
 */
const GEORGIAN_ENDINGS = "(?:ისთვის|სთვის|სთან|თან|ის|ით|ად|მა|ზე|ში|ს|მ)";
const GEORGIAN_WORD = /^[ა-ჿᲐ-Ჿ]+$/u;
/** Letters, marks and digits: a name word only matches whole, never inside another word. */
const NOT_WORD_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}])";
const NOT_WORD_AFTER = "(?![\\p{L}\\p{M}\\p{N}])";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A Latin name word in Georgian letters, one regex unit per letter; null when it has a letter the table lacks. */
function georgianUnits(word: string): string[] | null {
  const units: string[] = [];
  let i = 0;
  outer: while (i < word.length) {
    for (const [latin, georgian] of LATIN_TO_GEORGIAN) {
      if (word.startsWith(latin, i)) {
        units.push(georgian);
        i += latin.length;
        continue outer;
      }
    }
    return null;
  }
  return units;
}

/** The word, and the forms it takes in a Georgian sentence. `units`: one regex unit per Georgian letter. */
function georgianForms(units: readonly string[]): string[] {
  const forms = [`${units.join("")}${GEORGIAN_ENDINGS}?`];
  const last = units.at(-1);
  if ((last === "ი" || last === "ე") && units.length - 1 >= MIN_NAME_LETTERS) forms.push(`${units.slice(0, -1).join("")}${GEORGIAN_ENDINGS}`);
  return forms;
}

/**
 * The words of the customer's names (Conversation.participantName, the names orders were booked
 * under) that are masked: letters only, at least 3 of them, lower-cased, once each. Pure.
 */
export function nameWords(names: readonly (string | null | undefined)[]): string[] {
  const words = new Set<string>();
  for (const name of names) {
    for (const word of (name ?? "").toLowerCase().split(/[^\p{L}\p{M}]+/u)) {
      if ([...word].length >= MIN_NAME_LETTERS && !NOT_NAMES.has(word)) words.add(word);
    }
  }
  return [...words];
}

/**
 * Replaces the customer's name with NAME_MASK wherever it is written: any letter case, the Latin
 * profile name also in Georgian letters, a Georgian name also in its case forms. Best effort: a
 * name spelled another way (David for დავით) or a nickname still goes through. Pure.
 */
export function nameMasker(names: readonly (string | null | undefined)[]): (text: string) => string {
  const patterns = new Set<string>();
  for (const word of nameWords(names)) {
    if (GEORGIAN_WORD.test(word)) {
      for (const form of georgianForms([...word])) patterns.add(form);
      continue;
    }
    patterns.add(escapeRegExp(word));
    const units = /^[a-z]+$/.test(word) ? georgianUnits(word) : null;
    if (units) for (const form of georgianForms(units)) patterns.add(form);
  }
  if (patterns.size === 0) return (text) => text;
  const re = new RegExp(`${NOT_WORD_BEFORE}(?:${[...patterns].join("|")})${NOT_WORD_AFTER}`, "giu");
  return (text) => text.replace(re, NAME_MASK);
}

// ─── The whole chat ──────────────────────────────────────────────────────────────────────

type Line = TranscriptLine & { customerText: boolean };

const lineCost = (line: TranscriptLine) => estimateJevTokens({ who: line.who, text: line.text }) + 1;
const costOfLines = (lines: readonly TranscriptLine[]) => lines.reduce((sum, line) => sum + lineCost(line), 2);
const leftOut = (n: number): TranscriptLine => ({ who: "note", text: `[${n} earlier message${n === 1 ? "" : "s"} left out]` });
const clipText = (text: string) => (text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text);

/** How far back from the cut boundForMasking looks for a place no word and no number crosses. */
const CUT_REACH = 64;

/**
 * `text` cut to at most `max` characters BEFORE it goes into a mask, and whether anything was cut. The masks
 * (scrubForModel's e-mail and phone patterns, the learner's e-mail and link patterns) are quadratic on a long run
 * without a gap: one 20,000-character message of "aaaa…" held the process for 0.6 to 2.2 s, in the process that also
 * answers the webhook and the customers, and clipping AFTER the masking (as this file did) is too late
 * (R2-LEARN-4). Bounded first, the cost is a few milliseconds a message whatever a customer sends.
 *
 * The cut falls where it cannot split a secret: a phone number, an IBAN or an e-mail cut in half is no longer
 * recognised as one, and its first half would reach the model. So it never ends in half an emoji, steps back to the
 * start of the word it fell in, and past the digit groups a number is made of ("599 12 34 56" cut after "599 12").
 * Together the steps reach back at most CUT_REACH characters: an unbroken wall of text keeps its cut.
 */
export function boundForMasking(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const floor = end - CUT_REACH;
  const blank = (at: number) => /\s/.test(text.charAt(at));
  if (!blank(end)) {
    let start = end;
    while (start > floor && !blank(start - 1)) start -= 1;
    if (start > floor) end = start;
  }
  let numbers = end;
  while (numbers > floor && /[\s\d()+\-.,]/.test(text.charAt(numbers - 1))) numbers -= 1;
  if (numbers > floor) end = numbers;
  return { text: text.slice(0, end), cut: true };
}

/** One message's text for the model: bounded, then phones and e-mails, then the customer's name, then the length limit. */
function maskedLine(text: string, mask: (text: string) => string): string {
  const bounded = boundForMasking(text, MAX_MESSAGE_CHARS);
  const line = clipText(mask(scrubForModel(bounded.text) ?? ""));
  return bounded.cut && !line.endsWith("…") ? `${line}…` : line;
}

/**
 * Lines that fit `budget` tokens: all of them when they fit; otherwise the first customer message
 * (with the note just before it, e.g. "[the customer replied to an ad]"), a "[N earlier messages
 * left out]" note, and as many of the last messages as fit. Exported for tests.
 */
export function fitLines(lines: readonly Line[], budget: number): { lines: TranscriptLine[]; omitted: number } {
  const all = lines.map(({ who, text }) => ({ who, text }));
  if (costOfLines(all) <= budget) return { lines: all, omitted: 0 };

  let first = lines.findIndex((line) => line.customerText);
  if (first < 0) first = lines.findIndex((line) => line.who === "customer");
  // The opening up to the first customer message stays whole when it is short (usually a note or
  // two). A long page-side lead-in is cut to the note just before that message, so it can't eat
  // the budget the ending needs.
  let headStart = Math.max(0, first);
  if (first > 0) {
    if (costOfLines(all.slice(0, first + 1)) <= MAX_OPENING_TOKENS) headStart = 0;
    else if (all[first - 1]!.who === "note") headStart = first - 1;
  }
  const head = first >= 0 ? all.slice(headStart, first + 1) : [];
  const droppedBefore = headStart;
  const noteCost = lineCost(leftOut(99_999));

  let room = budget - costOfLines(head) - noteCost * (droppedBefore > 0 ? 2 : 1);
  const tail: TranscriptLine[] = [];
  for (let i = all.length - 1; i > first; i--) {
    const cost = lineCost(all[i]!);
    if (cost > room) break;
    room -= cost;
    tail.unshift(all[i]!);
  }
  const droppedBetween = all.length - (first + 1) - tail.length;
  return {
    lines: [
      ...(droppedBefore > 0 ? [leftOut(droppedBefore)] : []),
      ...head,
      ...(droppedBetween > 0 ? [leftOut(droppedBetween)] : []),
      ...tail,
    ],
    omitted: droppedBefore + droppedBetween,
  };
}

export type BuiltChatState = {
  state: ChatState;
  /** Messages of the episode shown before clipping, and how many of them the clip left out. */
  shown: number;
  omitted: number;
  /** estimateJevTokens of the state. */
  tokens: number;
};

/** What goes with the messages: the chat's orders, and what came before its latest episode. */
export type ChatContext = {
  /** Orders saved in the episode, as facts.ts built them (test orders already out). */
  orders: readonly ChatOrder[];
  /** Orders from before the episode: context only. */
  earlierOrders?: readonly EarlierOrder[];
  /** The messages before the episode, left out: how many, and the Tbilisi day of the last one. */
  earlier?: { messages: number; lastDay: string } | null;
  /** Conversation.participantName and the orders' customerName: masked wherever they appear. */
  names?: readonly (string | null | undefined)[];
};

const earlierNote = (e: { messages: number; lastDay: string }): TranscriptLine => ({
  who: "note",
  text: `[${e.messages} message${e.messages === 1 ? "" : "s"} from an earlier conversation, until ${e.lastDay}, not shown]`,
});

/**
 * The Jev state of one chat. `messages`: the latest episode's, oldest → newest, as stored. The
 * earlier-conversation note goes first, outside fitLines (it is not one of the episode's
 * messages), its tokens kept out of the budget. Pure.
 */
export function buildChatState(
  messages: readonly TranscriptMessage[],
  context: ChatContext,
  budgetTokens: number = TRANSCRIPT_BUDGET_TOKENS,
): BuiltChatState {
  const mask = nameMasker(context.names ?? []);
  const lines: Line[] = [];
  for (const message of messages) {
    const view = viewMessage(message);
    if (!view) continue;
    // Phones and e-mails first: a name inside an e-mail address goes with the address.
    const text = view.kind === "text" ? maskedLine(view.text, mask) : view.text;
    lines.push({ who: view.who, text, customerText: isCustomerText(view) });
  }
  const orders = [...context.orders]
    .sort((a, b) => a.orderNumber - b.orderNumber)
    .map((o) => ({ ...o, items: o.items.map(mask) }));
  const earlierOrders = [...(context.earlierOrders ?? [])]
    .sort((a, b) => a.orderNumber - b.orderNumber)
    .map((o) => ({ ...o, items: o.items.map(mask) }));
  const extra = earlierOrders.length > 0 ? { earlierOrders } : {};
  const note = context.earlier && context.earlier.messages > 0 ? [earlierNote(context.earlier)] : [];
  const overhead = estimateJevTokens({ messages: note, orders, ...extra });
  const fitted = fitLines(lines, budgetTokens - overhead);
  const state: ChatState = { messages: [...note, ...fitted.lines], orders, ...extra };
  return { state, shown: lines.length, omitted: fitted.omitted, tokens: estimateJevTokens(state) };
}
