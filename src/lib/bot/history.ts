import { prisma } from "@/lib/db";
import type { ChatTurn } from "@/lib/bot/llm";
import { isPhotoLabel } from "@/lib/inventory/botTool";
import { isVideoLabel } from "@/lib/westore/core/setupVideo";
import {
  classifyPageRows,
  neutralizeMarkerLookalikes,
  ownerQuotedPrices,
  ownerWhen,
  pageRowAnswers,
  wrapOwnerLines,
  type PageKind,
} from "@/lib/bot/pageRows";
import { readSwitch } from "@/lib/bot/switches";
import { isAttachmentPlaceholder, renderMessage, type MediaView } from "@/lib/bot/mediaCore";
import { loadMediaByMessage, mediaEnabled } from "@/lib/bot/media";
import { loadBroadcastMessageIds } from "@/lib/bot/broadcasts";
import { isFallbackReplyText } from "@/lib/bot/fallbackText";
import type { OwnerLine } from "@/lib/sales/ownerTerms";

/**
 * The one place a conversation is turned into the message list the model sees.
 *
 * Both sales channels used to build this inline and differently — reply.ts took 10 rows and
 * filtered fallbacks, chat/route.ts took 10 rows and didn't — so the bot's memory depended on
 * which surface the customer used. Worse, in both the `take` ran in SQL and the filtering ran
 * in JS afterwards, so every dropped row silently shortened the window instead of being
 * replaced. The fix is to over-fetch a generous slab, filter, and only then bound the result.
 *
 * Sizing is from this database, not a guess: conversations run p50 6 messages / p99 106 /
 * max 464, and p50 260 chars / p99 7,438 / max 56,093. So 200 rows is the entire thread for
 * over 99% of conversations, and the turn/char caps below only ever bite on the handful of
 * outliers. Against a 1M-token model that is cheap, and it is why there is no summarizer here:
 * there is nothing to compress.
 */
export const HISTORY_FETCH_ROWS = 200;
export const HISTORY_MAX_TURNS = 120;
export const HISTORY_MAX_CHARS = 12_000;

/**
 * Where the turn's history stops and the next burst begins, counted from the instant the burst was
 * claimed. One number read from two sides, which is why it lives here: the turn's history shows
 * customer messages stamped up to the claim plus this, and the reply queue's rescue rule answers,
 * after the turn, every unclaimed customer message stamped later. The two are exact complements: a
 * message is either seen by the turn or answered by the next one, never both and never neither.
 *
 * NEGATIVE on purpose. A burst is claimed only when its newest message is QUIET_WINDOW_MS old (the
 * 45 s cap aside), so a customer message stamped in the last two seconds before the claim, or at any
 * time after it, cannot be in the burst, and it cannot be in a history read about 50 ms after the
 * claim either: it reached the database after the claim's own read of the thread, through a webhook
 * that runs 0.1-1 s behind Meta's stamp. With a positive margin (it was +1 s) such a message was
 * called "already shown" and was never answered: the trailing fragment of a customer who types in
 * pieces ("და მიწოდება?"), stamped within a second of the claim. Real customers do type there: in the
 * 24 Oct-3 Nov export 24 customer messages sat within a second either side of a claim of their own
 * chat (673 claims), and they were sales questions. A pure greeting never reads the history at all,
 * so for it "already shown" was false by construction. Two seconds covers the webhook delay, Graph's
 * whole-second stamps (up to a second early) and clock skew; only a message delivered more than about
 * two seconds late can still fall between the two (the thread read before the claim covers most of those).
 */
export const CLAIM_MARGIN_MS = -2_000;

/**
 * Stands in for a customer message that carries only a photo or a file.
 *
 * 1,074 such rows exist — they arrive from the Graph sync with an empty messageText (the
 * webhook drops attachment-only events entirely), and the old `m.messageText &&` guard made
 * them vanish, so the thread read as if the customer had said nothing at all.
 *
 * Deliberately English in square brackets: if the model ever parrots it back, isGeorgianReply
 * rejects that reply and runBotTurn retries. The photo-label incident (see botTool.ts) is
 * exactly this failure mode without a backstop.
 */
export const ATTACHMENT_MARKER = "[the customer sent an attachment (photo or file) with no text]";

