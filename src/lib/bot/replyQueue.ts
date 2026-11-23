import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { CLAIM_MARGIN_MS, isBlankText } from "@/lib/bot/history";
import { catchSaleLeftToOwner, replyToMessage } from "@/lib/bot/reply";
import {
  answeredCutoff,
  classifyPageRows,
  latestOwnerAnswer,
  ownerAnswersCustomer,
  ownerReplyText,
  ownerRulesEnabled,
  pageStampMs,
  type ClassifyOptions,
  type PageKind,
} from "@/lib/bot/pageRows";
import { refreshThread, threadRefreshEnabled } from "@/lib/bot/threadRefresh";
import { loadBroadcastMessageIds } from "@/lib/bot/broadcasts";
import { advanceMedia, loadMediaByMessage, mediaEnabled, recoverStaleMedia, setMediaSettledHandler } from "@/lib/bot/media";
import {
  GATE_RECHECK_MS,
  MAX_ATTEMPTS,
  MEDIA_ANSWER_MAX_AGE_MS,
  MEDIA_WAIT_MS,
  mediaGate,
  renderMessage,
  type MediaView,
} from "@/lib/bot/mediaCore";
import { readNumber } from "@/lib/bot/switches";

/**
 * One reply per burst, per conversation.
 *
 * A customer typing "და" / "როდის" / "მომიტანენ" as three Messenger messages used to get
 * three replies: each message is its own mid, each mid won its own BotReplyAttempt (the
 * unique key is per MESSAGE, not per conversation), and each started its own 10-30s model
 * turn from a history snapshot that could not contain the other two. The bot answered a bare
 * conjunction, then answered the real question separately, and restated the order twice.
 *
 * This module makes the conversation — not the message — the unit of work. It waits for the
 * customer to stop typing, joins what they said into one message, and takes a lease so only
 * one turn per conversation can ever be in flight.
 *
 * There is no buffer table, and deliberately so: the burst IS the contiguous tail of
 * unanswered customer messages already in `message`, and readiness is a pure function of
 * their timestamps. Derived state cannot drift out of sync with the rows it describes, and a
 * process that dies mid-wait loses only a setTimeout — the next sweep recomputes the identical
 * answer from Postgres.
 */

/**
 * How long the customer must be quiet before the bot answers.
 *
 * Measured on this business's own history: of 3,344 customer→customer message pairs with no
 * page reply in between, 5s covers 30%, 8s 42%, 12s 55%, 15s 61%. The operator chose 5s
 * knowing that curve — it favours responsiveness, and leaves the longer-gap bursts to be
 * answered as two replies. Env-tunable precisely so it can be raised after watching real
 * threads without a code change or a deploy. Plain milliseconds (readNumber): 0 is a setting (no quiet window),
 * and a typo, 5_000 or an empty value is the default with one line in the log. A bare Number() made "8s" NaN
 * (a window that never ended, a timer firing every millisecond) and an empty value 0 (every fragment of a burst
 * answered on its own).
 */
export const QUIET_WINDOW_MS = readNumber("BOT_QUIET_WINDOW_MS", 5_000, { atLeast: 0 });

/**
 * Hard ceiling measured from the FIRST unanswered message, so someone who keeps typing still
 * gets an answer. p99 burst span here is 27s and the longest observed is 63s; at 45s the
 * still-typing customer is answered and their trailing fragments simply form the next burst. Above 0:
 * a cap of 0 would make every burst ready at once and bypass the quiet window.
 */
export const MAX_WAIT_MS = readNumber("BOT_MAX_WAIT_MS", 45_000, { moreThan: 0 });

/**
 * How long a `pending` BotReplyAttempt is believed to mean "a turn is running right now".
 *
 * This is the in-flight guard the advisory lock cannot be: the lock lives only inside the
 * claim transaction, while the model turn runs outside it for 10-30s. Must exceed the turn
 * deadline in llm.ts (90s) — a lease that expired under a running turn would start a second
 * turn and produce exactly the double reply this module exists to prevent.
 */
export const LEASE_MS = 120_000;

/**
 * How long before a still-'pending' attempt is written off as a turn that died.
 *
 * Deliberately much larger than LEASE_MS, and not the same number. Marking a row abandoned
 * moves it out of 'pending', which is exactly what the lease query looks for — so using
 * LEASE_MS here would let the sweep revoke the lease of a turn that is merely slow, and a
 * second turn could then answer the same customer twice. The sweep must only ever bury turns
 * that are genuinely dead, so it waits several times longer than any turn can legitimately
 * take.
 */
export const ABANDON_AFTER_MS = 10 * 60_000;

/** Safety bounds. The largest burst ever observed in this database is 12 messages. */
export const MAX_BURST_MESSAGES = 20;
export const MAX_BURST_CHARS = 4_000;

/** Stops a restart after downtime from firing every backlogged conversation at the provider at once. */
export const MAX_CONCURRENT_TURNS = 3;
const CONCURRENCY_RETRY_MS = 5_000;

/** Never schedule a timer tighter than this; protects against a busy-loop on clock skew. */
const MIN_TIMER_MS = 250;

/** The longest delay setTimeout takes: past it Node warns and arms the timer for 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Only auto-reply to recent activity. Without this, turning the bot on for the first time (or
 * after downtime) would fire replies into a whole backlog of old threads. Lives here rather
 * than in processInbox.ts because the claim path is now the primary consumer; processInbox
 * re-exports it for conversationsSync.
 */
export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How many of a conversation's newest messages one claim looks at. */
const BURST_SLAB_ROWS = MAX_BURST_MESSAGES + 10;

/**
 * How far back a photo or voice note the PAGE sent still holds a reply while it is being
 * understood: the owner may be answering by voice at this very moment, and a reply written
 * without that answer in view is how the bot contradicted the owner before.
 */
export const PAGE_MEDIA_WINDOW_MS = 10 * 60_000;

/**
 * The longest a burst is held back for its photos and voice notes, whatever the rows say, counted from
 * the first claim that had to wait for them: 25 s, the plan's "up to 20 s for the burst's media" with the
 * quiet window running alongside it (BOT_MEDIA_HOLD_MAX_MS changes it without a deploy). A healthy
 * transcription ends in a few seconds on its own; against a provider that hangs, the rows' own limits
 * (two attempts of BOT_MEDIA_WAIT_MS each, two jobs at a time) would have held a customer 36 s for one
 * voice note and 72 s for three of them and a photo, and 120 s at the old limit. Past this the burst is
 * answered with what is known — today's "please write it" text — and a transcript that lands later reaches
 * the next burst through the history. The timer is armed for it exactly (mediaWaitWakeMs), so the claim
 * does not wait for the gate's next wake. The guard against a provider nobody thought of: silence is the
 * one outcome a customer must never get from it. It bounds the hold on a Page-side voice note too (the
 * bot does not answer over an owner's voice note that is still being transcribed), so that wait ends at
 * the same moment when the transcription is the thing that hangs. It is a customer's wait and bounds nothing
 * else: the detached safety net waits for a transcript for NET_MEDIA_WAIT_MS, below.
 */
export const MEDIA_HOLD_MAX_MS = readNumber("BOT_MEDIA_HOLD_MAX_MS", 25_000, { moreThan: 0 });

/**
 * How long the sale safety net waits for the transcript of a voice note the customer sent, after the owner
 * answered it (customerTextOnceUnderstood). Its own number, and not the customer's hold: the net is detached,
 * holds no lease and no turn slot, and a longer wait costs one table read a second, while the hold is a person
 * waiting for an answer. When the hold was cut from 120 s to 25 s the net went with it and gave up on a
 * transcript a row can still deliver: a first attempt may run 8 s to download and 18 s in the model, and the retry
 * starts at once with up to 18 s more, so the row ends up to about 46 s after its job starts, and a row queued
 * behind other chats' jobs (two at a time in this process) later still. A transcript missed here is an order
 * the customer dictated and the owner answered by hand that nobody books. Two attempts of two rows' worth is
 * the bound the net was designed for; BOT_NET_MEDIA_WAIT_MS changes it without a deploy.
 */
