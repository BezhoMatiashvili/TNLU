import { isAutomationText } from "@/lib/bot/pageRows";
import { isPageNotice, isThreadStartNotice } from "@/lib/meta/pageNotices";

/**
 * Which stored messages the owner really typed. The learner may only learn from those, and the
 * database does not say: `page_human` is the default for every Page message the reply log cannot
 * attribute to the bot. In the dry run of 24 Oct–4 Nov, 487 of 605 `page_human` rows were Meta's
 * automatic lines, ad greetings and saved replies, and the owner's 21 approved "220 ₾" broadcasts
 * were stored as `page_bot`.
 *
 * Only durable facts decide: the reply log (bot_reply_attempt.sentMessageId), the audit rows Claude's
 * send_message writes (write_action_log, "send_message_recipient"), the text, and the row's place in
 * the thread. Message.rawJson is never read: the conversations sync overwrites it with Graph's copy
 * minutes after any writer tagged it (lib/sync/conversationsSync.ts).
 *
 * One-sided on purpose: a row that might be automatic is treated as automatic. Taking an ad's preset
 * answer for the owner's word could teach it to every customer; taking a typed line for an
 * automatic one only means one lesson is not offered.
 *
 * Pure: rows in, kinds out.
 */

/** The Message columns the learner reads. senderType: customer | page_bot | page_human. */
export type SourceRow = {
  messageId: string;
  conversationId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
};

/**
 * customer: the customer's own message.
 * bot: the bot's answer (the reply log has it).
 * broadcast: sent through the bot's send path or by Claude on the owner's say-so, to many chats.
 * notice: Meta's own line ("X replied to an ad.").
 * automation: sent by the Page without anyone typing it for this customer.
 * attachment: an owner message with no text (a photo, a file).
 * owner: typed by the owner for this customer. The only kind that is ever examined.
 */
export type RowKind = "customer" | "bot" | "broadcast" | "notice" | "automation" | "attachment" | "owner";

export type ClassifiedRow = SourceRow & { kind: RowKind };

export type ClassifyContext = {
  /** The customer's profile name: a Meta notice in a language the fixed list lacks opens with it. */
  participantName?: string | null;
  /** Message ids the reply log proves the bot sent (bot_reply_attempt.sentMessageId). */
  botReplyIds: ReadonlySet<string>;
  /** Message ids write_action_log holds under "send_message_recipient" (metaResponse.messageId). */
  broadcastIds: ReadonlySet<string>;
  /** templateKey()s of the texts those audit rows hold for this chat: a send whose id was stored differently. */
  broadcastTexts?: ReadonlySet<string>;
  /** templateKey()s of the texts the Page sent to 3 or more chats (findTemplates). */
  templates: ReadonlySet<string>;
  /** Replaces the customer's name, so "გამარჯობა ნინო! 👋 …" and "გამარჯობა გიორგი! 👋 …" compare equal. */
  maskName?: (text: string) => string;
};

/** A text sent to this many chats was not typed for any one of them. */
export const TEMPLATE_MIN_CHATS = 3;
/**
 * …when it is at least this long. The owner really types „დიახ“ again and again (8 rows in 6 chats
 * in the dry run), and so does everybody; a sentence of 20 characters repeated letter for letter in
 * three chats is a saved reply or an ad's preset answer.
 */
export const TEMPLATE_MIN_CHARS = 20;
/** The ad greeting is stamped within a second or two of the "replied to an ad" notice it comes with. */
export const NEAR_THREAD_START_MS = 5_000;
/**
 * A Page message this soon after the customer's was not typed in answer to it: Meta's automatic
 * answers land a median 2 s after the tap that triggers them (p90 3 s, 24 Oct–3 Nov).
 */
export const FAST_ANSWER_MS = 4_000;
/**
 * …unless the owner was in the chat: half of his own replies land within 4 s of the customer's
 * latest fragment while he answers the one before it (11 of 22 in the same export).
 */
export const OWNER_SILENCE_MS = 10 * 60_000;

// The prefixes lib/inventory/botTool.ts (photoLabel) and lib/westore/core/setupVideo.ts write for a
// photo or a video the Page sent. Repeated here so this file carries no database import.
const MEDIA_LABEL = /^\[(?:photo|video)\] /;

/**
 * The apology the bot sends when a turn fails (FALLBACK_REPLY_TEXT in lib/bot/reply.ts). Its row is
 * in the reply log; this catches one whose bookkeeping failed and that the sync then stored as
 * `page_human`: "a team member will contact you" must never read as the owner's promise.
 */
const BOT_APOLOGY = /^ბოდიში, ტექნიკური სირთულის გამო პასუხის გაცემა ვერ მოხერხდა/u;

/** A row's text, trimmed; "" for a row without any. */
const textOf = (row: { messageText: string | null }) => (row.messageText ?? "").trim();