/**
 * Stands in for an owner message that carries only a photo or a file. English in square brackets
 * for the same reason as ATTACHMENT_MARKER. A blank Page row used to be skipped, so a photo the
 * owner sent was simply missing from what the model saw of the thread.
 */
export const OWNER_ATTACHMENT_NOTE = "[the owner sent a photo or a file here; you cannot see it]";

export type HistoryRow = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
  rawJson: unknown;
  /** What was understood of this message's photos and voice notes (lib/bot/media.ts); absent when nothing is known. */
  media?: readonly MediaView[];
};

/**
 * How a message's photos and voice notes are shown (lib/bot/mediaCore.ts renderMessage): "history"
 * for the bot's own turn, "commitment" for the sale safety net, which must read a transcript as
 * machine-written and a photo as nothing but "[photo]".
 */
export type HistoryMediaMode = "history" | "commitment";

/** Null, empty, or whitespace-only. There are no NULL rows in practice — 1,326 blank ones. */
export function isBlankText(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0;
}

/** Recognises the rows sendFallbackReply writes, so they can be kept out of the history. */
export function isFallbackMessage(rawJson: unknown): boolean {
  return typeof rawJson === "object" && rawJson !== null && (rawJson as { fallback?: unknown }).fallback === true;
}

/**
 * The bot's own apology, kept out of what the model sees. By the flag its sender wrote into rawJson
 * and by its text: the conversations sync replaces rawJson with Graph's copy within minutes, and a
 * sent apology then re-entered the history — "a team member will contact you" stood in the thread as
 * if somebody had promised it.
 */
function isApologyRow(row: { messageText: string | null; rawJson: unknown }): boolean {
  return isFallbackMessage(row.rawJson) || isFallbackReplyText(row.messageText);
}

/**
 * Customer before page within the same instant. The three writers derive createdTime
 * differently — Graph gives whole seconds, the webhook gives millisecond timestamps, the
 * widget uses new Date() — which leaves 1,198 same-timestamp groups, 316 of them containing
 * both a customer and a page message. A reply takes 10-30s to produce, so a page message
 * sharing a customer message's second is always an answer to it, never the prompt for it.
 */
export function senderRank(senderType: string): number {
  return senderType === "customer" ? 0 : 1;
}

/** Oldest first, deterministic. messageId is the final key: Message.id is a random uuid. */
export function sortHistoryRows(rows: HistoryRow[]): HistoryRow[] {
  return [...rows].sort((a, b) => {
    const byTime = a.createdTime.getTime() - b.createdTime.getTime();
    if (byTime !== 0) return byTime;
    const byRank = senderRank(a.senderType) - senderRank(b.senderType);
    if (byRank !== 0) return byRank;
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
  });
}

/**
 * Collapses runs of the same role into one turn.
 *
 * This is what makes a customer who types word by word read as one thought — including the
 * thousands of bursts already sitting in Postgres from before the debounce existed. It also
 * repairs the shape the model is known to choke on: consecutive same-role turns are what
 * pushed it into echoing the transcript structure back (see reply.ts).
 */
export function mergeSameRoleTurns(turns: ChatTurn[]): ChatTurn[] {
  const merged: ChatTurn[] = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last && last.role === turn.role) {
      last.content = `${last.content}\n${turn.content}`;
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
}

/**
 * Drops whole turns from the OLDEST end until the total fits. A single turn longer than the
 * whole budget is truncated rather than dropped, so the most recent thing the customer said
 * can never disappear entirely.
 */
export function capTurnsByChars(turns: ChatTurn[], maxChars: number): ChatTurn[] {
  let total = turns.reduce((sum, turn) => sum + turn.content.length, 0);
  let start = 0;
  while (start < turns.length && total > maxChars) {
    total -= turns[start].content.length;
    start += 1;
  }
  const kept = turns.slice(start);
  if (kept.length === 0 && turns.length > 0) {
    const last = turns[turns.length - 1];
    return [{ role: last.role, content: last.content.slice(0, maxChars) }];
  }
  return kept;
}

/**
 * The switch for everything the owner's messages add to what the model sees: the <owner> tag, the
 * dropped Meta notices, the neutralised look-alike tags, and with them the prompt's OWNER MESSAGES
 * section (which is only added when a chat has owner lines). BOT_OWNER_MARKERS=0 puts the history
 * back exactly as it was, with no deploy.
 */