export const NET_MEDIA_WAIT_MS = readNumber("BOT_NET_MEDIA_WAIT_MS", 2 * MAX_ATTEMPTS * MEDIA_WAIT_MS, { moreThan: 0 });

export type BurstRow = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
  /**
   * What is known of this message's photos and voice notes (lib/bot/media.ts). Absent when nothing
   * is: the row is then its stored text, exactly as it was before media was understood.
   */
  media?: readonly MediaView[];
};

/**
 * `claimedAt` is the instant the burst's attempt rows were written. The turn's time budget is counted
 * from it (the lease is), and the history shows customer messages only up to it plus CLAIM_MARGIN_MS
 * (two seconds BEFORE it): anything later is the next burst's.
 *
 * `text` is what the model answers. The fields after `claimedAt` are there only when the burst was
 * claimed with its media in view, and all of them were written at the claim, from the same rows:
 * a turn must answer exactly what was claimed, so nothing is rendered again later (a photo that
 * arrives mid-turn belongs to the next burst).
 */
export type Burst = {
  messageIds: string[];
  text: string;
  claimedAt: Date;
  /** The customer's own words only, typed or spoken: what the reply language and a request for photos are read from. */
  spoken?: string;
  /** What the customer typed. */
  typed?: string;
  /** The transcripts of the burst's voice notes. */
  voice?: string[];
  /** A photo's description is part of `text`. */
  hasImage?: boolean;
  /** `text` holds a note about a photo, a voice note or an attachment, not only the customer's own typing. */
  mediaNotes?: boolean;
  /** The burst as the sale safety net must read it: a transcript marked as machine-written, a photo only as "[photo]". */
  commitmentText?: string;
};

/** What the claim asks lib/bot/media.ts to do about a burst that waits on its media. */
export type MediaWork = { kick: string[]; expire: string[]; discover: string[] };

/**
 * What a claim knows of the conversation's media. Read BEFORE the claim's transaction and outside
 * it, by loadBurstMedia: a failed read inside the transaction would abort the claim with it (a
 * server the migration has not reached must still answer), and nothing may wait on a model there.
 */
export type BurstMedia = {
  /**
   * The messages that were stored when the media was read. Media rows are written before their
   * message row, so every message in here had its media rows in the table when `byMessage` was
   * read. A message that is NOT in here landed afterwards: what is known of it may be out of date.
   */
  knownIds: ReadonlySet<string>;
  byMessage: ReadonlyMap<string, readonly MediaView[]>;
  /** The burst has waited on its media for MEDIA_HOLD_MAX_MS already: answer it with what is known. */
  overdue?: boolean;
};

/**
 * Customer messages the bot is leaving to the owner, because the owner typed a reply after them
 * before any turn claimed them.
 */
export type OwnerAnswered = {
  /** The customer messages the owner's reply covered, oldest first. */
  messageIds: string[];
  /** What the customer wrote in them, joined as a burst is. */
  customerText: string;
  ownerMessageId: string;
  ownerText: string;
  /**
   * A photo or voice note of these messages was still being understood when the owner's reply was
   * seen, so `customerText` says only "[voice message]": what the safety net must read is its
   * transcript, which lands a few seconds later (leaveToOwner waits for it).
   */
  awaitingMedia?: boolean;
};

export type ClaimOutcome =
  | { kind: "claimed"; burst: Burst }
  /**
   * Not yet. `media` is set when what the burst waits for is a photo or a voice note: the work
   * that moves it along (start a job, give up on a stuck one, look up what a message stored with
   * no text carried). `ownerAnswered` as on `none`, and on every wait that wrote those rows: they
   * are written whatever happens to the burst, and what the owner answered must still be looked at
   * once. A media wait is the common case — a photo takes seconds to understand, and the owner's
   * reply to the messages before it does not wait for that.
   */
  | { kind: "wait"; wakeAt: Date; media?: MediaWork; ownerAnswered?: OwnerAnswered }
  /** A burst is ready, and nothing was written: read the thread from Meta, then claim. */
  | { kind: "refresh" }
  /** `ownerAnswered` is set when this call found the owner's reply covering the newest messages and recorded it. */
  | { kind: "none"; ownerAnswered?: OwnerAnswered };

export type SelectBurstOptions = ClassifyOptions & {
  /** The Page rows' kinds, when the caller has already classified them. */
  kinds?: ReadonlyMap<string, PageKind>;
  /**
   * False puts the walk back as it was before the owner's replies were told apart: every Page row
   * that is not the bot's ends the burst and nothing is recorded as answered by the owner.
   * Defaults to the BOT_OWNER_RULES switch.
   */
  ownerRules?: boolean;
};

function isBotRow(row: BurstRow, kinds: ReadonlyMap<string, PageKind>): boolean {
  return row.senderType === "page_bot" || kinds.get(row.messageId) === "bot";
}

/**
 * A customer's message as the burst reads it: what renderMessage makes of it when something is
 * known of its photos and voice notes, and otherwise its stored text, as before. "" for a message
 * with nothing to answer (no text and nothing understood, or too old to answer from media alone).
 */
function burstTextOf(row: BurstRow, now: Date): string {
  return row.media ? renderMessage(row, row.media, "burst", now).text : (row.messageText ?? "").trim();
}

/**
 * A photo or voice note of this message was looked at, or is about to be: the message is more than its
 * stored text. Such a message is never a repeat tap — two voice notes store the same placeholder.
 */
export function hasReadMedia(row: BurstRow): boolean {
  return (row.media ?? []).some(
    (item) => item.status !== "skipped" && (item.kind === "image" || item.kind === "audio" || item.kind === "video" || item.kind === "file"),
  );
}

export type BurstWalk = {
  /** The burst, oldest first. */
  burst: BurstRow[];
  /**
   * Customer messages within the burst's reach that were stored with no text and of whose
   * attachments nothing is known yet, young enough to be answered once it is. Oldest first.
   * The conversations sync stores a photo or a voice note that way when it sees it before the
   * webhook does; nothing else would ever look at what such a message carried.
   */
  blank: BurstRow[];
};

/**
 * The contiguous run of unanswered customer messages at the end of the thread.
 *
 * Walks newest→oldest and stops at the first thing that ends a burst:
 *  - a customer message already claimed: everything older belongs to a previous reply;
 *  - a customer message older than ten minutes with any Page row after it;
 *  - the size bounds.
 *
 * A customer message the owner has answered is passed over, not the end of the walk: one the owner's newest
 * reply is stamped after (lib/bot/pageRows.ts ownerAnswersCustomer: a Graph stamp counts from the START of its
 * second, so a message that crossed the owner's line inside that second is still owed an answer). The owner's
 * reply answers everything before it, and selectOwnerAnswered lists those messages; what stays in the walk is
 * the message in the owner's own second that no stamp can place before or after his line.
 *
 * A Page row no longer ends the walk by being there. Until Page messages arrived in real time
 * every non-customer row did, and that was safe only because those rows reached the database a
 * minute or two late. Seen within a second, Meta's own "X replied to an ad." or an ad question's
 * automatic answer would land between the customer's message and the claim, the burst would be
 * empty, and the customer would get no reply at all. So a notice, an automatic row and an owner row
 * with no text are passed over, and only a reply the owner typed answers anything.
 *
 * Messages with nothing to answer are skipped WITHOUT ending the walk. They are attachment-only
 * rows whose content nobody could read, and they must not become the burst's first message — an
 * old photo would otherwise set firstAt, trip the hard cap immediately, and defeat the quiet
 * window. Leaving them unclaimed matches the behaviour they have always had. A message whose
 * photo or voice note WAS understood has something to answer and is part of the burst (while it
 * is young: see MEDIA_ANSWER_MAX_AGE_MS), and the size bound counts the text the model will be
 * shown, not the stored one — twenty transcripts are twenty times 1,500 characters.
 *
 * @param rowsNewestFirst messages ordered newest first
 */
