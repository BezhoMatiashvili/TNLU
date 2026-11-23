import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { describeError, getPageAccessToken, graphRequest } from "@/lib/meta/client";
import {
  AUDIO_MAX_BYTES,
  AUDIO_MAX_SECONDS,
  CAPTURE_MAX_AGE_MS,
  DEFAULT_DAILY_USD,
  IMAGE_MAX_BYTES,
  KICK_AFTER_MS,
  MAX_ATTEMPTS,
  MEDIA_WAIT_MS,
  THREAD_MEDIA_FIELDS,
  attachmentsFromGraph,
  attachmentsFromWebhook,
  isAllowedMediaUrl,
  isAttachmentPlaceholder,
  mp4DurationSeconds,
  planCapture,
  settleImage,
  settleVoice,
  sniffMedia,
  type FoundAttachment,
  type GraphThreadMessage,
  type MediaReason,
  type MediaView,
  type PlannedRow,
  type SniffedType,
  type WebhookMediaEvent,
} from "@/lib/bot/mediaCore";
import { MediaModelError, MediaPrepError, describeImage, prepareImage, transcribeVoice } from "@/lib/bot/mediaModels";
import { readSwitch } from "@/lib/bot/switches";

/**
 * The IO half of photo and voice understanding: one `message_media` row per attachment, written
 * when the message is first seen (webhook or a Graph thread read), and one detached job per
 * message that downloads the file, asks a model, and settles the row. The bytes are never stored.
 *
 * Three rules everything here follows:
 *
 *  1. The reply path never waits on a job. It reads rows (loadMediaByMessage), asks the pure gate
 *     (mediaCore.mediaGate) whether a burst may be answered, and is called back when a job
 *     settles (setMediaSettledHandler). A wait inside a turn would outlive the reply lease.
 *  2. Every status write is a compare-and-set on (id, pending, attempts, startedAt). Both of the
 *     Page's apps deliver every webhook event, so two captures and two kicks for one message are
 *     normal: one insert wins, one job claims, and a late writer changes nothing.
 *  3. Nothing here may cost a customer their reply. Every exported function swallows its own
 *     failure (a missing table included) and leaves the bot behaving as it did before.
 *
 * Only this module writes the table. The text is not kept in message.messageText or rawJson
 * because the conversations sync and duplicate webhook deliveries overwrite both.
 */

const LOG = "[bot-media]";
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

// One attempt must end inside the deadline the gate waits for, or the gate would kick a second
// job under a live one. Each step's own limit shrinks with BOT_MEDIA_WAIT_MS for the same reason:
// at the default 30 s these are 8 s to download and 18 s for the model.
const ATTEMPT_BUDGET_MS = MEDIA_WAIT_MS - Math.min(2_000, Math.round(MEDIA_WAIT_MS / 10));
const DOWNLOAD_TIMEOUT_MS = Math.min(8_000, Math.round((MEDIA_WAIT_MS * 4) / 15));
const MODEL_TIMEOUT_MS = Math.min(18_000, Math.round(MEDIA_WAIT_MS * 0.6));
/** A thread read is 0.5–0.9 s when Graph is well; discovery holds a burst back, so it gives up early. */
const GRAPH_TIMEOUT_MS = Math.min(6_000, Math.round(MEDIA_WAIT_MS / 5));
/**
 * How long a Page-side photo waits before it is looked at. The bot's own product photo is echoed
 * back by Meta, and the echo can arrive before the row that marks it as the bot's is written
 * (the row is written after the send returns): described at once, it would be paid for and then
 * shown to the bot as something the owner sent.
 */
const PAGE_SIDE_DELAY_MS = Math.min(3_000, Math.round(MEDIA_WAIT_MS / 10));
/** One vCPU and 2 GB on the server: a 40-megapixel decode is ~160 MB while it runs. */
const MAX_CONCURRENT = 2;
/** The newest messages of a thread: enough to find a message that is minutes old. */
const THREAD_READ_LIMIT = 25;
/**
 * Where a discovery's marker row sits ("Graph showed no attachment", "Graph could not be read").
 * Not an attachment position: a marker written while a late webhook delivery of the same message
 * is being captured would otherwise take position 0 and that capture would lose its first photo.
 */
const MARKER_POSITION = -1;
const LOAD_LIMIT = 1_000;
const RECOVER_LIMIT = 200;

type SettledHandler = (conversationId: string) => void | Promise<void>;

type MediaState = {
  /** messageId → its queued or running job. */
  jobs: Map<string, Promise<void>>;
  slots: { active: number; waiters: (() => void)[] };
  settled: SettledHandler | null;
  /** conversationId → the Graph discovery in flight for it. */
  discovering: Map<string, Promise<void>>;
  /** MessageMedia id → when this process gave a never-started row its one extra kick. */
  rescued: Map<string, number>;
  /** Final states that could not be written to the table, by row id. See rememberUnwritten. */
  unwritten: Map<string, { at: number; conversationId: string; row: MediaView }>;
  logged: Set<string>;
  /** In-process verification seam: see skipGlobalFlagForMedia. Unset (or false) in the app. */
  skipGlobalFlag?: boolean;
};

// On globalThis, not module scope: Next bundles instrumentation (the sweep) apart from the route
// handlers (the webhook), and the two must share one job table or each would run its own job for
// the same message. Same reason as the reply timers in replyQueue.ts.
const globalForMedia = globalThis as unknown as { __tnluBotMedia?: MediaState };
const state: MediaState = (globalForMedia.__tnluBotMedia ??= {
  jobs: new Map(),
  slots: { active: 0, waiters: [] },
  settled: null,
  discovering: new Map(),
  rescued: new Map(),
  unwritten: new Map(),
  logged: new Set(),
});

function flag(name: string, fallback: boolean): boolean {
  // The same spellings as every other switch of the bot (lib/bot/switches.ts).
  return readSwitch(name, fallback);
}

/**
 * The switches, all off until somebody sets them. BOT_MEDIA off is the behaviour from before this
 * feature: no rows are written and none are read, and every text the bot is shown is the stored one.
 * The code ships dark on purpose — a release must not start sending customers' photos to a model
 * the moment it is deployed — so the rollout is explicit: BOT_MEDIA=1 and BOT_MEDIA_IMAGES=1 switch
 * photos on after the deploy has been checked. Voice needs BOT_MEDIA_VOICE=1 on top of those, and
 * only once the audio shape the transcription endpoint accepts has been checked live
 * (scripts/probe-voice-format.ts). With BOT_MEDIA=1 and a kind's own switch off, that kind's
 * attachments are recorded as skipped, so the bot reads them as it did before.
 */