export function ownerMarkersEnabled(): boolean {
  return readSwitch("BOT_OWNER_MARKERS", true);
}

export type HistoryOptions = {
  maxTurns?: number;
  maxChars?: number;
  /** Mark the owner's lines. Defaults to the BOT_OWNER_MARKERS switch. */
  ownerMarkers?: boolean;
  /** The clock the owner tag's `when` is counted from. */
  now?: Date;
  /** The customer's profile name, for Meta notices in a language the fixed list lacks. */
  participantName?: string | null;
  /** Page rows the reply log proves the bot sent, whatever their senderType says. */
  botMessageIds?: ReadonlySet<string>;
  /**
   * Page rows Claude's send_message sent (lib/bot/broadcasts.ts). The model reads them as plain Page
   * text; they are never an owner line, so they carry no owner authority and no price.
   */
  broadcastMessageIds?: ReadonlySet<string>;
  /**
   * Rows that are part of the thread but not of what the model is shown: the burst being answered
   * (it is the user message) and anything the customer sent after the claim. They must still take
   * part in telling the Page's rows apart: with the customer's tap left out, the ad's automatic
   * answer to it has no message to be "too soon after" and reads as the owner's line.
   */
  hiddenIds?: ReadonlySet<string>;
  /**
   * Show what the rows' photos and voice notes were understood to be. Left out, every row reads
   * exactly as it did before media was understood: its stored text, or the attachment marker.
   */
  mediaMode?: HistoryMediaMode;
};

export type ChatHistory = {
  turns: ChatTurn[];
  /** The turns carry at least one <owner> block: what switches the prompt's OWNER MESSAGES section on. */
  ownerInThread: boolean;
  /** Amounts in GEL the owner named as a price in these rows; the reply guard treats them as live prices. */
  ownerPrices: number[];
  /** Every line the owner typed in these rows, oldest first (CHECK PRICE and the reply guard read all of them). */
  ownerLines: OwnerLine[];
  /**
   * The lines among them the model can actually read: the caps drop old turns and cut an over-long one, and a
   * line that is not in what the model is shown cannot be what it is quoting. A promised price is checked against
   * these only (lib/sales/ownerTerms.ts): a refusal from earlier in the week that the budget cut must not verify
   * a price the model has no way to weigh it against.
   */
  shownOwnerLines: OwnerLine[];
  /** A row is shown with a note about a photo or a voice message: what switches the prompt's section about those notes on. */
  mediaInThread: boolean;
  /**
   * The newest words the customer TYPED in these rows, or null. The reply language is read from
   * what the customer wrote or said; a message that is only a photo says nothing about it, so it
   * is answered in the language of what they last typed.
   */
  lastCustomerTyped: string | null;
};

/** A piece of a turn; consecutive owner pieces said on the same day share one tag. */
type Piece = { role: ChatTurn["role"]; text: string; ownerWhen: string | null };