export function walkBurst(
  rowsNewestFirst: BurstRow[],
  claimedIds: Set<string>,
  now: Date = new Date(),
  /**
   * Epoch ms of the latest claim in this thread. A message behind a bot reply is rescued when it is
   * stamped later than that claim plus CLAIM_MARGIN_MS (history.ts: two seconds BEFORE the claim): the
   * turn's history hides exactly those customer messages, so the turn did not see them and answering
   * them now is not a double reply. One stamped earlier was in the history once it had reached the
   * database. The two rules are complements of one stamp against one instant.
   */
  lastClaimAt = 0,
  opts: SelectBurstOptions = {},
): BurstWalk {
  const ownerRules = opts.ownerRules ?? ownerRulesEnabled();
  // With the rules off nothing is classified: the walk reads sender types alone, as it used to.
  const kinds: ReadonlyMap<string, PageKind> = ownerRules ? (opts.kinds ?? classifyPageRows(rowsNewestFirst, opts)) : new Map();
  // Worked out over the whole slab first, not while walking: Graph stamps the owner's reply in
  // whole seconds, so a customer message from the same second can sort above the reply it precedes.
  const answeredBefore = ownerRules ? answeredCutoff(rowsNewestFirst, kinds) : 0;
  const burst: BurstRow[] = [];
  const blank: BurstRow[] = [];
  let chars = 0;
  let behindBotAt: number | null = null;
  let behindPageRow = false;
  for (const row of rowsNewestFirst) {
    // A bot reply does not hide a message that landed WHILE its turn was running: that message
    // is older than the reply, unclaimed, and the model never saw it. Breaking at every page_bot
    // row made runBurstTurn's post-turn drain find nothing, so 28 such messages (26 Oct–3 Nov:
    // "როგორ შევუკვეთო?", "და რა ღირს", "200" correcting "20 მეტრი"…) were never answered.
    // Only a true mid-turn message is rescued — one turn's length or less before that reply, and
    // recent (the drain runs right after each turn) — so nothing old is answered late, e.g. on
    // the first sweep after a deploy. Every message a turn did answer is CLAIMED, which still
    // stops the walk below.
    if (isBotRow(row, kinds)) {
      behindBotAt = row.createdTime.getTime();
      continue;
    }
    if (row.senderType !== "customer") {
      if (!ownerRules) break;
      behindPageRow = true;
      continue;
    }
    // Passed over, not the end of the walk: "answered" is not a function of the raw stamp alone. A Graph stamp is the
    // start of its second and a webhook stamp is exact, so inside the owner's own second a message that sorts BELOW an
    // answered one can still be after the owner's line (a whole-second stamp may be .999). Ending the walk here left
    // that message in no burst and, because selectOwnerAnswered reads it as not answered, in no owner_answered row
    // either: nobody replied, nothing was recorded, no safety net ran (R2-STAMP-1). Nothing old is revived by going
    // on: every older message outside that one second is answered by the same comparison and passed over the same
    // way, and a message behind a reply of the bot's is still held by the rescue rules below.
    if (ownerAnswersCustomer(answeredBefore, row)) continue;
    // Passing over Page rows must not wake the dead. Every customer message that sits behind one
    // used to be out of reach for good; without this bound the first sweep after the deploy would
    // answer a 20-hour-old message whose only "answer" had been an ad notice.
    if (behindPageRow && now.getTime() - row.createdTime.getTime() > RESCUE_WINDOW_MS) break;
    if (
      behindBotAt !== null &&
      (behindBotAt - row.createdTime.getTime() > LEASE_MS ||
        now.getTime() - row.createdTime.getTime() > RESCUE_WINDOW_MS ||
        row.createdTime.getTime() <= lastClaimAt + CLAIM_MARGIN_MS)
    ) {
      break;
    }
    if (claimedIds.has(row.messageId)) break;
    const text = burstTextOf(row, now);
    if (text === "") {
      if (isBlankText(row.messageText) && row.media === undefined && now.getTime() - row.createdTime.getTime() <= MEDIA_ANSWER_MAX_AGE_MS) {
        blank.push(row);
      }
      continue;
    }
    if (burst.length >= MAX_BURST_MESSAGES) break;
    if (chars + text.length > MAX_BURST_CHARS && burst.length > 0) break;
    chars += text.length;
    burst.push(row);
  }
  return { burst: burst.reverse(), blank: blank.reverse() };
}

/** The burst alone, oldest first: walkBurst for the callers that have no use for the rest. */
export function selectBurst(
  rowsNewestFirst: BurstRow[],
  claimedIds: Set<string>,
  now: Date = new Date(),
  lastClaimAt = 0,
  opts: SelectBurstOptions = {},
): BurstRow[] {
  return walkBurst(rowsNewestFirst, claimedIds, now, lastClaimAt, opts).burst;
}

/**
 * The customer messages the owner's newest typed reply answered before any turn claimed them:
 * recent, with text, newest first up to the first one that is already claimed. Null when there are
 * none. They get an `owner_answered` attempt row, so they stop reading as "nobody answered" and
 * the sale safety net looks at them exactly once.
 */
export function selectOwnerAnswered(
  rowsNewestFirst: BurstRow[],
  claimedIds: Set<string>,
  now: Date = new Date(),
  lastClaimAt = 0,
  opts: SelectBurstOptions = {},
): { rows: BurstRow[]; owner: BurstRow } | null {
  if (!(opts.ownerRules ?? ownerRulesEnabled())) return null;
  const kinds = opts.kinds ?? classifyPageRows(rowsNewestFirst, opts);
  const owner = latestOwnerAnswer(rowsNewestFirst, kinds);
  if (!owner) return null;
  const answeredBefore = owner.createdTime.getTime();
  // Where a bot reply sits relative to the owner's row keeps its reading: the end of the owner's second.
  const ownerEndMs = pageStampMs(owner);
  const answered: BurstRow[] = [];
  let behindBotAt: number | null = null;
  for (const row of rowsNewestFirst) {
    const at = row.createdTime.getTime();
    if (isBotRow(row, kinds)) {
      if (at <= ownerEndMs) behindBotAt = at;
      continue;
    }
    if (row.senderType !== "customer" || !ownerAnswersCustomer(answeredBefore, row)) continue;
    // Older than this it stays as it always was, with no row: nothing to book, and the first run
    // after the deploy must not stamp a day of old chats.
    if (now.getTime() - at > RESCUE_WINDOW_MS) break;
    // Behind a bot reply and not a mid-turn message: that reply's turn had it in view.
    if (behindBotAt !== null && (behindBotAt - at > LEASE_MS || at <= lastClaimAt + CLAIM_MARGIN_MS)) break;
    if (claimedIds.has(row.messageId)) break;
    if (isBlankText(row.messageText)) continue;
    if (answered.length >= MAX_BURST_MESSAGES) break;
    answered.push(row);
  }
  return answered.length > 0 ? { rows: answered.reverse(), owner } : null;
}

/** How recent an answered message must be for an identical new one to count as a repeat tap. */
export const REPEAT_WINDOW_MS = 10 * 60_000;

/** How old a message that landed mid-turn may be and still be answered by the post-turn drain. */
export const RESCUE_WINDOW_MS = 10 * 60_000;

/** Same text for repeat detection: trimmed, case- and punctuation-insensitive. */
export function normalizeRepeat(text: string | null): string {
  return (text ?? "").trim().toLowerCase().replace(/[\s?!.,;:)(]+/g, " ").trim();
}

/** Quiet long enough, or waited long enough. */
export function isBurstReady({ firstAt, lastAt, now }: { firstAt: Date; lastAt: Date; now: Date }): boolean {
  return (
    now.getTime() - lastAt.getTime() >= QUIET_WINDOW_MS ||
    now.getTime() - firstAt.getTime() >= MAX_WAIT_MS
  );
}

/** Whichever deadline comes first. */
export function nextWakeAt({ firstAt, lastAt }: { firstAt: Date; lastAt: Date }): Date {
  return new Date(Math.min(lastAt.getTime() + QUIET_WINDOW_MS, firstAt.getTime() + MAX_WAIT_MS));
}