export function mediaEnabled(kind?: "image" | "audio"): boolean {
  if (!flag("BOT_MEDIA", false)) return false;
  if (kind === "image") return flag("BOT_MEDIA_IMAGES", false);
  if (kind === "audio") return flag("BOT_MEDIA_VOICE", false);
  return true;
}

/**
 * Verification seam, in the style of claimReadyBurst's skipGlobalFlag: in-process only, never reachable
 * over HTTP or from the environment. scripts/verify-bot-media.ts sets it, because it must never write
 * bot_enabled_global (and refuses to run when it is on), which leaves the global switch reading "off" in
 * its database. (verify-owner-messages.ts runs with BOT_MEDIA off, where nothing here is reached.)
 */
export function skipGlobalFlagForMedia(on = true): void {
  state.skipGlobalFlag = on;
}

/**
 * Is the bot switched on for this chat? The global switch and the chat's own, read the way the claim
 * reads them (replyQueue.claimReadyBurst). While it is off nothing is downloaded, sent to a model, billed
 * or written for the chat's photos and voice notes: an owner who switches the bot off — for everyone, or
 * because he is handling this chat himself — expects no model to be reading it. Before this the switches
 * stopped replies only: a photo sent to a bot-off chat was still described and paid for, and a flood of
 * them could spend the whole day's budget that the chats where the bot is ON need.
 *
 * Nothing is recorded for what arrives while it is off, so nothing is lost for good: no terminal row
 * hides it from the discovery that looks at a blank message later, and a pending row that is already
 * there is left untouched. The global switch missing is "off", as in the claim; a chat the database has
 * never seen is not a chat somebody switched off. Fails open: if the switches cannot be read the media is
 * looked at, as it was before this check existed.
 */
export async function botIsOnFor(conversationId: string): Promise<boolean> {
  try {
    if (!state.skipGlobalFlag) {
      const global = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
      if (global?.value !== true) return false;
    }
    const conversation = await prisma.conversation.findUnique({ where: { conversationId }, select: { botEnabled: true } });
    return conversation?.botEnabled !== false;
  } catch (err) {
    logOnce("reading the bot switches", err);
    return true;
  }
}

function dailyBudgetUsd(): number {
  const value = Number(process.env.BOT_MEDIA_DAILY_USD);
  return process.env.BOT_MEDIA_DAILY_USD?.trim() && Number.isFinite(value) && value >= 0 ? value : DEFAULT_DAILY_USD;
}

/** An error as one short line with no address in it: a signed media URL is a bearer link to the customer's file. */
function safeError(err: unknown): string {
  return describeError(err).replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300);
}