function renderPieces(pieces: Piece[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let run: Piece[] = [];
  const flushRun = (lines: string[]) => {
    if (run.length === 0) return;
    lines.push(wrapOwnerLines(run.map((piece) => piece.text).join("\n"), run[0].ownerWhen!));
    run = [];
  };

  let index = 0;
  while (index < pieces.length) {
    const role = pieces[index].role;
    const lines: string[] = [];
    for (; index < pieces.length && pieces[index].role === role; index += 1) {
      const piece = pieces[index];
      if (piece.ownerWhen === null) {
        flushRun(lines);
        lines.push(piece.text);
      } else {
        if (run.length > 0 && run[0].ownerWhen !== piece.ownerWhen) flushRun(lines);
        run.push(piece);
      }
    }
    flushRun(lines);
    turns.push({ role, content: lines.join("\n") });
  }
  return turns;
}

const OPEN_OWNER_TAG = /<owner\b/g;
const CLOSE_OWNER_TAG = /<\/owner>/g;

/** capTurnsByChars cuts an over-long single turn mid-text; an owner block cut open is closed again. */
function closeCutOwnerBlock(turns: ChatTurn[]): ChatTurn[] {
  return turns.map((turn) => {
    const opened = turn.content.match(OPEN_OWNER_TAG)?.length ?? 0;
    const closed = turn.content.match(CLOSE_OWNER_TAG)?.length ?? 0;
    return opened > closed ? { ...turn, content: `${turn.content}</owner>` } : turn;
  });
}

/**
 * Rows (any order) to the model's message list, plus what the owner said in them. Pure, so every
 * rule here is checked without a model, a database, or a network call.
 */
export function rowsToChatHistory(rows: HistoryRow[], opts: HistoryOptions = {}): ChatHistory {
  const maxTurns = opts.maxTurns ?? HISTORY_MAX_TURNS;
  const maxChars = opts.maxChars ?? HISTORY_MAX_CHARS;
  const markers = opts.ownerMarkers ?? ownerMarkersEnabled();
  const hidden = opts.hiddenIds;
  const mediaMode = opts.mediaMode;
  const now = opts.now ?? new Date();
  const sorted = sortHistoryRows(rows);
  // An object, not two `let`s: both are set from the helpers below.
  const seen: { mediaInThread: boolean; lastCustomerTyped: string | null } = { mediaInThread: false, lastCustomerTyped: null };

  /**
   * A customer's row as the model is shown it. Without a media mode: the stored text, or the marker
   * for a row that has none — as it always was. With one: the same through renderMessage, so a
   * voice note reads as its transcript, a photo as its description, and a stored "ask them to write
   * it" placeholder loses that instruction (it was for the turn that answered it).
   */
  const customerLine = (row: HistoryRow): string => {
    const stored = (row.messageText ?? "").trim();
    if (!mediaMode) {
      if (stored && !isAttachmentPlaceholder(stored)) seen.lastCustomerTyped = stored;
      // An attachment-only message becomes a marker instead of disappearing.
      return stored === "" ? ATTACHMENT_MARKER : stored;
    }
    const shown = renderMessage(row, row.media, mediaMode, now);
    if (shown.typed) seen.lastCustomerTyped = shown.typed;
    if (shown.text !== "" && shown.text !== shown.typed) seen.mediaInThread = true;
    return shown.text === "" ? ATTACHMENT_MARKER : shown.text;
  };

  /** What a Page row's attachments read as, its typed text aside; "" when there is nothing to show. */
  const attachmentNotes = (row: HistoryRow, media: readonly MediaView[] | undefined = row.media): string => {
    if (!mediaMode || !media || media.length === 0) return "";
    const notes = renderMessage({ senderType: row.senderType, messageText: "", createdTime: row.createdTime }, media, mediaMode, now).text;
    if (notes) seen.mediaInThread = true;
    return notes;
  };

  if (!markers) {
    const turns: ChatTurn[] = [];
    for (const row of sorted) {
      if (hidden?.has(row.messageId)) continue;
      const isCustomer = row.senderType === "customer";
      if (isCustomer) {
        turns.push({ role: "user", content: customerLine(row) });
        continue;
      }
      // The bot's own photo is its own row with a label; whatever was understood of it is not a message.
      const notes = row.senderType === "page_bot" ? "" : attachmentNotes(row);
      // Page side: a blank row, a photo or video label, or a "sorry, technical difficulty" apology is not
      // something anyone chose to say, and replaying one invites the model to keep explaining a
      // problem the customer never asked about. A blank row whose photo or voice note was understood
      // is no longer blank to the model: before, what the owner said in a voice note was simply missing.
      if (isBlankText(row.messageText)) {
        if (notes) turns.push({ role: "assistant", content: notes });
        continue;
      }
      if (isPhotoLabel(row.messageText!)) continue;
      if (isVideoLabel(row.messageText!)) continue;
      if (isApologyRow(row)) continue;
      // page_human and page_bot both map to assistant with no inline marker. page_human is 60% of
      // every message in this database against 56 for page_bot, so a per-turn "[human]" tag would
      // sit on nearly every assistant turn — the exact shape the model has already been caught
      // echoing verbatim. buildSystemPrompt states it once instead, which is also just true.
      const text = row.messageText!.trim();
      turns.push({ role: "assistant", content: notes ? `${text}\n${notes}` : text });
    }
    return {
      turns: capTurnsByChars(mergeSameRoleTurns(turns).slice(-maxTurns), maxChars),
      ownerInThread: false,
      ownerPrices: [],
      ownerLines: [],
      shownOwnerLines: [],
      mediaInThread: seen.mediaInThread,
      lastCustomerTyped: seen.lastCustomerTyped,
    };
  }

  // With the owner's lines marked. The bot could not tell the owner's words from its own: both were
  // plain assistant text, the rules told it that an earlier message "proves nothing", and in 4 of
  // the 19 contradictions found on 4 Nov it overrode an owner line it could see. So an owner line
  // now sits in a tag the prompt gives authority to — which is why every stored text is first
  // cleaned of anything that looks like that tag: only this function may produce one.
  const kinds: Map<string, PageKind> = classifyPageRows(sorted, {
    participantName: opts.participantName,
    botMessageIds: opts.botMessageIds,
    broadcastMessageIds: opts.broadcastMessageIds,
  });

  /**
   * What an owner row carried besides typed text, in two parts, because the owner's block gives its
   * content authority over the catalog:
   *  - `said`: the owner's voice notes that were transcribed. They are the owner's own words, so
   *    they go inside the block (as notes that say they were transcribed by a machine);
   *  - `sent`: everything else — a photo's description, the text read off it, an attachment nobody
   *    could read. That is what the owner SENT, not what the owner said: a forwarded screenshot or a
   *    price tag in a picture must not become the owner's promise, so it stays outside the block.
   * `known` is false when nothing is known about the row's attachments at all.
   */
  const ownerAttachments = (row: HistoryRow): { said: string; sent: string; known: boolean } => {
    const media = mediaMode ? (row.media ?? []) : [];
    if (!mediaMode || media.length === 0) return { said: "", sent: "", known: false };
    const transcribed = media.filter((item) => item.kind === "audio" && item.status === "done");
    const heard =
      transcribed.length > 0
        ? renderMessage({ senderType: row.senderType, messageText: "", createdTime: row.createdTime }, transcribed, mediaMode, now)
        : null;
    // A clip with no speech in it said nothing: it is shown with the rest, outside the block.
    const said = heard && heard.voice.length > 0 ? heard.text : "";
    if (said) seen.mediaInThread = true;
    return { said, sent: attachmentNotes(row, said ? media.filter((item) => !transcribed.includes(item)) : media), known: true };
  };

  const pieces: Piece[] = [];
  const ownerLines: OwnerLine[] = [];
  for (const row of sorted) {
    if (hidden?.has(row.messageId)) continue;
    if (row.senderType === "customer") {
      // Neutralised after rendering: what a model read out of the customer's file is fenced already
      // (no angle bracket survives fenceUntrusted), what the customer typed is not.
      pieces.push({ role: "user", text: neutralizeMarkerLookalikes(customerLine(row)), ownerWhen: null });
      continue;
    }
    const kind = kinds.get(row.messageId);
    // "X replied to an ad." and its kin were replayed as things the Page had said (282 such rows fed
    // to the model before this): nobody said them, and they carry the customer's full name.
    if (kind === "notice") continue;
    // Before the owner branch: an apology stored as the Page's reads as the owner, and its promise
    // of a call would then stand in the thread under the owner's authority.
    if (isApologyRow(row)) continue;
    if (kind === "owner") {
      const typed = pageRowAnswers(row, kind);
      if (typed) ownerLines.push({ text: row.messageText!.trim(), at: row.createdTime });
      const attached = ownerAttachments(row);
      const own = [typed ? neutralizeMarkerLookalikes(row.messageText!.trim()) : "", attached.said].filter(Boolean).join("\n");
      if (own) {
        pieces.push({ role: "assistant", text: own, ownerWhen: ownerWhen(row.createdTime, now) });
      } else if (!attached.known) {
        // Nothing typed and nothing known of what was attached: the short note, as before.
        pieces.push({ role: "assistant", text: OWNER_ATTACHMENT_NOTE, ownerWhen: ownerWhen(row.createdTime, now) });
      }
      // A row whose attachments are known and show nothing (the bot's own photo before its label is
      // written, a thumbs-up) adds no piece at all: "the owner sent a photo" would be untrue of it.
      if (attached.sent) pieces.push({ role: "assistant", text: attached.sent, ownerWhen: null });
      continue;
    }
    // The bot's own rows and the Page's automatic ones stay plain, under the rules they always had.
    const notes = kind === "bot" ? "" : attachmentNotes(row);
    if (isBlankText(row.messageText)) {
      if (notes) pieces.push({ role: "assistant", text: notes, ownerWhen: null });
      continue;
    }
    if (isPhotoLabel(row.messageText!)) continue;
    if (isVideoLabel(row.messageText!)) continue;
    const text = neutralizeMarkerLookalikes(row.messageText!.trim());
    pieces.push({ role: "assistant", text: notes ? `${text}\n${notes}` : text, ownerWhen: null });
  }

  const turns = closeCutOwnerBlock(capTurnsByChars(renderPieces(pieces).slice(-maxTurns), maxChars));
  const shown = turns.filter((turn) => turn.role === "assistant" && turn.content.includes("<owner ")).map((turn) => turn.content);
  return {
    turns,
    // Read from what survived the caps, so the prompt never explains a tag the model is not shown.
    ownerInThread: shown.length > 0,
    ownerPrices: [...new Set(ownerLines.flatMap((line) => ownerQuotedPrices(line.text)))],
    ownerLines,
    // The whole line, as it was written into its block (neutralised first), inside a turn that survived.
    shownOwnerLines: ownerLines.filter((line) => shown.some((content) => content.includes(neutralizeMarkerLookalikes(line.text)))),
    mediaInThread: seen.mediaInThread,
    lastCustomerTyped: seen.lastCustomerTyped,
  };
}

/**
 * Rows (any order) to the model's message list. Pure, so every rule above is checked by
 * `npm run verify:guards` without a model, a database, or a network call.
 */
export function rowsToChatTurns(rows: HistoryRow[], opts: HistoryOptions = {}): ChatTurn[] {
  return rowsToChatHistory(rows, opts).turns;
}

export type LoadHistoryOptions = {
  excludeMessageIds?: string[];
  since?: Date;
  /**
   * Customer messages stamped after this are left out. A reply turn passes the moment it claimed
   * its burst plus CLAIM_MARGIN_MS (two seconds BEFORE it): a message that lands after the claim
   * belongs to the next burst, and showing it to this turn as well is how one question got two answers.
   * Page rows are never bounded — an owner line that arrives late is exactly what the turn must see.
   */
  customerUntil?: Date;
  ownerMarkers?: boolean;
  now?: Date;
  /**
   * Read what was understood of the rows' photos and voice notes and show it, in this mode
   * (HistoryOptions.mediaMode). Only a Messenger reply turn asks for it. Without it nothing is
   * read and every row is shown as before: the website widget's chats have no attachments.
   */
  mediaMode?: HistoryMediaMode;
};

/**
 * The conversation as the model should see it, with what the owner said in it.
 *
 * Only the id exclusion is pushed into SQL. Content filtering stays in JS on purpose: in
 * Postgres `NOT (messageText LIKE …)` is NULL — and therefore false — for a NULL row, which
 * would silently drop rows this function is specifically meant to keep, and a rawJson JSON-path
 * filter breaks on any row whose rawJson is not an object.
 */
export async function loadChatHistory(conversationId: string, opts: LoadHistoryOptions = {}): Promise<ChatHistory> {
  const exclude = new Set(opts.excludeMessageIds ?? []);
  const fetched = await prisma.message.findMany({
    where: {
      conversationId,
      ...(opts.since ? { createdTime: { gte: opts.since } } : {}),
    },
    // Newest-first with a tiebreak so the slab itself is stable; sortHistoryRows re-orders.
    orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
    // The excluded rows are fetched too (they are needed to tell the Page's rows apart, see
    // HistoryOptions.hiddenIds), on top of the slab, so the slab of shown rows is the size it was.
    take: HISTORY_FETCH_ROWS + exclude.size,
    select: { messageId: true, senderType: true, messageText: true, createdTime: true, rawJson: true },
  });
  const until = opts.customerUntil?.getTime();
  const hiddenIds = new Set<string>();
  let shown = 0;
  const rows = fetched.filter((row) => {
    const afterClaim = until !== undefined && row.senderType === "customer" && row.createdTime.getTime() > until;
    if (exclude.has(row.messageId) || afterClaim) {
      hiddenIds.add(row.messageId);
      return true;
    }
    // Newest first: once the slab of shown rows is full, the older ones are not part of the history.
    shown += 1;
    return shown <= HISTORY_FETCH_ROWS;
  });

  // What was understood of the photos and voice notes in these rows. loadMediaByMessage never
  // throws (a missing table reads as "nothing understood"), and BOT_MEDIA=0 skips the read.
  const mediaMode = opts.mediaMode && mediaEnabled() ? opts.mediaMode : undefined;
  let rowsWithMedia: HistoryRow[] = rows;
  if (mediaMode) {
    const media = await loadMediaByMessage({ messageIds: rows.map((row) => row.messageId) });
    if (media.size > 0) {
      rowsWithMedia = rows.map((row) => {
        const understood = media.get(row.messageId);
        return understood ? { ...row, media: understood } : row;
      });
    }
  }
  // Showing media is new code in front of every reply, like the owner's marks below: if it ever
  // throws, the history is built once more without it, exactly as it was before.
  const withoutMediaOnFailure = (build: (media: boolean) => ChatHistory): ChatHistory => {
    if (!mediaMode) return build(false);
    try {
      return build(true);
    } catch (err) {
      console.error("[bot] building the history with photos and voice notes shown failed; trying without them:", err instanceof Error ? err.message : String(err));
      return build(false);
    }
  };

  const markers = opts.ownerMarkers ?? ownerMarkersEnabled();
  const unmarked = () =>
    withoutMediaOnFailure((media) =>
      media
        ? rowsToChatHistory(rowsWithMedia, { ownerMarkers: false, hiddenIds, now: opts.now, mediaMode })
        : rowsToChatHistory(rows, { ownerMarkers: false, hiddenIds }),
    );
  if (!markers) return unmarked();

  // What telling the owner's rows apart needs beyond the rows themselves; nothing when the Page side
  // is all the bot's own (every website chat). Either read failing must not cost the customer their
  // reply: without them the history is built from the rows alone.
  const unattributedRows = rows.filter((row) => row.senderType !== "customer" && row.senderType !== "page_bot");
  const unattributed = unattributedRows.map((row) => row.messageId);
  let participantName: string | null = null;
  let botMessageIds: ReadonlySet<string> | undefined;
  let broadcastMessageIds: ReadonlySet<string> | undefined;
  if (unattributed.length > 0) {
    try {
      const [conversation, attempts, broadcasts] = await Promise.all([
        prisma.conversation.findUnique({ where: { conversationId }, select: { participantName: true } }),
        prisma.botReplyAttempt.findMany({ where: { sentMessageId: { in: unattributed } }, select: { sentMessageId: true } }),
        // What Claude sent to this chat: stored like the owner's own lines, and not them. Never
        // throws; with no answer the rows are read as before.
        loadBroadcastMessageIds(conversationId, new Date(Math.min(...unattributedRows.map((row) => row.createdTime.getTime())))),
      ]);
      participantName = conversation?.participantName ?? null;
      botMessageIds = new Set(attempts.flatMap((attempt) => (attempt.sentMessageId ? [attempt.sentMessageId] : [])));
      broadcastMessageIds = broadcasts;
    } catch (err) {
      console.error(
        "[bot] could not read who sent the Page's messages; the history is built without it:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  try {
    return withoutMediaOnFailure((media) =>
      rowsToChatHistory(media ? rowsWithMedia : rows, {
        ownerMarkers: true,
        now: opts.now,
        participantName,
        botMessageIds,
        broadcastMessageIds,
        hiddenIds,
        ...(media ? { mediaMode } : {}),
      }),
    );
  } catch (err) {
    // The marked history is new code in front of every reply: if it ever throws, the customer still
    // gets an answer, built from the history as it was before the owner's lines were marked.
    console.error("[bot] marking the owner's lines failed; using the plain history:", err instanceof Error ? err.message : String(err));
    return unmarked();
  }
}

/** The turns alone, for callers that have no use for the owner's side (the website widget, the sale safety net). */
export async function buildChatHistory(conversationId: string, opts: LoadHistoryOptions = {}): Promise<ChatTurn[]> {
  return (await loadChatHistory(conversationId, opts)).turns;
}