/**
 * Joins a burst into the single message the model answers.
 *
 * Newline, never space: a burst is very often "name / phone / address" typed on separate
 * lines, and space-joining would run structured details together into one unparseable string.
 */
export function combineBurstText(rows: BurstRow[]): string {
  return rows
    .map((row) => (row.messageText ?? "").trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

export type RenderedBurst = Required<Omit<Burst, "messageIds" | "claimedAt">>;

/**
 * A burst as the turn will read it, with what was understood of its photos and voice notes in
 * place of the "ask them to write it" placeholder. For rows nothing is known about it is
 * combineBurstText: the stored texts, joined by newlines.
 *
 * Written once, at the claim, from the rows the claim saw. Rebuilding it later, from whatever the
 * media table held by then, could bring in a photo that arrived after the claim — which the
 * post-turn drain would then answer a second time.
 */
export function renderBurst(rows: readonly BurstRow[], now: Date = new Date()): RenderedBurst {
  const join = (texts: string[]) => texts.filter((text) => text.length > 0).join("\n");
  const shown = rows.map((row) => renderMessage(row, row.media, "burst", now));
  return {
    text: join(shown.map((message) => message.text)),
    spoken: join(shown.map((message) => message.spoken)),
    typed: join(shown.map((message) => message.typed)),
    voice: shown.flatMap((message) => message.voice),
    hasImage: shown.some((message) => message.hasImage),
    mediaNotes: shown.some((message) => message.text !== "" && message.text !== message.typed),
    commitmentText: join(rows.map((row) => renderMessage(row, row.media, "commitment", now).text)),
  };
}

/** How soon a claim that saw a message newer than its media read looks again, with a fresh read. */
const MEDIA_REREAD_MS = MIN_TIMER_MS;

/** `work` is null when all the burst needs is a fresh read of its media. */
export type MediaHold = { state: "ready" } | { state: "wait"; wakeAt: Date; work: MediaWork | null };

/**
 * Whether the burst may be answered as far as photos and voice notes go. Decided here, before the
 * claim, and never inside a turn: a turn that waited on a transcription would outlive its lease
 * (a 25 s wait plus a 90 s turn against 120 s), and a message that landed during the wait would
 * be shown to the model and then answered again by the drain.
 *
 * The burst waits while:
 *  - a message of it, or a recent Page message, landed after the media was read (`work` null:
 *    what is known of that message may be stale, so the media is read again);
 *  - a photo or voice note of it is still being understood — or one the Page sent in the last ten
 *    minutes, so the bot does not answer over an owner's voice note that is half transcribed;
 *  - a message in its reach was stored with no text and nobody has looked at what it carried.
 * Each of these ends in a row within a bounded time (mediaCore.mediaGate, media.discoverMedia),
 * and `overdue` ends the wait whatever the rows say.
 */
export function mediaHold(a: {
  burst: readonly BurstRow[];
  blank: readonly BurstRow[];
  /** Every row the claim read, newest first, with its media attached. */
  rows: readonly BurstRow[];
  media: BurstMedia;
  now: Date;
}): MediaHold {
  const { media, now } = a;
  if (media.overdue) return { state: "ready" };
  const at = now.getTime();
  const pageSide = a.rows.filter((row) => row.senderType !== "customer" && at - row.createdTime.getTime() <= PAGE_MEDIA_WINDOW_MS);
  const unseen = (row: BurstRow) => !media.knownIds.has(row.messageId);
  if (a.burst.some(unseen) || a.blank.some(unseen) || pageSide.some(unseen)) {
    return { state: "wait", wakeAt: new Date(at + MEDIA_REREAD_MS), work: null };
  }
  const discover = a.blank.map((row) => row.messageId);
  const gate = mediaGate([...a.burst, ...pageSide].flatMap((row) => row.media ?? []), now);
  if (gate.state === "ready" && discover.length === 0) return { state: "ready" };
  // A discovery tells the queue when it has written its rows; the recheck is for one that had nothing new to write.
  const recheck = at + GATE_RECHECK_MS;
  const wake = gate.state === "ready" ? recheck : discover.length > 0 ? Math.min(gate.wakeAt.getTime(), recheck) : gate.wakeAt.getTime();
  return {
    state: "wait",
    wakeAt: new Date(wake),
    work: { kick: gate.state === "wait" ? gate.kick : [], expire: gate.state === "wait" ? gate.expire : [], discover },
  };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** At most one line a minute: a fault in the owner rules would otherwise log on every claim and every sweep. */
function warnOwnerRulesFailed(err: unknown): void {
  const state = globalThis as unknown as { __tnluOwnerRulesWarnedAt?: number };
  if (Date.now() - (state.__tnluOwnerRulesWarnedAt ?? 0) < 60_000) return;
  state.__tnluOwnerRulesWarnedAt = Date.now();
  console.error("[bot] telling the owner's messages apart failed; bursts are selected the old way:", err);
}

/** The same, for a fault in showing photos and voice notes: the burst is then read from its stored texts alone. */
function warnMediaFailed(err: unknown): void {
  const state = globalThis as unknown as { __tnluBurstMediaWarnedAt?: number };
  if (Date.now() - (state.__tnluBurstMediaWarnedAt ?? 0) < 60_000) return;
  state.__tnluBurstMediaWarnedAt = Date.now();
  console.error("[bot] reading a burst's photos and voice notes failed; it is answered from its stored texts:", err);
}

// When each conversation first had to wait for its media, for as long as it keeps waiting. On
// globalThis, not module state: Next bundles the sweep apart from the webhook and each bundle runs
// its own claims, and a clock one of them cannot see would never run out.
const globalForMediaHold = globalThis as unknown as { __tnluMediaWaitSince?: Map<string, number> };
const mediaWaitSince: Map<string, number> = (globalForMediaHold.__tnluMediaWaitSince ??= new Map());

/** The hold clock of one conversation: has its burst waited for photos and voice notes for MEDIA_HOLD_MAX_MS? */
function mediaHoldOverdue(conversationId: string, now: Date): boolean {
  const since = mediaWaitSince.get(conversationId);
  return since !== undefined && now.getTime() - since >= MEDIA_HOLD_MAX_MS;
}

/** When this conversation's media hold runs out, in epoch ms, or null while no hold is running. */
export function mediaHoldEndsAt(conversationId: string): number | null {
  const since = mediaWaitSince.get(conversationId);
  return since === undefined ? null : since + MEDIA_HOLD_MAX_MS;
}

/**
 * When a wait that carries media work wakes: the moment the gate asked for, but never later than the end
 * of the hold. Without it the claim that ends the hold would come at the gate's next wake — up to the
 * end of a row's own 30 s deadline — and a wait of 25 s became 33-39 s in the measurements. A hold that
 * has already run out is not clamped: the next claim reads it as overdue whenever it comes, and a wake in
 * the past would re-arm the timer at its floor over and over. Only waits that carry media work are
 * clamped; a wait for a turn's lease or for the quiet window keeps its own wake.
 */
export function mediaWaitWakeMs(wakeAt: number, holdEndsAt: number | null, now: number): number {
  if (holdEndsAt === null || holdEndsAt <= now) return wakeAt;
  return Math.min(wakeAt, holdEndsAt);
}

/**
 * Starts the clock when a claim waits on media work, and stops it on any outcome that is not a wait.
 * Not on a wait that has no media work (the quiet window, a turn's lease): the burst is still held
 * for its media then, and a clock that restarted at every such wait would never reach the limit.
 */
function trackMediaWait(conversationId: string, outcome: Exclude<ClaimOutcome, { kind: "refresh" }>): void {
  if (outcome.kind !== "wait") {
    mediaWaitSince.delete(conversationId);
    return;
  }
  if (!outcome.media || mediaWaitSince.has(conversationId)) return;
  if (mediaWaitSince.size >= 500) mediaWaitSince.delete(mediaWaitSince.keys().next().value as string);
  mediaWaitSince.set(conversationId, Date.now());
}

/**
 * What a claim knows of the conversation's photos and voice notes: null when there is nothing to
 * know (BOT_MEDIA is off, or the read failed), and then the claim decides exactly as it did before
 * media was understood. Never an empty BurstMedia in place of that: with one, a blank message would
 * be sent to discovery on every look and the burst would wait on a feature that is switched off.
 *
 * The messages are read FIRST and their media second. Media rows are written before their message
 * row (lib/bot/media.ts), so a message that is in `knownIds` had its rows in the table when they were
 * read; the other order could show a message together with a media list from before its rows. The
 * slab is the claim's own (the same window, order and size), so what the claim then reads inside its
 * transaction is either in here or newer, and the newer is waited for.
 *
 * Read outside the claim's transaction on purpose: a failed statement inside it would abort the
 * claim, and a database that has not been migrated yet must still answer its customers.
 */
export async function loadBurstMedia(conversationId: string, now: Date = new Date()): Promise<BurstMedia | null> {
  if (!mediaEnabled()) return null;
  try {
    const slab = await prisma.message.findMany({
      where: { conversationId, createdTime: { gte: new Date(now.getTime() - RECENT_WINDOW_MS) } },
      orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
      take: BURST_SLAB_ROWS,
      select: { messageId: true },
    });
    const messageIds = slab.map((row) => row.messageId);
    // Never throws: a table that is not there reads as "nothing understood".
    const byMessage = await loadMediaByMessage({ messageIds });
    return { knownIds: new Set(messageIds), byMessage, overdue: mediaHoldOverdue(conversationId, now) };
  } catch (err) {
    warnMediaFailed(err);
    return null;
  }
}

/**
 * Decide and claim, in one short transaction. The ONLY place a messenger reply is claimed.
 *
 * Two invariants a future edit must not break:
 *  1. This transaction commits BEFORE the model turn starts. pg_advisory_xact_lock is
 *     released at commit, and a 10-30s LLM call must never sit inside a database transaction.
 *  2. The lock key is namespaced 'bot-reply:', NOT bare hashtext(conversationId).
 *     recordOrder/recordLostSale take the bare key DURING the turn; if anyone ever widened
 *     this transaction to wrap the turn, a shared key would self-deadlock.
 *
 * @param opts.skipGlobalFlag in-process verification only — never reachable over HTTP. Exists
 *   so tests never have to flip bot_enabled_global, which would arm the live poller against
 *   real customer threads.
 * @param opts.deferForRefresh a ready burst is not claimed: the call returns `refresh` and writes
 *   nothing, so the caller can read the thread from Meta and claim on the next call. The read has
 *   to come BEFORE the claim, so that the burst and the owner's replies are judged on the fresh rows:
 *   a read after it could only feed the post-turn drain. (The history bound and the drain's rescue rule
 *   are complements of one stamp against the claim's instant, whenever the history is read.)
 * @param opts.media what is known of the conversation's photos and voice notes, read by
 *   loadBurstMedia right before this call. With it a burst waits until its media is understood,
 *   and is claimed with the transcript or description in its text. Without it — BOT_MEDIA off,
 *   the read failed, or a caller that has none — every message is its stored text and the claim
 *   decides exactly as it did before media was understood.
 */
export async function claimReadyBurst(
  conversationId: string,
  opts: { skipGlobalFlag?: boolean; deferForRefresh?: boolean; media?: BurstMedia | null } = {},
): Promise<ClaimOutcome> {
  // What Claude sent to this chat, read before the transaction and outside it, like the media: a read
  // that fails inside the transaction aborts the claim with it, and this one is optional (it never
  // throws and answers "none" when the audit table cannot be read). The slab below covers 24 hours.
  // A message sent that way is stored as the Page's like the owner's own lines; read as the owner's
  // it would answer the customer's question and the bot would stay silent.
  const broadcastMessageIds = ownerRulesEnabled() ? await loadBroadcastMessageIds(conversationId, new Date(Date.now() - RECENT_WINDOW_MS)) : undefined;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('bot-reply:' || ${conversationId}))`;

      // Both kill switches are re-read HERE, inside the lock and after the wait — not when the
      // reply was scheduled. The delay this module introduces makes that a real requirement:
      // an operator who turns the bot off during the quiet window must stop the reply.
      if (!opts.skipGlobalFlag) {
        const flag = await tx.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
        if (flag?.value !== true) return { kind: "none" };
      }

      const conversation = await tx.conversation.findUnique({ where: { conversationId } });
      if (!conversation || !conversation.botEnabled || !conversation.participantPsid) return { kind: "none" };
      // Website threads carry a widget session id, not a PSID; /api/chat answers them
      // synchronously and they must never be pushed through the Send API.
      if (conversation.platform === "website") return { kind: "none" };

      const now = new Date();

      const lease = await tx.botReplyAttempt.findFirst({
        where: {
          channel: "messenger",
          conversationId,
          status: "pending",
          createdAt: { gt: new Date(now.getTime() - LEASE_MS) },
        },
        orderBy: { createdAt: "desc" },
      });
      if (lease) {
        return { kind: "wait", wakeAt: new Date(lease.createdAt.getTime() + LEASE_MS + 1_000) };
      }

      const rows = await tx.message.findMany({
        where: { conversationId, createdTime: { gte: new Date(now.getTime() - RECENT_WINDOW_MS) } },
        orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
        take: BURST_SLAB_ROWS,
        select: { messageId: true, senderType: true, messageText: true, createdTime: true },
      });

      const attempts = await tx.botReplyAttempt.findMany({
        where: { channel: "messenger", replyingToMessageId: { in: rows.map((row) => row.messageId) } },
        select: { replyingToMessageId: true, createdAt: true },
      });
      const claimed = new Set(attempts.map((attempt) => attempt.replyingToMessageId));
      const lastClaimAt = Math.max(0, ...attempts.map((attempt) => attempt.createdAt.getTime()));

      // Which Page rows are the owner's. A page_human row the reply log knows is the bot's own
      // message, stored under the wrong sender; read as the owner's it would end this burst.
      const unattributed = rows
        .filter((row) => row.senderType !== "customer" && row.senderType !== "page_bot")
        .map((row) => row.messageId);
      const ownSends =
        unattributed.length > 0
          ? await tx.botReplyAttempt.findMany({
              where: { sentMessageId: { in: unattributed } },
              select: { sentMessageId: true },
            })
          : [];

      // Authoritative re-read inside the lock: this is where the owner answering during the
      // quiet window correctly collapses the burst and the bot stays quiet.
      //
      // Telling the owner's rows apart is new code in front of every claim. If it ever throws, the
      // claim must not: the burst is then selected by sender type alone, as it was before, and the
      // customer still gets an answer. Showing what was understood of photos and voice notes is
      // newer still and gets the same treatment one step earlier: if it throws, the burst is read
      // from the stored texts, with the owner rules still on.
      let mediaInView: BurstMedia | null = opts.media ?? null;
      const withMedia = (known: BurstMedia | null): BurstRow[] =>
        known
          ? rows.map((row) => {
              const understood = known.byMessage.get(row.messageId);
              return understood ? { ...row, media: understood } : row;
            })
          : rows;
      let kinds: ReadonlyMap<string, PageKind> = new Map();
      let walk: BurstWalk;
      let rendered: RenderedBurst | null = null;
      let answered: { rows: BurstRow[]; owner: BurstRow } | null = null;
      try {
        kinds = classifyPageRows(rows, {
          participantName: conversation.participantName,
          botMessageIds: new Set(ownSends.flatMap((attempt) => (attempt.sentMessageId ? [attempt.sentMessageId] : []))),
          broadcastMessageIds,
        });
        try {
          walk = walkBurst(withMedia(mediaInView), claimed, now, lastClaimAt, { kinds });
          rendered = mediaInView ? renderBurst(walk.burst, now) : null;
        } catch (err) {
          if (!mediaInView) throw err;
          warnMediaFailed(err);
          mediaInView = null;
          rendered = null;
          walk = walkBurst(rows, claimed, now, lastClaimAt, { kinds });
        }
        answered = selectOwnerAnswered(withMedia(mediaInView), claimed, now, lastClaimAt, { kinds });
      } catch (err) {
        warnOwnerRulesFailed(err);
        kinds = new Map();
        answered = null;
        mediaInView = null;
        rendered = null;
        walk = walkBurst(rows, claimed, now, lastClaimAt, { ownerRules: false });
      }
      const media: BurstMedia | null = mediaInView;
      const burst = walk.burst;
      const blank = walk.blank;

      // What the burst still waits for of its photos and voice notes. A fault in working that out
      // reads as "nothing": the burst is then answered as it would have been without them.
      const mediaStillOpen = (): MediaHold => {
        if (!media) return { state: "ready" };
        try {
          return mediaHold({ burst, blank, rows: withMedia(media), media, now });
        } catch (err) {
          warnMediaFailed(err);
          return { state: "ready" };
        }
      };
      // The sale safety net reads a transcript as machine-written and a photo as "[photo]": text in
      // a screenshot is not the customer committing (lib/sales/commitmentCheck.ts).
      const forSafetyNet = (messages: BurstRow[]): string => {
        if (!media) return combineBurstText(messages);
        try {
          return renderBurst(messages, now).commitmentText;
        } catch (err) {
          warnMediaFailed(err);
          return combineBurstText(messages);
        }
      };

      // What the owner already answered gets its rows the moment it is seen, whatever happens to
      // the burst after it: these messages will never be claimed by a turn, and without a row
      // they would read as unanswered forever and be looked at again by every sweep. Written on
      // every way out of this transaction but `refresh`, which must write nothing.
      const ownerAnswered: OwnerAnswered | undefined = answered
        ? {
            messageIds: answered.rows.map((row) => row.messageId),
            customerText: forSafetyNet(answered.rows).slice(0, MAX_BURST_CHARS),
            ownerMessageId: answered.owner.messageId,
            ownerText: ownerReplyText(answered.owner, kinds.get(answered.owner.messageId)),
            ...(answered.rows.some((row) => row.media?.some((item) => item.status === "pending")) ? { awaitingMedia: true } : {}),
          }
        : undefined;
      const recordOwnerAnswered = async () => {
        if (!answered) return;
        await tx.botReplyAttempt.createMany({
          data: answered.rows.map((row) => ({
            channel: "messenger",
            conversationId,
            replyingToMessageId: row.messageId,
            status: "owner_answered",
            createdAt: now,
          })),
        });
      };

      if (burst.length === 0) {
        await recordOwnerAnswered();
        // Nothing to answer — unless a message stored with no text is waiting to be looked at: its
        // photo or voice note may turn out to be a question. Then this is a wait, not the end.
        const open = blank.length > 0 ? mediaStillOpen() : null;
        if (open?.state === "wait") {
          return {
            kind: "wait",
            wakeAt: open.wakeAt,
            ...(open.work ? { media: open.work } : {}),
            ...(ownerAnswered ? { ownerAnswered } : {}),
          };
        }
        return { kind: "none", ...(ownerAnswered ? { ownerAnswered } : {}) };
      }

      const open = mediaStillOpen();
      // A message here landed after the media was read, so what this claim knows of it may be out of
      // date: its voice note may be in the table by now. Looked at again in a moment, with a fresh
      // read, before anything is decided about it — the repeat rule below included.
      if (open.state === "wait" && open.work === null) {
        await recordOwnerAnswered();
        return { kind: "wait", wakeAt: open.wakeAt, ...(ownerAnswered ? { ownerAnswered } : {}) };
      }

      // A repeat of what was just answered — the same ad button tapped again WHILE the first
      // tap's reply was being written ("როგორ მუშაობს?" ×3) — is claimed without a second reply,
      // or the post-turn drain would send the same answer again. It is compared only with the
      // claimed run directly behind it (the messages that turn was answering), and it must be
      // older than the bot's latest message. So an identical "კი" typed AFTER a reply, to a new
      // question, is always answered. A burst with anything new in it is answered whole.
      //
      // "Directly behind" is broken only by a reply: the bot's or one the owner typed. Counting
      // every Page row was harmless while they arrived late; in real time an "Auto-label added"
      // notice or the ad's automatic answer lands between two taps, the first tap falls out of the
      // compared run, and the repeat is answered twice.
      //
      // A message whose photo or voice note was looked at is never a repeat. Two voice notes store
      // the same placeholder text, so the second one sent while the first was being answered read as
      // "the same button tapped again" and was dropped — harmless while neither could be heard, a
      // lost question once they can (on 6 Nov a customer sent three voice notes in a row).
      const firstMs = burst[0].createdTime.getTime();
      // With the owner rules switched off this check reads sender types alone, as it used to.
      const ownerRules = ownerRulesEnabled();
      const isBot = (row: BurstRow) => (ownerRules ? isBotRow(row, kinds) : row.senderType === "page_bot");
      const isReply = (row: BurstRow) =>
        !ownerRules || isBot(row) || (kinds.get(row.messageId) === "owner" && !isBlankText(row.messageText));
      const priorPageMs = Math.max(
        0,
        ...rows
          .filter((row) => row.senderType !== "customer" && isReply(row) && row.createdTime.getTime() < firstMs)
          .map((row) => row.createdTime.getTime()),
      );
      const newestBotAt = Math.max(0, ...rows.filter(isBot).map((row) => row.createdTime.getTime()));
      const answeredLately = new Set(
        rows
          .filter((row) => row.senderType === "customer" && claimed.has(row.messageId))
          .filter((row) => row.createdTime.getTime() > priorPageMs && row.createdTime.getTime() < firstMs)
          .filter((row) => now.getTime() - row.createdTime.getTime() < REPEAT_WINDOW_MS)
          .map((row) => normalizeRepeat(row.messageText)),
      );
      if (
        burst.every(
          (row) =>
            !hasReadMedia(row) &&
            row.createdTime.getTime() < newestBotAt &&
            answeredLately.has(normalizeRepeat(row.messageText)),
        )
      ) {
        await recordOwnerAnswered();
        await tx.botReplyAttempt.createMany({
          data: burst.map((row) => ({
            channel: "messenger",
            conversationId,
            replyingToMessageId: row.messageId,
            status: "skipped_repeat",
            createdAt: now,
          })),
        });
        return { kind: "none", ...(ownerAnswered ? { ownerAnswered } : {}) };
      }

      const firstAt = burst[0].createdTime;
      const lastAt = burst[burst.length - 1].createdTime;
      if (!isBurstReady({ firstAt, lastAt, now })) {
        await recordOwnerAnswered();
        // Still typing. What the burst's media needs is started all the same, so that it is
        // understood by the time the customer has stopped.
        return {
          kind: "wait",
          wakeAt: nextWakeAt({ firstAt, lastAt }),
          ...(open.state === "wait" && open.work ? { media: open.work } : {}),
          ...(ownerAnswered ? { ownerAnswered } : {}),
        };
      }

      // Quiet long enough, but a photo or a voice note of the burst is not understood yet. The
      // wait is here, before the claim, and never inside the turn (see mediaHold).
      if (open.state === "wait") {
        await recordOwnerAnswered();
        return { kind: "wait", wakeAt: open.wakeAt, ...(open.work ? { media: open.work } : {}), ...(ownerAnswered ? { ownerAnswered } : {}) };
      }

      // Ready. Handed back unclaimed, with nothing written, so the thread can be read from Meta
      // first (see deferForRefresh above); the call after that read claims on the fresh rows.
      if (opts.deferForRefresh) return { kind: "refresh" };

      await recordOwnerAnswered();
      // No skipDuplicates: this is a single multi-row INSERT, so a racing claimer's P2002
      // aborts the whole batch and rolls back. The loser claims nothing — never a partial
      // burst — and the unique constraint stays a real guard even for a path that somehow
      // bypassed the advisory lock. Claiming EVERY id is what stops a coalesced fragment
      // from re-triggering a second reply through the sweeper later.
      //
      // createdAt is this transaction's own `now`, not the database default: the lease, the
      // rescue rule and the history bound (Burst.claimedAt) then all count from one instant.
      await tx.botReplyAttempt.createMany({
        data: burst.map((row) => ({
          channel: "messenger",
          conversationId,
          replyingToMessageId: row.messageId,
          status: "pending",
          createdAt: now,
        })),
      });

      return {
        kind: "claimed",
        burst: {
          messageIds: burst.map((row) => row.messageId),
          // Rendered above, from the very rows that were just claimed.
          text: rendered ? rendered.text : combineBurstText(burst),
          claimedAt: now,
          ...(rendered
            ? {
                spoken: rendered.spoken,
                typed: rendered.typed,
                voice: rendered.voice,
                hasImage: rendered.hasImage,
                mediaNotes: rendered.mediaNotes,
                commitmentText: rendered.commitmentText,
              }
            : {}),
        },
      };
    },
    // Prisma's 5s default is too tight here: this transaction opens by BLOCKING on the
    // advisory lock, so under a real race it waits out another claimer before doing any work
    // of its own. A timeout would abort the loser rather than letting it observe the claim
    // and stand down cleanly.
    { timeout: 15_000, maxWait: 10_000 });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "none" };
    throw err;
  }
}

// A module-level Map wouldn't survive dev-mode HMR re-evaluating this module — globalThis
// does, so a hot reload never leaves a second orphaned timer armed for a conversation.
const globalForQueue = globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> };
const timers: Map<string, NodeJS.Timeout> = (globalForQueue.__tnluReplyTimers ??= new Map());

let activeTurns = 0;
/** Thread reads in flight ahead of a claim; counted with the turns so a backlog cannot fire them all at Meta at once. */
let refreshing = 0;

function clearTimer(conversationId: string) {
  const existing = timers.get(conversationId);
  if (existing) {
    clearTimeout(existing);
    timers.delete(conversationId);
  }
}

/**
 * The delay a reply timer is armed with, whatever computed it. Never under MIN_TIMER_MS, never over what a timer
 * can wait, and never a number that is not one: setTimeout(fn, NaN) fires after 1 ms, and each firing is a claim
 * transaction (an advisory lock and six to eight statements) that waits again and re-arms with the same NaN:
 * 685 transactions in 1.5 s for ONE waiting chat, measured with a quiet window of "abc". A delay that cannot be
 * read is the retry delay, the one a turn that cannot start yet gets.
 */
export function timerDelayMs(delayMs: number): number {
  if (!Number.isFinite(delayMs)) return CONCURRENCY_RETRY_MS;
  return Math.min(MAX_TIMER_MS, Math.max(MIN_TIMER_MS, delayMs));
}

/** Replaces, never stacks: each new message re-arms the single timer for its conversation. */
function armTimer(conversationId: string, delayMs: number) {
  clearTimer(conversationId);
  const timer = setTimeout(() => {
    timers.delete(conversationId);
    void scheduleBurstReply(conversationId).catch((err) =>
      console.error("[bot] scheduled burst reply failed:", err),
    );
  }, timerDelayMs(delayMs));
  timers.set(conversationId, timer);
}

/**
 * Runs the turn and, when it is finished and the attempt rows have reached a terminal
 * status, drains anything that arrived while it was running.
 *
 * Detached from the caller on purpose: the webhook, the sync walk and the sweeper all call
 * scheduleBurstReply, and none of them should block for 10-30s waiting on a model.
 */
async function runBurstTurn(conversationId: string, burst: Burst): Promise<void> {
  activeTurns += 1;
  try {
    await replyToMessage(conversationId, burst);
  } catch (err) {
    console.error("[bot] burst reply failed:", err);
  } finally {
    activeTurns -= 1;
    // Messages that landed mid-turn were blocked by the lease; pick them up now (with their
    // own quiet window) rather than leaving them for the next sweep.
    void scheduleBurstReply(conversationId).catch((err) =>
      console.error("[bot] post-turn drain failed:", err),
    );
  }
}

/** How often a net that waits for a transcript looks at the rows again: a tenth of its wait, a second at most. */
const MEDIA_POLL_MS = Math.min(1_000, Math.max(50, Math.round(NET_MEDIA_WAIT_MS / 10)));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What the customer wrote in messages the owner answered, once their photos and voice notes are
 * understood. The claim that saw the owner's reply stamped these messages at once, and what it read of a
 * voice note still being transcribed was "[voice message]": the net would have run on that, found no
 * commitment, and nothing looks at a stamped message again — an order the customer dictated and the owner
 * answered within seconds was never booked. Waits for the rows to end (a few seconds when the provider is well;
 * NET_MEDIA_WAIT_MS at most, which is its own number and longer than the customer's hold, and the sweep ends
 * stuck rows within minutes) and renders the same messages again. It holds no turn slot and no lease: it is
 * detached, like the net itself, so waiting costs one table read a second and protects no customer's time.
 * Fails open to the text it was given.
 */
export async function customerTextOnceUnderstood(answered: OwnerAnswered): Promise<string> {
  try {
    const stillOpen = (byMessage: Map<string, MediaView[]>) => [...byMessage.values()].some((items) => items.some((item) => item.status === "pending"));
    const deadline = Date.now() + NET_MEDIA_WAIT_MS;
    let byMessage = await loadMediaByMessage({ messageIds: answered.messageIds });
    while (stillOpen(byMessage) && Date.now() < deadline) {
      await sleep(Math.min(MEDIA_POLL_MS, Math.max(0, deadline - Date.now())));
      byMessage = await loadMediaByMessage({ messageIds: answered.messageIds });
    }
    const rows = await prisma.message.findMany({
      where: { messageId: { in: answered.messageIds } },
      orderBy: [{ createdTime: "asc" }, { messageId: "asc" }],
      select: { messageId: true, senderType: true, messageText: true, createdTime: true },
    });
    if (rows.length === 0) return answered.customerText;
    const text = renderBurst(rows.map((row) => (byMessage.has(row.messageId) ? { ...row, media: byMessage.get(row.messageId) } : row))).commitmentText;
    return text.slice(0, MAX_BURST_CHARS) || answered.customerText;
  } catch (err) {
    warnMediaFailed(err);
    return answered.customerText;
  }
}

/**
 * The bot is staying out of what the owner answered, and the bot's turn is the only thing that books
 * orders (all 16 orders since 24 Oct were recorded by it, none by hand). So the sale safety net
 * still reads what the customer wrote and books it if they committed. Once: the rows written with
 * the outcome are what keep the next call from finding the same messages again. When one of the
 * messages is a voice note still being transcribed, the net waits for its transcript first.
 */
function leaveToOwner(conversationId: string, answered: OwnerAnswered | undefined): void {
  if (!answered) return;
  void (async () => {
    const customerText = answered.awaitingMedia ? await customerTextOnceUnderstood(answered) : answered.customerText;
    await catchSaleLeftToOwner({
      conversationId,
      messageIds: answered.messageIds,
      customerText,
      ownerMessageId: answered.ownerMessageId,
      ownerText: answered.ownerText,
    });
  })().catch((err) => console.error("[sales] safety net after an owner answer failed:", err));
}

/** Acts on a claim outcome: a turn, a timer, or nothing. */
function settle(conversationId: string, outcome: Exclude<ClaimOutcome, { kind: "refresh" }>): void {
  trackMediaWait(conversationId, outcome);
  if (outcome.kind === "none") {
    clearTimer(conversationId);
    leaveToOwner(conversationId, outcome.ownerAnswered);
    return;
  }
  if (outcome.kind === "wait") {
    // Re-arm on the lease path too. Without this a timer that fires mid-turn would return
    // here and disarm itself, and the burst would stall until the next sweep. A wait that carries media
    // work wakes no later than the end of the media hold (mediaWaitWakeMs).
    const wakeAt = outcome.media ? mediaWaitWakeMs(outcome.wakeAt.getTime(), mediaHoldEndsAt(conversationId), Date.now()) : outcome.wakeAt.getTime();
    armTimer(conversationId, wakeAt - Date.now());
    // A wait that is on photos or voice notes also carries out what moves them along: starts the
    // job of a row nobody has started, gives up on a stuck one, looks up what a message stored with
    // no text carried. Detached, like the turn: it may read Graph, and a claim must never wait for
    // that. When a row ends, the handler registered below looks at the conversation again at once.
    if (outcome.media) {
      void advanceMedia(conversationId, outcome.media).catch((err) => console.error("[bot] moving a burst's media along failed:", err));
    }
    leaveToOwner(conversationId, outcome.ownerAnswered);
    return;
  }

  clearTimer(conversationId);
  void runBurstTurn(conversationId, outcome.burst);
}

/**
 * Reads the thread from Meta, then claims. The webhook is not the only way the owner's reply
 * reaches the database, and it is not a reliable one: an echo can be late, or the app not
 * subscribed to them at all, and until this read existed an owner's answer was visible to the bot
 * only after the next sync, a minute or two later — 14 of the 19 bot answers that contradicted the
 * owner (24 Oct–4 Nov) came 0-4 minutes after the owner had written.
 */
async function refreshThenClaim(conversationId: string, opts: ScheduleOptions): Promise<void> {
  refreshing += 1;
  try {
    await refreshThread(conversationId);
  } finally {
    refreshing -= 1;
  }
  // The cap again: turns may have started while this read was out.
  if (activeTurns >= MAX_CONCURRENT_TURNS) {
    armTimer(conversationId, CONCURRENCY_RETRY_MS);
    return;
  }
  // After the read, not before it: the read may have just stored a message with a photo and written
  // its media rows, and a claim made with the media read from before it would not know of them.
  const outcome = await claimReadyBurst(conversationId, { skipGlobalFlag: opts.skipGlobalFlag, media: await loadBurstMedia(conversationId) });
  // Without deferForRefresh the claim never answers `refresh`; this keeps the types honest.
  if (outcome.kind !== "refresh") settle(conversationId, outcome);
}

/**
 * `skipGlobalFlag` is claimReadyBurst's verification seam, passed through: in-process only, never
 * reachable over HTTP, and never set by the webhook, the sync or the sweep. It lets
 * scripts/verify-owner-messages.ts drive this function end to end without writing
 * bot_enabled_global. Timers this call arms fire without it, as every production call does.
 */
export type ScheduleOptions = { skipGlobalFlag?: boolean };

/**
 * The single entry point every trigger calls. Cheap and non-blocking: it decides, and either
 * arms a timer or launches a detached turn (ahead of a turn, a detached read of the thread). A
 * burst whose photos or voice notes are not understood yet is a wait like any other: it re-arms and
 * starts what the media needs, and the turn never waits for it.
 */
export async function scheduleBurstReply(conversationId: string, opts: ScheduleOptions = {}): Promise<void> {
  // Checked before claiming, so an over-cap conversation is retried rather than claimed and
  // then stranded.
  if (activeTurns + refreshing >= MAX_CONCURRENT_TURNS) {
    armTimer(conversationId, CONCURRENCY_RETRY_MS);
    return;
  }

  const outcome = await claimReadyBurst(conversationId, {
    skipGlobalFlag: opts.skipGlobalFlag,
    deferForRefresh: threadRefreshEnabled(),
    media: await loadBurstMedia(conversationId),
  });
  if (outcome.kind === "refresh") {
    clearTimer(conversationId);
    // Detached, like the turn: the sweep and the webhook loop await this function one conversation
    // after another, and a Graph read is half a second or more.
    void refreshThenClaim(conversationId, opts).catch((err) => {
      console.error("[bot] reading the thread before the claim failed:", err);
      // Whatever went wrong, the burst is still unclaimed: try again rather than wait for the sweep.
      armTimer(conversationId, CONCURRENCY_RETRY_MS);
    });
    return;
  }
  settle(conversationId, outcome);
}

// A photo or voice note ending up understood (or given up on) can make a waiting burst ready. Without
// this the burst would sit out its timer, up to a second later, or its quiet window. Registered here
// and not in media.ts, which must not import the queue (the queue imports it).
setMediaSettledHandler((conversationId) => {
  void scheduleBurstReply(conversationId).catch((err) => console.error("[bot] looking at a conversation again after its media settled failed:", err));
});

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Durability sweep: re-arms every conversation with an unanswered customer message.
 *
 * This is what makes the quiet window survive a restart, a deploy or a crash — the in-memory
 * timers die with the process, the message rows do not. Runs at the HEAD of the scheduler
 * tick, because the old post-sync safety net sat behind a conversations walk that takes
 * 40-47 minutes; a customer mid-burst during a deploy cannot wait that long.
 *
 * Never awaits a model turn: scheduleBurstReply returns as soon as it has decided.
 */
export async function sweepPendingReplies(): Promise<number> {
  // First, before the early return below: a deploy or a crash takes the understanding jobs with it
  // and leaves their rows pending, and a photo the owner sent is in no burst, so nothing else would
  // ever look at it. Does nothing with BOT_MEDIA off. It is new code in front of every sweep, so a
  // failure here must not stop the customers' replies below it.
  try {
    await recoverStaleMedia();
  } catch (err) {
    console.error("[bot] recovering stale media failed; the sweep carries on:", err);
  }

  const since = new Date(Date.now() - RECENT_WINDOW_MS);

  const candidates = await prisma.message.findMany({
    where: {
      senderType: "customer",
      createdTime: { gte: since },
      conversation: { platform: { not: "website" } },
    },
    orderBy: { createdTime: "desc" },
    distinct: ["conversationId"],
    select: { conversationId: true, messageId: true },
  });
  if (candidates.length === 0) return 0;

  // One batched lookup instead of a query per conversation. A conversation whose newest
  // customer message is already claimed needs no transaction at all. Note that a blank
  // newest message is never claimed, so those still fall through to claimReadyBurst — which
  // is required: "text, then a photo" must still answer the text.
  const claimed = new Set<string>();
  for (const ids of chunk(candidates.map((c) => c.messageId), 1_000)) {
    const attempts = await prisma.botReplyAttempt.findMany({
      where: { channel: "messenger", replyingToMessageId: { in: ids } },
      select: { replyingToMessageId: true },
    });
    for (const attempt of attempts) claimed.add(attempt.replyingToMessageId);
  }

  let scheduled = 0;
  for (const candidate of candidates) {
    if (claimed.has(candidate.messageId)) continue;
    await scheduleBurstReply(candidate.conversationId).catch((err) =>
      console.error("[bot] sweep failed for conversation:", candidate.conversationId, err),
    );
    scheduled += 1;
  }

  // A turn killed mid-flight (SIGKILL, a deploy, an OOM) leaves its rows 'pending' forever.
  // Give them a terminal status so the bookkeeping stops lying and the row is findable.
  //
  // Deliberately NOT deleted: deleting would un-claim those messages and the next sweep would
  // answer them — but a process can die between sendMessengerMessage() returning and the
  // transaction that records it, so the customer may already have the reply. The Send API is
  // non-idempotent and this codebase sends with maxRetries: 0 precisely to keep a duplicate
  // from reaching a real customer, so an automatic re-send is the wrong trade. The customer's
  // NEXT message is answered normally (the expired lease no longer blocks anything), and this
  // log plus the 'abandoned' rows are what an operator needs to find the gap.
  const abandoned = await prisma.botReplyAttempt.updateMany({
    where: { channel: "messenger", status: "pending", createdAt: { lt: new Date(Date.now() - ABANDON_AFTER_MS) } },
    data: { status: "abandoned", errorMessage: "turn did not finish — process died mid-reply" },
  });
  if (abandoned.count > 0) {
    console.warn(
      `[bot] ${abandoned.count} reply attempt(s) abandoned: a turn was killed mid-flight and those ` +
        `customer messages were never answered`,
    );
  }

  return scheduled;
}