/** How a text is compared across chats: the customer's name masked, spacing and case ignored. */
export function templateKey(text: string, maskName?: (text: string) => string): string {
  return (maskName ? maskName(text) : text).normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The texts the Page sent to TEMPLATE_MIN_CHATS or more chats, as templateKey()s. `rows`: the
 * Page's `page_human` rows of the last 60 days, every chat. `maskFor`: the name masker of a chat,
 * so a greeting that opens with the customer's name still counts as one text.
 */
export function findTemplates(
  rows: readonly { conversationId: string; messageText: string | null }[],
  maskFor?: (conversationId: string) => ((text: string) => string) | undefined,
): Set<string> {
  const chatsByKey = new Map<string, Set<string>>();
  for (const row of rows) {
    const text = textOf(row);
    if ([...text].length < TEMPLATE_MIN_CHARS) continue;
    const key = templateKey(text, maskFor?.(row.conversationId));
    const chats = chatsByKey.get(key);
    if (chats) chats.add(row.conversationId);
    else chatsByKey.set(key, new Set([row.conversationId]));
  }
  const templates = new Set<string>();
  for (const [key, chats] of chatsByKey) if (chats.size >= TEMPLATE_MIN_CHATS) templates.add(key);
  return templates;
}

/** Oldest first; within one instant the customer comes first (a reply never precedes its question), then by id. */
export function sortRows<T extends SourceRow>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const byTime = a.createdTime.getTime() - b.createdTime.getTime();
    if (byTime !== 0) return byTime;
    const rank = Number(a.senderType !== "customer") - Number(b.senderType !== "customer");
    if (rank !== 0) return rank;
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
  });
}

/**
 * What a Page row is by its id and text alone, or null when only its place in the thread can tell.
 * Also the learner's cheap first look at a chat (run.ts): a chat whose new Page rows all have a
 * kind here holds nothing the owner typed and is not loaded at all.
 */
export function kindByTextAlone(row: SourceRow, ctx: ClassifyContext): RowKind | null {
  if (ctx.botReplyIds.has(row.messageId)) return "bot";
  if (ctx.broadcastIds.has(row.messageId)) return "broadcast";
  const text = textOf(row);
  // The label is written with its trailing space; the stored text is not trimmed for this test.
  if (MEDIA_LABEL.test(row.messageText ?? "")) return "automation";
  if (row.senderType === "page_bot") {
    // Sent through the bot's own path with no reply-log row: the owner's approved bulk messages
    // (the 220 ₾ offers of 30 and 31 Oct) and the setup instructions. Not an answer the bot gave.
    return text ? "broadcast" : "bot";
  }
  if (!text) return "attachment";
  if (isPageNotice(text, ctx.participantName)) return "notice";
  if (BOT_APOLOGY.test(text)) return "bot";
  const key = templateKey(text, ctx.maskName);
  if (ctx.broadcastTexts?.has(key)) return "broadcast";
  if (ctx.templates.has(key)) return "automation";
  if (isAutomationText(text)) return "automation";
  return null;
}

/**
 * One chat's rows with their kinds, oldest first. Rows of other sender types are left out. In order,
 * first match wins:
 *  1. a customer row;
 *  2. whatever the id or the text alone decides (kindByTextAlone): the reply log, the broadcast log,
 *     a photo or video label, a Meta notice, a text sent to three or more chats, a known ad text;
 *  3. a row within 5 s either side of a notice that opens a thread: the ad greeting;
 *  4. a row of 20 or more characters that lands within 4 s after the customer's latest message
 *     while the owner had typed nothing for 10 minutes: an ad's automatic answer to a tapped question;
 *  5. everything else the Page sent is the owner's.
 */
export function classifyConversation(rows: readonly SourceRow[], ctx: ClassifyContext): ClassifiedRow[] {
  const ordered = sortRows(rows.filter((row) => row.senderType === "customer" || row.senderType === "page_bot" || row.senderType === "page_human"));
  const threadStarts = ordered
    .filter((row) => row.senderType !== "customer" && isThreadStartNotice(row.messageText))
    .map((row) => row.createdTime.getTime());
  const out: ClassifiedRow[] = [];
  let latestCustomerAt: number | null = null;
  let latestOwnerAt: number | null = null;

  for (const row of ordered) {
    const at = row.createdTime.getTime();
    if (row.senderType === "customer") {
      latestCustomerAt = at;
      out.push({ ...row, kind: "customer" });
      continue;
    }
    const kind = kindByTextAlone(row, ctx) ?? byPlace(row, at);
    if (kind === "owner") latestOwnerAt = at;
    out.push({ ...row, kind });
  }
  return out;

  function byPlace(row: SourceRow, at: number): RowKind {
    if (threadStarts.some((start) => Math.abs(at - start) <= NEAR_THREAD_START_MS)) return "automation";
    const long = [...textOf(row)].length >= TEMPLATE_MIN_CHARS;
    const fast = latestCustomerAt !== null && at - latestCustomerAt <= FAST_ANSWER_MS;
    const ownerInChat = latestOwnerAt !== null && at - latestOwnerAt <= OWNER_SILENCE_MS;
    if (long && fast && !ownerInChat) return "automation";
    return "owner";
  }
}