/** The first failure of a kind is worth a line; the thousandth (a table that is not there yet) is noise. */
function logOnce(key: string, err: unknown): void {
  if (state.logged.has(key)) return;
  state.logged.add(key);
  console.error(`${LOG} ${key} failed, the bot carries on without it (further failures of this kind are not logged):`, safeError(err));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not finish in ${ms} ms`)), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Called when rows of a conversation reached a final state, so a burst waiting on them is looked at again. */
export function setMediaSettledHandler(fn: (conversationId: string) => void): void {
  state.settled = fn;
}

function notifySettled(conversationId: string): void {
  const handler = state.settled;
  if (!handler) return;
  try {
    void Promise.resolve(handler(conversationId)).catch((err) => console.error(`${LOG} the settled handler failed:`, safeError(err)));
  } catch (err) {
    console.error(`${LOG} the settled handler failed:`, safeError(err));
  }
}

const UNWRITTEN_TTL_MS = HOUR_MS;

/**
 * Keeps a final state in memory when the table would not take it (not migrated yet, or the
 * database refusing writes). The claim only ever learns about media from loadMediaByMessage; a
 * give-up or a discovery marker that exists nowhere would be asked for again on every look, and
 * the burst — its plain text messages too — would never be answered. So the reader below adds
 * these back, for an hour, and the bot goes on as it did before this feature.
 */
function rememberUnwritten(
  conversationId: string,
  row: Pick<MediaView, "id" | "messageId" | "position" | "kind" | "senderType" | "attempts">,
  reason: MediaReason,
): void {
  const now = Date.now();
  for (const [id, entry] of state.unwritten) if (now - entry.at > UNWRITTEN_TTL_MS) state.unwritten.delete(id);
  if (state.unwritten.size >= 500) state.unwritten.delete(state.unwritten.keys().next().value as string);
  state.unwritten.set(row.id, {
    at: now,
    conversationId,
    row: {
      id: row.id,
      messageId: row.messageId,
      position: row.position,
      kind: row.kind,
      senderType: row.senderType,
      attempts: row.attempts,
      status: "failed",
      reason,
      text: null,
      details: null,
      startedAt: null,
      createdAt: new Date(now),
    },
  });
}

/** A discovery marker that could not be written, for a message with no row at all. */
function rememberUndiscovered(conversationId: string, messageId: string): void {
  rememberUnwritten(conversationId, { id: `unwritten:${messageId}`, messageId, position: MARKER_POSITION, kind: "other", senderType: "customer", attempts: 0 }, "discovery_failed");
}

// ─── Reading ─────────────────────────────────────────────────────────────────────────────

const VIEW_SELECT = {
  id: true,
  messageId: true,
  position: true,
  kind: true,
  senderType: true,
  status: true,
  reason: true,
  text: true,
  details: true,
  attempts: true,
  startedAt: true,
  createdAt: true,
} as const;

/**
 * The media rows of a conversation (optionally only those captured since a moment) or of given
 * messages, by messageId, each list in attachment order. Never throws: on any error, a missing
 * table included, it holds no row from the table, and with no rows every reader behaves as
 * before this feature.
 */
export async function loadMediaByMessage(
  q: { conversationId: string; since?: Date } | { messageIds: string[] },
): Promise<Map<string, MediaView[]>> {
  const byMessage = new Map<string, MediaView[]>();
  if (!mediaEnabled()) return byMessage;
  if ("messageIds" in q && q.messageIds.length === 0) return byMessage;
  try {
    const rows = await prisma.messageMedia.findMany({
      where:
        "messageIds" in q
          ? { messageId: { in: q.messageIds } }
          : { conversationId: q.conversationId, ...(q.since ? { createdAt: { gte: q.since } } : {}) },
      // Newest first under the cap, so a very long thread loses its oldest media, not its latest.
      orderBy: { createdAt: "desc" },
      take: LOAD_LIMIT,
      select: VIEW_SELECT,
    });
    for (const row of rows) {
      const list = byMessage.get(row.messageId);
      if (list) list.push(row);
      else byMessage.set(row.messageId, [row]);
    }
    for (const list of byMessage.values()) list.sort((a, b) => a.position - b.position);
  } catch (err) {
    logOnce("reading message_media", err);
    byMessage.clear();
  }
  // What could not be written (rememberUnwritten) stands in for a row that is missing or still
  // pending. A row the table shows as final is the truth and is left alone.
  const wanted = "messageIds" in q ? new Set(q.messageIds) : null;
  const conversationId = "messageIds" in q ? null : q.conversationId;
  for (const entry of state.unwritten.values()) {
    if (Date.now() - entry.at > UNWRITTEN_TTL_MS) continue;
    if (wanted ? !wanted.has(entry.row.messageId) : entry.conversationId !== conversationId) continue;
    const list = byMessage.get(entry.row.messageId);
    if (!list) {
      byMessage.set(entry.row.messageId, [entry.row]);
      continue;
    }
    const at = list.findIndex((row) => row.id === entry.row.id);
    if (at >= 0 && list[at]!.status === "pending") list[at] = entry.row;
  }
  return byMessage;
}

/**
 * What the phone gate needs: the customer's voice transcripts since `since`, and everything that
 * was typed in the chat in that time (by the customer or the Page, the bot's own read-backs
 * included). A number that is in a transcript but not in `writtenText` came only by voice.
 * `writtenText` is read only when there is a transcript; with none there is nothing to gate.
 * Never throws: on an error both are empty, which is "no voice in play".
 */
export async function loadVoiceContext(conversationId: string, since: Date): Promise<{ voiceTexts: string[]; writtenText: string }> {
  if (!mediaEnabled()) return { voiceTexts: [], writtenText: "" };
  try {
    const voice = await prisma.messageMedia.findMany({
      where: { conversationId, kind: "audio", senderType: "customer", status: "done", createdAt: { gte: since } },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { text: true },
    });
    const voiceTexts = voice.map((row) => (row.text ?? "").trim()).filter(Boolean);
    if (voiceTexts.length === 0) return { voiceTexts: [], writtenText: "" };
    const messages = await prisma.message.findMany({
      where: { conversationId, createdTime: { gte: since } },
      orderBy: { createdTime: "desc" },
      take: 400,
      select: { messageText: true },
    });
    const writtenText = messages
      .map((row) => (row.messageText ?? "").trim())
      .filter((text) => text && !isAttachmentPlaceholder(text))
      .join("\n");
    return { voiceTexts, writtenText };
  } catch (err) {
    logOnce("reading the voice context", err);
    return { voiceTexts: [], writtenText: "" };
  }
}

// ─── Capture ─────────────────────────────────────────────────────────────────────────────

async function spentLastDay(now: Date): Promise<number> {
  const sum = await prisma.messageMedia.aggregate({ _sum: { costUsd: true }, where: { createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
  return Number(sum._sum.costUsd ?? 0);
}

async function usageSoFar(conversationId: string, now: Date): Promise<{ lastHour: number; spentTodayUsd: number }> {
  const [lastHour, spentTodayUsd] = await Promise.all([
    prisma.messageMedia.count({
      where: { conversationId, kind: { in: ["image", "audio"] }, status: { not: "skipped" }, createdAt: { gte: new Date(now.getTime() - HOUR_MS) } },
    }),
    spentLastDay(now),
  ]);
  return { lastHour, spentTodayUsd };
}

/** Which of these messages the bot itself sent: its row, its marker in rawJson, or its reply log. */
async function ownSends(messageIds: string[]): Promise<Set<string>> {
  const own = new Set<string>();
  if (messageIds.length === 0) return own;
  const [rows, attempts] = await Promise.all([
    prisma.message.findMany({ where: { messageId: { in: messageIds } }, select: { messageId: true, senderType: true, rawJson: true } }),
    prisma.botReplyAttempt.findMany({ where: { sentMessageId: { in: messageIds } }, select: { sentMessageId: true } }),
  ]);
  for (const row of rows) {
    const raw = row.rawJson;
    const marked = typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw as { sentByBot?: unknown }).sentByBot === true;
    if (row.senderType === "page_bot" || marked) own.add(row.messageId);
  }
  for (const attempt of attempts) if (attempt.sentMessageId) own.add(attempt.sentMessageId);
  return own;
}

/**
 * Which of these messages have no media row yet. Any row means "already looked at".
 *
 * @param withAttachments a capture passes true: it holds the message's attachments in hand, so a
 *   message that has only a discovery's marker counts as new and the marker is taken away.
 *   Discovery itself passes false, or it would re-read Graph for the same message forever.
 */
async function undiscovered(messageIds: string[], withAttachments: boolean): Promise<Set<string>> {
  const fresh = new Set(messageIds);
  if (messageIds.length === 0) return fresh;
  const existing = await prisma.messageMedia.findMany({
    where: { messageId: { in: messageIds } },
    select: { id: true, messageId: true, position: true },
  });
  const markers: string[] = [];
  for (const row of existing) {
    if (withAttachments && row.position === MARKER_POSITION) markers.push(row.id);
    else fresh.delete(row.messageId);
  }
  if (markers.length > 0) await prisma.messageMedia.deleteMany({ where: { id: { in: markers }, position: MARKER_POSITION } });
  return fresh;
}

type Sender = "customer" | "page_human";

/**
 * Writes one message's rows; the count says whether THIS call created them. Rows go in attachment
 * order in a single statement, so of two concurrent captures of one message exactly one wins all
 * of them (the other blocks on the first key and then skips every row), and two captures never
 * wait on each other in a circle.
 */
async function insertRows(a: { conversationId: string; messageId: string; senderType: Sender; source: "webhook" | "graph"; rows: PlannedRow[] }): Promise<number> {
  if (a.rows.length === 0) return 0;
  const { count } = await prisma.messageMedia.createMany({
    data: [...a.rows]
      .sort((x, y) => x.position - y.position)
      .map((row) => ({
        messageId: a.messageId,
        conversationId: a.conversationId,
        position: row.position,
        kind: row.kind,
        senderType: a.senderType,
        mimeType: row.mimeType,
        status: row.status,
        reason: row.reason,
        sourceUrl: row.sourceUrl,
        source: a.source,
      })),
    skipDuplicates: true,
  });
  return count;
}

function plan(found: FoundAttachment[], a: { messageAt: number | null; now: Date; lastHour: number; spentTodayUsd: number; own: boolean }): PlannedRow[] {
  const rows = planCapture(found, {
    messageAgeMs: a.messageAt === null ? 0 : a.now.getTime() - a.messageAt,
    conversationLastHour: a.lastHour,
    spentTodayUsd: a.spentTodayUsd,
    dailyBudgetUsd: dailyBudgetUsd(),
    enabled: { image: mediaEnabled("image"), audio: mediaEnabled("audio") },
  });
  // The bot's own photo is never described, whatever the limits would have allowed.
  return a.own ? rows.map((row): PlannedRow => (row.status === "pending" ? { ...row, status: "skipped", reason: "own_send", sourceUrl: null } : row)) : rows;
}

/**
 * Records the attachments of one webhook event and starts understanding them. Call it BEFORE the
 * message row is written, so a claim that sees the message also sees its media. A sticker-only
 * event gets its marker row here too: the sync later stores that message with no text, and
 * without the marker each thumbs-up would cost a Graph read to find out it was a thumbs-up.
 *
 * `created` is how many rows this call wrote: 0 for the second of the two deliveries every event
 * gets. The job is started here; calling kickUnderstanding again is harmless.
 */
export async function captureFromWebhook(a: { event: WebhookMediaEvent; conversationId: string; senderType: Sender }): Promise<{ created: number }> {
  if (!mediaEnabled()) return { created: 0 };
  try {
    const messageId = a.event.message?.mid;
    if (!messageId) return { created: 0 };
    const found = attachmentsFromWebhook(a.event);
    if (found.length === 0) return { created: 0 };
    if (!(await botIsOnFor(a.conversationId))) return { created: 0 };
    if (!(await undiscovered([messageId], true)).has(messageId)) return { created: 0 };

    const now = new Date();
    const [usage, own] = await Promise.all([usageSoFar(a.conversationId, now), a.senderType === "page_human" ? ownSends([messageId]) : new Set<string>()]);
    const messageAt = typeof a.event.timestamp === "number" && Number.isFinite(a.event.timestamp) ? a.event.timestamp : null;
    const rows = plan(found, { messageAt, now, ...usage, own: own.has(messageId) });
    const created = await insertRows({ conversationId: a.conversationId, messageId, senderType: a.senderType, source: "webhook", rows });
    if (created > 0 && rows.some((row) => row.status === "pending")) kickUnderstanding(messageId);
    return { created };
  } catch (err) {
    logOnce("capturing a webhook attachment", err);
    return { created: 0 };
  }
}

/** @param markEmpty also mark a message Graph shows without attachments. Only for a read known to have asked for them. */
async function captureGraphMessages(conversationId: string, pageId: string, messages: GraphThreadMessage[], markEmpty: boolean): Promise<number> {
  const seen = messages
    .filter((message) => message && typeof message.id === "string" && message.id.length > 0)
    .map((message) => ({ message, found: attachmentsFromGraph(message) }))
    .filter((entry) => entry.found.length > 0 || markEmpty);
  if (seen.length === 0) return 0;
  if (!(await botIsOnFor(conversationId))) return 0;
  const ids = (withAttachments: boolean) => seen.filter((entry) => entry.found.length > 0 === withAttachments).map((entry) => entry.message.id);
  const fresh = new Set([...(await undiscovered(ids(true), true)), ...(await undiscovered(ids(false), false))]);
  const todo = seen.filter((entry) => fresh.has(entry.message.id));
  if (todo.length === 0) return 0;

  const now = new Date();
  const fromPage = (message: GraphThreadMessage) => message.from?.id === pageId;
  const [usage, own] = await Promise.all([usageSoFar(conversationId, now), ownSends(todo.filter((entry) => fromPage(entry.message)).map((entry) => entry.message.id))]);

  let created = 0;
  let planned = 0;
  // In the order given, which is newest first for a thread read: the hourly allowance goes to the
  // attachments the customer is waiting on, not to the oldest ones of a first read.
  for (const { message, found } of todo) {
    const messageAt = Date.parse(message.created_time ?? "");
    const rows: PlannedRow[] =
      found.length === 0
        ? [{ position: MARKER_POSITION, kind: "other", mimeType: null, status: "skipped", reason: "no_attachment", sourceUrl: null }]
        : plan(found, {
            messageAt: Number.isFinite(messageAt) ? messageAt : null,
            now,
            lastHour: usage.lastHour + planned,
            spentTodayUsd: usage.spentTodayUsd,
            own: own.has(message.id),
          });
    const count = await insertRows({ conversationId, messageId: message.id, senderType: fromPage(message) ? "page_human" : "customer", source: "graph", rows });
    created += count;
    const pending = rows.filter((row) => row.status === "pending").length;
    if (count > 0 && pending > 0) {
      planned += pending;
      kickUnderstanding(message.id);
    }
  }
  return created;
}

/**
 * Records the attachments of messages read from Graph with THREAD_MEDIA_FIELDS, and starts
 * understanding them. A message with no attachment gets no row: this function cannot know that
 * the caller asked Graph for attachments, and a marker written on a read that did not would hide
 * a real photo for good. Call it before the message rows are written.
 */
export async function captureFromGraph(a: { conversationId: string; pageId: string; messages: GraphThreadMessage[] }): Promise<{ created: number }> {
  if (!mediaEnabled()) return { created: 0 };
  try {
    return { created: await captureGraphMessages(a.conversationId, a.pageId, a.messages, false) };
  } catch (err) {
    logOnce("capturing attachments from Graph", err);
    return { created: 0 };
  }
}

// ─── Discovery ───────────────────────────────────────────────────────────────────────────

async function readThread(conversationId: string, pageId: string): Promise<GraphThreadMessage[]> {
  return withDeadline(
    (async () => {
      const accessToken = await getPageAccessToken(pageId);
      // One attempt: this read holds a waiting burst back, and the retry policy's backoff alone is seconds.
      const page = await graphRequest<{ data?: GraphThreadMessage[] }>(`${conversationId}/messages`, {
        accessToken,
        params: { fields: THREAD_MEDIA_FIELDS, limit: THREAD_READ_LIMIT },
        maxRetries: 0,
        timeoutMs: GRAPH_TIMEOUT_MS,
      });
      return Array.isArray(page.data) ? page.data.filter((message) => message && typeof message.id === "string") : [];
    })(),
    GRAPH_TIMEOUT_MS,
    "the Graph thread read",
  );
}

async function discover(conversationId: string, asked: string[]): Promise<void> {
  let unknown = asked;
  let wrote = 0;
  try {
    unknown = [...(await undiscovered(asked, false))];
    if (unknown.length === 0) return;
    try {
      const conversation = await prisma.conversation.findUnique({ where: { conversationId }, select: { pageId: true } });
      if (!conversation) throw new Error("the conversation is not stored");
      const wanted = new Set(unknown);
      const thread = await readThread(conversationId, conversation.pageId);
      wrote += await captureGraphMessages(conversationId, conversation.pageId, thread.filter((message) => wanted.has(message.id)), true);
    } catch (err) {
      console.warn(`${LOG} could not read the attachments of ${unknown.length} message(s) from Graph:`, safeError(err));
    }
    // Whatever still has no row gets a marker. This is what bounds the wait: the burst that asked
    // for the discovery is held back only until every message it asked about has a row.
    const missing = [...(await undiscovered(unknown, false))];
    if (missing.length > 0) {
      const { count } = await prisma.messageMedia.createMany({
        data: missing.map((messageId) => ({
          messageId,
          conversationId,
          position: MARKER_POSITION,
          kind: "other",
          senderType: "customer",
          status: "failed",
          reason: "discovery_failed",
          source: "graph",
          errorMessage: "Graph did not show this message's attachments",
        })),
        skipDuplicates: true,
      });
      wrote += count;
    }
  } catch (err) {
    // The table itself cannot be read or written, so no marker can be left in it.
    logOnce("recording a media discovery", err);
    for (const messageId of unknown) rememberUndiscovered(conversationId, messageId);
    wrote += unknown.length;
  }
  if (wrote > 0) notifySettled(conversationId);
}

/**
 * Finds out what messages stored with no text carried. The conversations sync asks Graph for
 * text only, so a photo or voice note it sees before the webhook is a blank row with no media
 * row, and nothing else would ever look. Reads the thread once and leaves at least one row per
 * asked message — a marker when Graph shows nothing or cannot be reached — so it is asked once.
 * One read per chat at a time: a call that arrives while one is running waits for that one, and
 * anything it asked for beyond it is asked again the next time the burst is looked at.
 */
export async function discoverMedia(conversationId: string, messageIds: string[]): Promise<void> {
  if (!mediaEnabled() || messageIds.length === 0) return;
  const running = state.discovering.get(conversationId);
  if (running) return running;
  // Not even a marker row while the bot is off: nothing may be written for a chat nobody wants read.
  if (!(await botIsOnFor(conversationId))) return;
  const run = discover(conversationId, [...new Set(messageIds)])
    .catch((err) => logOnce("media discovery", err))
    .finally(() => state.discovering.delete(conversationId));
  state.discovering.set(conversationId, run);
  return run;
}

// ─── The job ─────────────────────────────────────────────────────────────────────────────

type JobRow = {
  id: string;
  messageId: string;
  conversationId: string;
  position: number;
  kind: string;
  senderType: string;
  sourceUrl: string | null;
  attempts: number;
};

/** What this job holds of a row: the attempt number and start time its writes are conditional on. */
type Claim = { attempts: number; startedAt: Date };

type Final = {
  status: "done" | "failed" | "skipped";
  reason?: MediaReason;
  text?: string;
  details?: object;
  model?: string;
  errorMessage?: string;
};

type Outcome = { kind: "final"; final: Final; costUsd: number } | { kind: "retry"; reason: MediaReason; note: string; costUsd: number };

const final = (value: Final, costUsd = 0): Outcome => ({ kind: "final", final: value, costUsd });
const retry = (reason: MediaReason, note: string, costUsd = 0): Outcome => ({ kind: "retry", reason, note, costUsd });

/** What one job learns once and reuses for every row of its message. */
type JobContext = {
  messageId: string;
  conversationId: string;
  thread?: Promise<GraphThreadMessage[]>;
  siblings?: Promise<{ id: string; kind: string }[]>;
};

/** What survives between the attempts of one row, so a retry of the model does not download again. */
type Kept = { url: string | null; reread: boolean; why: string | null; bytes: Buffer | null; sniffed: SniffedType | null; jpeg: Buffer | null };

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (state.slots.active >= MAX_CONCURRENT) await new Promise<void>((resolve) => state.slots.waiters.push(resolve));
  else state.slots.active += 1;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    // Handed straight to the next in line, so the count never dips and nobody jumps the queue.
    const next = state.slots.waiters.shift();
    if (next) next();
    else state.slots.active -= 1;
  };
  // A row's work ends within its attempts' budgets. One that does not is stuck on something no
  // abort signal reaches (a dead database connection); with two slots, two of those would stop
  // all understanding until the next restart, so the slot is taken back.
  const watchdog = setTimeout(release, MAX_ATTEMPTS * MEDIA_WAIT_MS + 5_000);
  try {
    return await work();
  } finally {
    clearTimeout(watchdog);
    release();
  }
}

/**
 * Takes a row for one attempt. Only a row nobody is working on: never started, or started longer
 * ago than an attempt can last (its job died with its process).
 */
async function claimRow(id: string, attempts: number): Promise<Claim | null> {
  const startedAt = new Date();
  const { count } = await prisma.messageMedia.updateMany({
    where: {
      id,
      status: "pending",
      attempts,
      OR: [{ startedAt: null }, { startedAt: { lt: new Date(startedAt.getTime() - MEDIA_WAIT_MS) } }],
    },
    data: { attempts: { increment: 1 }, startedAt },
  });
  return count === 1 ? { attempts: attempts + 1, startedAt } : null;
}

/** The same job taking its own row again for the next attempt. */
async function reclaimRow(id: string, claim: Claim): Promise<Claim | null> {
  const startedAt = new Date();
  const { count } = await prisma.messageMedia.updateMany({
    where: { id, status: "pending", attempts: claim.attempts, startedAt: claim.startedAt },
    data: { attempts: { increment: 1 }, startedAt },
  });
  return count === 1 ? { attempts: claim.attempts + 1, startedAt } : null;
}

async function settleRow(row: JobRow, claim: Claim, result: Final, spentUsd: number): Promise<void> {
  const { count } = await prisma.messageMedia.updateMany({
    where: { id: row.id, status: "pending", attempts: claim.attempts, startedAt: claim.startedAt },
    data: {
      status: result.status,
      reason: result.reason ?? null,
      text: result.text ?? null,
      ...(result.details ? { details: result.details as Prisma.InputJsonObject } : {}),
      model: result.model ?? null,
      costUsd: spentUsd > 0 ? Math.round(spentUsd * 1e6) / 1e6 : null,
      errorMessage: result.errorMessage ? result.errorMessage.slice(0, 500) : null,
      // Nothing needs the file again, and the URL is a bearer link to it.
      sourceUrl: null,
    },
  });
  const took = Date.now() - claim.startedAt.getTime();
  if (count === 0) {
    console.warn(`${LOG} ${row.kind} result dropped: the row was settled or taken over while this job ran (${took} ms)`);
    return;
  }
  // Never the text: a transcript is the customer's words, and this is a server log.
  console.log(`${LOG} ${row.kind} ${result.status}${result.reason ? `/${result.reason}` : ""} attempt ${claim.attempts} ${took} ms${result.errorMessage ? ` (${result.errorMessage.slice(0, 160)})` : ""}`);
}

type Download = { ok: true; bytes: Buffer } | { ok: false; why: "expired" | "too_large" | "unreachable" | "refused"; detail: string };

/**
 * Downloads one file with a hard size limit. The limit is enforced on the bytes as they arrive,
 * not on Content-Length alone: the header is the sender's claim. A redirect is an error, so an
 * allowed host cannot hand the request on to another one.
 */
async function download(url: string, capBytes: number, signal: AbortSignal): Promise<Download> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "error", signal });
  } catch (err) {
    return { ok: false, why: "unreachable", detail: `the download did not start: ${safeError(err)}` };
  }
  try {
    // What an expired signed URL answers with.
    if (response.status === 403 || response.status === 404 || response.status === 410) {
      return { ok: false, why: "expired", detail: `the CDN answered HTTP ${response.status}` };
    }
    if (!response.ok) {
      const transient = response.status >= 500 || response.status === 429;
      return { ok: false, why: transient ? "unreachable" : "refused", detail: `the CDN answered HTTP ${response.status}` };
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > capBytes) {
      return { ok: false, why: "too_large", detail: `${declared} bytes, over the ${capBytes} byte limit` };
    }
    const reader = response.body?.getReader();
    if (!reader) return { ok: false, why: "unreachable", detail: "the CDN sent no body" };
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > capBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, why: "too_large", detail: `more than the ${capBytes} byte limit was sent` };
      }
      chunks.push(value);
    }
    if (total === 0) return { ok: false, why: "unreachable", detail: "the CDN sent an empty file" };
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch (err) {
    return { ok: false, why: "unreachable", detail: `the download broke off: ${safeError(err)}` };
  } finally {
    // An early return leaves the body unread; cancelling frees the connection. A locked or finished body rejects, harmlessly.
    void response.body?.cancel().catch(() => {});
  }
}

/** A fresh URL for a row whose stored one stopped working, from one thread read per job. */
async function rereadUrl(row: JobRow, ctx: JobContext): Promise<string | null> {
  try {
    ctx.thread ??= (async () => {
      const conversation = await prisma.conversation.findUnique({ where: { conversationId: ctx.conversationId }, select: { pageId: true } });
      if (!conversation) throw new Error("the conversation is not stored");
      return readThread(ctx.conversationId, conversation.pageId);
    })();
    const message = (await ctx.thread).find((candidate) => candidate.id === row.messageId);
    if (!message) return null;
    ctx.siblings ??= (async () => prisma.messageMedia.findMany({ where: { messageId: row.messageId }, orderBy: { position: "asc" }, select: { id: true, kind: true } }))();
    // The webhook and Graph need not list attachments in one order, so a row is matched to the
    // attachment with the same rank among those of its kind: every photo row gets a different photo.
    const rank = (await ctx.siblings).filter((sibling) => sibling.kind === row.kind).findIndex((sibling) => sibling.id === row.id);
    return attachmentsFromGraph(message).filter((found) => found.kind === row.kind)[Math.max(0, rank)]?.url ?? null;
  } catch (err) {
    console.warn(`${LOG} could not re-read a ${row.kind} from Graph:`, safeError(err));
    return null;
  }
}

/** Puts the file's bytes in `kept`, or says why the row ends here. One Graph re-read per row, for a URL that expired. */
async function fetchMedia(row: JobRow, ctx: JobContext, kept: Kept, capBytes: number, deadline: AbortSignal): Promise<Outcome | null> {
  for (;;) {
    if (!kept.url) {
      if (kept.reread) return final({ status: "failed", reason: "expired_url", errorMessage: kept.why ?? "the file's URL no longer works" });
      kept.reread = true;
      kept.url = await rereadUrl(row, ctx);
      if (!kept.url) return final({ status: "failed", reason: "expired_url", errorMessage: `${kept.why ?? "no URL was stored"}, and Graph gave no new one` });
      // Kept on the row too, so an attempt after a restart starts from the URL that works.
      await prisma.messageMedia.updateMany({ where: { id: row.id, status: "pending" }, data: { sourceUrl: kept.url } });
    }
    if (!isAllowedMediaUrl(kept.url)) {
      return final({ status: "failed", reason: "download_failed", errorMessage: "the file's address is not an https Meta CDN URL" });
    }
    const got = await download(kept.url, capBytes, AbortSignal.any([deadline, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]));
    if (got.ok) {
      const sniffed = sniffMedia(got.bytes);
      if (sniffed !== "html") {
        kept.bytes = got.bytes;
        kept.sniffed = sniffed;
        return null;
      }
      // An expired link can also answer 200 with a login or error page.
      kept.why = "the CDN answered with a page instead of the file";
      kept.url = null;
      continue;
    }
    if (got.why === "expired") {
      kept.why = got.detail;
      kept.url = null;
      continue;
    }
    if (got.why === "too_large") return final({ status: "failed", reason: "too_large", errorMessage: got.detail });
    if (got.why === "unreachable") return retry("download_failed", got.detail);
    return final({ status: "failed", reason: "download_failed", errorMessage: got.detail });
  }
}

function modelFailure(err: unknown): Outcome {
  if (err instanceof MediaModelError) {
    if (err.reason === "refused") return final({ status: "failed", reason: "refused", errorMessage: err.message }, err.costUsd);
    return err.retryable ? retry("model_failed", err.message, err.costUsd) : final({ status: "failed", reason: "model_failed", errorMessage: err.message }, err.costUsd);
  }
  return retry("model_failed", safeError(err));
}

const RASTER: readonly SniffedType[] = ["jpeg", "png", "gif", "webp"];
const AUDIO: readonly SniffedType[] = ["mp4", "mp3", "ogg", "wav", "aac"];

async function understandImage(row: JobRow, kept: Kept, deadline: AbortSignal): Promise<Outcome> {
  // Only formats recognised from their bytes reach the decoder: it also reads SVG and PDF, which
  // can point at other files.
  if (!kept.bytes || !kept.sniffed || !RASTER.includes(kept.sniffed)) {
    return final({ status: "failed", reason: "download_failed", errorMessage: `the file is not a photo (${kept.sniffed ?? "nothing"})` });
  }
  try {
    kept.jpeg ??= await prepareImage(kept.bytes);
  } catch (err) {
    if (err instanceof MediaPrepError) return final({ status: "failed", reason: err.reason, errorMessage: err.message });
    throw err;
  }
  // Read now, not when the job started: the webhook writes the message row after the capture.
  const message = await prisma.message.findUnique({ where: { messageId: row.messageId }, select: { messageText: true } });
  const caption = message?.messageText && !isAttachmentPlaceholder(message.messageText) ? message.messageText : null;
  try {
    const result = await describeImage({
      jpeg: kept.jpeg,
      caption,
      sender: row.senderType === "customer" ? "customer" : "page",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
    });
    const settled = settleImage(result.reading);
    return final({ status: "done", text: settled.text, details: settled.details, model: result.model }, result.costUsd ?? 0);
  } catch (err) {
    return modelFailure(err);
  }
}

async function understandVoice(kept: Kept, deadline: AbortSignal): Promise<Outcome> {
  if (!kept.bytes || !kept.sniffed || !AUDIO.includes(kept.sniffed)) {
    return final({ status: "failed", reason: "download_failed", errorMessage: `the file is not audio (${kept.sniffed ?? "nothing"})` });
  }
  const seconds = kept.sniffed === "mp4" ? mp4DurationSeconds(kept.bytes) : null;
  if (seconds !== null && seconds > AUDIO_MAX_SECONDS) {
    return final({ status: "failed", reason: "too_long", errorMessage: `${Math.round(seconds)} s, over the ${AUDIO_MAX_SECONDS} s limit` });
  }
  try {
    const result = await transcribeVoice({ bytes: kept.bytes, container: kept.sniffed, signal: AbortSignal.any([deadline, AbortSignal.timeout(MODEL_TIMEOUT_MS)]) });
    const cost = result.costUsd ?? 0;
    const settled = settleVoice(result.reading, { seconds, audioTokens: result.audioTokens, videoTokens: result.videoTokens });
    if (settled.status === "retry") return retry(settled.reason, settled.note, cost);
    if (settled.status === "failed") return final({ status: "failed", reason: settled.reason, details: settled.details, model: result.model }, cost);
    return final({ status: "done", text: settled.text, details: settled.details, model: result.model }, cost);
  } catch (err) {
    return modelFailure(err);
  }
}

async function attempt(row: JobRow, ctx: JobContext, kept: Kept, own: boolean): Promise<Outcome> {
  if (row.kind !== "image" && row.kind !== "audio") return final({ status: "skipped", reason: "unsupported_kind" });
  if (own) return final({ status: "skipped", reason: "own_send" });
  // Switched off, or the day's budget spent, after the row was captured: it ends as if it had been then.
  if (!mediaEnabled(row.kind)) return final({ status: "skipped", reason: "disabled" });
  if ((await spentLastDay(new Date())) >= dailyBudgetUsd()) return final({ status: "skipped", reason: "budget" });

  const deadline = AbortSignal.timeout(ATTEMPT_BUDGET_MS);
  if (!kept.bytes) {
    const stopped = await fetchMedia(row, ctx, kept, row.kind === "image" ? IMAGE_MAX_BYTES : AUDIO_MAX_BYTES, deadline);
    if (stopped) return stopped;
  }
  return row.kind === "image" ? understandImage(row, kept, deadline) : understandVoice(kept, deadline);
}

async function understandRow(row: JobRow, ctx: JobContext, own: boolean): Promise<void> {
  if (row.attempts >= MAX_ATTEMPTS) return;
  let claim = await claimRow(row.id, row.attempts);
  if (!claim) return;
  const kept: Kept = { url: row.sourceUrl, reread: false, why: null, bytes: null, sniffed: null, jpeg: null };
  let spentUsd = 0;
  for (;;) {
    let outcome: Outcome;
    try {
      outcome = await attempt(row, ctx, kept, own);
    } catch (err) {
      outcome = retry("model_failed", safeError(err));
    }
    spentUsd += outcome.costUsd;
    if (outcome.kind === "retry" && claim.attempts < MAX_ATTEMPTS) {
      console.warn(`${LOG} ${row.kind} attempt ${claim.attempts} failed, trying once more: ${outcome.note.slice(0, 200)}`);
      const next = await reclaimRow(row.id, claim);
      if (!next) return;
      claim = next;
      continue;
    }
    const result: Final = outcome.kind === "final" ? outcome.final : { status: "failed", reason: outcome.reason, errorMessage: outcome.note };
    await settleRow(row, claim, result, spentUsd);
    return;
  }
}

/** Every pending row of one message, in attachment order. Returns the conversation to notify, or null when there was nothing to do. */
async function runMessageJob(messageId: string): Promise<string | null> {
  const rows: JobRow[] = await prisma.messageMedia.findMany({
    where: { messageId, status: "pending" },
    orderBy: { position: "asc" },
    select: { id: true, messageId: true, conversationId: true, position: true, kind: true, senderType: true, sourceUrl: true, attempts: true },
  });
  if (rows.length === 0) return null;
  // The rows were captured while the bot was on; if it has been switched off since, they are left exactly
  // as they are (not started, not given up on): no download, no model call, no spend.
  if (!(await botIsOnFor(rows[0]!.conversationId))) return null;
  const ctx: JobContext = { messageId, conversationId: rows[0]!.conversationId };
  let own = false;
  if (rows.some((row) => row.senderType !== "customer")) {
    await sleep(PAGE_SIDE_DELAY_MS);
    own = (await ownSends([messageId])).has(messageId);
  }
  for (const row of rows) {
    try {
      await withSlot(() => understandRow(row, ctx, own));
    } catch (err) {
      // What throws out of a row is the database refusing a claim or a result. The row may be left
      // pending for good, so the gate is told in memory that it is over. The next row still gets its turn.
      console.error(`${LOG} ${row.kind} job step failed:`, safeError(err));
      rememberUnwritten(row.conversationId, row, "stale");
    }
  }
  return ctx.conversationId;
}

/**
 * Starts the understanding job of one message, unless one is already queued or running in this
 * process. Detached and never rejecting: the webhook and the sweep call it and move on.
 */
export function kickUnderstanding(messageId: string): void {
  if (!mediaEnabled() || state.jobs.has(messageId)) return;
  const job = (async () => {
    let conversationId: string | null = null;
    try {
      conversationId = await runMessageJob(messageId);
    } catch (err) {
      logOnce("a media job", err);
    } finally {
      // Before the handler runs: the claim it triggers may want to kick this message again.
      state.jobs.delete(messageId);
    }
    if (conversationId) notifySettled(conversationId);
  })();
  state.jobs.set(messageId, job);
}

/** Resolves when no job or discovery is running in this process. For scripts and tests. */
export async function whenMediaIdle(): Promise<void> {
  for (;;) {
    const running = [...state.jobs.values(), ...state.discovering.values()];
    if (running.length === 0) return;
    await Promise.allSettled(running);
  }
}

// ─── Moving stuck rows along ─────────────────────────────────────────────────────────────

const STALE_NOTE = "understanding did not finish in time";

/** Gives up on rows nobody is working on. Conditional on that still being true, so a row a job took meanwhile is left alone. */
async function expireRows(where: Prisma.MessageMediaWhereInput, now: Date): Promise<number> {
  const { count } = await prisma.messageMedia.updateMany({
    where: { AND: [where, { status: "pending", OR: [{ startedAt: null }, { startedAt: { lt: new Date(now.getTime() - MEDIA_WAIT_MS) } }] }] },
    data: { status: "failed", reason: "stale", sourceUrl: null, errorMessage: STALE_NOTE },
  });
  return count;
}

function rememberRescue(id: string, now: Date): void {
  if (state.rescued.size > 500) {
    for (const key of [...state.rescued.keys()].slice(0, 250)) state.rescued.delete(key);
  }
  state.rescued.set(id, now.getTime());
}

/**
 * Carries out what the gate (mediaCore.mediaGate) and the claim asked for: start jobs, give up on
 * rows past their deadline, and look up messages that have no row yet. Run detached by the
 * caller; never throws.
 *
 * Two cases the gate cannot see from rows alone are decided here:
 *  - a row that was never started and that this process never tried is what a restart leaves
 *    behind. Asked to give up on it, this gives it one job instead; the second time it is given up.
 *  - a row past its deadline whose job is still registered here has a job that hung. It is given
 *    up at once: kicking would do nothing, and the burst would wait on it forever.
 */
export async function advanceMedia(conversationId: string, work: { kick: string[]; expire: string[]; discover: string[] }): Promise<void> {
  if (!mediaEnabled()) return;
  try {
    const now = new Date();
    const staleBefore = now.getTime() - MEDIA_WAIT_MS;
    const kick = new Set(work.kick);
    const expire = new Set(work.expire);
    if (kick.size > 0 || expire.size > 0) {
      const rows = await prisma.messageMedia.findMany({
        where: { conversationId, status: "pending", OR: [{ id: { in: [...expire] } }, { messageId: { in: [...kick] } }] },
        select: { id: true, messageId: true, position: true, kind: true, senderType: true, attempts: true, startedAt: true },
      });
      for (const row of rows) {
        const alive = state.jobs.has(row.messageId);
        if (expire.has(row.id) && row.startedAt === null && !alive && row.attempts < MAX_ATTEMPTS && !state.rescued.has(row.id)) {
          rememberRescue(row.id, now);
          expire.delete(row.id);
          kick.add(row.messageId);
        } else if (alive && row.startedAt !== null && row.startedAt.getTime() < staleBefore) {
          expire.add(row.id);
        }
      }
      if (expire.size > 0) {
        let gaveUp: number;
        try {
          gaveUp = await expireRows({ conversationId, id: { in: [...expire] } }, now);
        } catch (err) {
          logOnce("giving up on stuck media", err);
          const stuck = rows.filter((row) => expire.has(row.id));
          for (const row of stuck) rememberUnwritten(conversationId, row, "stale");
          gaveUp = stuck.length;
        }
        if (gaveUp > 0) notifySettled(conversationId);
      }
    }
    for (const messageId of kick) kickUnderstanding(messageId);
    if (work.discover.length > 0) await discoverMedia(conversationId, work.discover);
  } catch (err) {
    logOnce("advancing media", err);
  }
}

/**
 * The sweep's part: restarts understanding that a dead process left unfinished. A deploy or a
 * crash takes the jobs with it and leaves their rows pending; no burst may be waiting on them
 * (an owner's voice note is in no burst), so the gate alone would never look. Rows with a try
 * left are started again; rows without one, and rows older than a day, are given up.
 *
 * @returns how many rows it moved (restarted or given up).
 */
export async function recoverStaleMedia(now: Date = new Date()): Promise<number> {
  if (!mediaEnabled()) return 0;
  try {
    const horizon = new Date(now.getTime() - CAPTURE_MAX_AGE_MS);
    let moved = await expireRows({ createdAt: { lt: horizon } }, now);
    const rows = await prisma.messageMedia.findMany({
      where: { status: "pending", createdAt: { gte: horizon } },
      orderBy: { createdAt: "asc" },
      take: RECOVER_LIMIT,
      select: { id: true, messageId: true, conversationId: true, attempts: true, startedAt: true, createdAt: true },
    });
    const giveUp = new Map<string, string[]>();
    const restart = new Set<string>();
    for (const row of rows) {
      // Running here or in another process, as far as anyone can tell: its deadline has not passed.
      if (row.startedAt !== null && row.startedAt.getTime() >= now.getTime() - MEDIA_WAIT_MS) continue;
      const alive = state.jobs.has(row.messageId);
      // Waiting its turn behind this message's earlier attachments, or just captured.
      if (row.startedAt === null && (alive || now.getTime() - row.createdAt.getTime() < KICK_AFTER_MS)) continue;
      // Past its deadline with its job still registered here: that job hung, and a kick would do nothing.
      if (alive || row.attempts >= MAX_ATTEMPTS) giveUp.set(row.conversationId, [...(giveUp.get(row.conversationId) ?? []), row.id]);
      else {
        restart.add(row.messageId);
        moved += 1;
      }
    }
    for (const [conversationId, ids] of giveUp) {
      const count = await expireRows({ id: { in: ids } }, now);
      moved += count;
      if (count > 0) notifySettled(conversationId);
    }
    for (const messageId of restart) kickUnderstanding(messageId);
    return moved;
  } catch (err) {
    logOnce("recovering stale media", err);
    return 0;
  }
}
