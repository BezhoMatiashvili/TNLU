import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { MetaApiError, getPageAccessToken, graphPaginate } from "@/lib/meta/client";
import { sendMessengerUpdateText, sendMessengerVideoUpdate, uploadMessengerVideoAttachment } from "@/lib/meta/send";
import {
  FRESH_DELIVERY_MS,
  MAX_VIDEO_BYTES,
  SETUP_VIDEO_KEY_PREFIX,
  SETUP_VIDEO_LABEL,
  SETUP_VIDEO_SKUS,
  SETUP_VIDEO_TEXT,
  classifySendError,
  deliveryOf,
  hasSetupVideoCamera,
  isExpired,
  isFreshDelivery,
  pageSentVideo,
  readSetupVideoRecord,
  retryDue,
  setupVideoKey,
  shownState,
  threadSettled,
  type GraphChatMessage,
  type SetupVideoReason,
  type SetupVideoRecord,
  type SetupVideoState,
  type SetupVideoTrigger,
  type ThreadTail,
} from "@/lib/westore/core/setupVideo";
import { isSetupVideoEnabled } from "@/lib/westore/toggles";

/**
 * The camera setup video on Messenger after delivery (rules: core/setupVideo.ts). Run by the
 * Westore scheduler's 2-minute tick, so only on the server with TNLU_WESTORE_SYNC=1: the
 * laptop's copy of the database must never message customers.
 *
 * Every order has one app_setting row, `setup_video:<orderId>`, written BEFORE anything goes to
 * Meta. Its primary key is the once-only guard; a send interrupted after that write stays
 * "sending" (shown as unknown) and is never repeated by itself, the same rule as maxRetries: 0.
 * The file lives on the server (SETUP_VIDEO_PATH, outside the app tree, never in git); it goes up
 * to Meta once and the reusable attachment id is kept in app_setting `setup_video_attachment`.
 */

const ATTACHMENT_KEY = "setup_video_attachment";
/** After a failed upload, uploads wait this long: a missing or rejected file must not be re-sent every tick. */
const UPLOAD_RETRY_AFTER_MS = 30 * 60_000;
/** A chat that got the video isn't sent it again for another order within this long. */
const ONE_PER_CHAT_MS = 60 * 86_400_000;
/** Westore status 6 with no time on it counts only for a shipment made this recently. */
const UNDATED_SHIPMENT_MS = 14 * 86_400_000;
/** How far back a chat is read for a video the owner sent by hand (pages of 25, newest first). */
const HAND_CHECK_MAX_PAGES = 4;

const asJson = (value: unknown) => value as Prisma.InputJsonValue;
const errorText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 300);

type PassState = { lastUploadFailureAt: number; lastProblem: string | null };
const g = globalThis as typeof globalThis & { __tnluSetupVideo?: PassState };
const passState = (g.__tnluSetupVideo ??= { lastUploadFailureAt: 0, lastProblem: null });

class SetupVideoFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupVideoFileError";
  }
}

// ─── the file and its attachment id ─────────────────────────────────────────────────────────

type CachedAttachment = { pageId: string; attachmentId: string; sizeBytes: number; mtimeMs: number; uploadedAt: string };

function readCachedAttachment(value: unknown): CachedAttachment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.pageId !== "string" || typeof v.attachmentId !== "string" || !v.attachmentId) return null;
  if (typeof v.sizeBytes !== "number" || typeof v.mtimeMs !== "number") return null;
  return { pageId: v.pageId, attachmentId: v.attachmentId, sizeBytes: v.sizeBytes, mtimeMs: v.mtimeMs, uploadedAt: String(v.uploadedAt ?? "") };
}

async function videoFile(): Promise<{ path: string; size: number; mtimeMs: number }> {
  const path = process.env.SETUP_VIDEO_PATH?.trim();
  if (!path) throw new SetupVideoFileError("SETUP_VIDEO_PATH is not set");
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new SetupVideoFileError("no file at SETUP_VIDEO_PATH");
  if (info.size > MAX_VIDEO_BYTES) throw new SetupVideoFileError(`the video is ${info.size} bytes; Messenger takes up to ${MAX_VIDEO_BYTES}`);
  return { path, size: info.size, mtimeMs: info.mtimeMs };
}

/** The cached attachment id while the file is unchanged; otherwise (or when forced) one fresh upload. */
async function ensureAttachment(pageId: string, force: boolean): Promise<string> {
  const file = await videoFile();
  const row = await prisma.appSetting.findUnique({ where: { key: ATTACHMENT_KEY } });
  const cached = readCachedAttachment(row?.value);
  if (!force && cached && cached.pageId === pageId && cached.sizeBytes === file.size && cached.mtimeMs === file.mtimeMs) {
    return cached.attachmentId;
  }
  if (Date.now() - passState.lastUploadFailureAt < UPLOAD_RETRY_AFTER_MS) {
    throw new SetupVideoFileError("the last upload failed less than 30 minutes ago");
  }
  try {
    const bytes = new Uint8Array(await readFile(file.path));
    const attachmentId = await uploadMessengerVideoAttachment(pageId, bytes, basename(file.path));
    const value: CachedAttachment = { pageId, attachmentId, sizeBytes: file.size, mtimeMs: file.mtimeMs, uploadedAt: new Date().toISOString() };
    await prisma.appSetting.upsert({
      where: { key: ATTACHMENT_KEY },
      create: { key: ATTACHMENT_KEY, value: asJson(value) },
      update: { value: asJson(value) },
    });
    return attachmentId;
  } catch (err) {
    passState.lastUploadFailureAt = Date.now();
    throw err;
  }
}

// ─── what to do now ─────────────────────────────────────────────────────────────────────────

type Chat = { conversationId: string; pageId: string; psid: string };

export type PlannedVideo =
  | { kind: "send"; orderId: string; orderNumber: number; trigger: SetupVideoTrigger; deliveredAt: Date; orderCreatedAt: Date; chat: Chat }
  | { kind: "retry"; record: SetupVideoRecord; orderCreatedAt: Date; chat: Chat }
  | {
      kind: "skip";
      orderId: string;
      orderNumber: number;
      trigger: SetupVideoTrigger;
      deliveredAt: Date;
      conversationId: string | null;
      reason: "no_messenger_chat" | "already_sent_to_chat";
      /** Set when a waiting record is the one skipped. */
      record: SetupVideoRecord | null;
    }
  | { kind: "expire"; record: SetupVideoRecord }
  /** Due, but the customer's newest message isn't answered yet (threadSettled): next tick. */
  | { kind: "later"; orderNumber: number };

async function readRecords(): Promise<Map<string, SetupVideoRecord>> {
  const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: SETUP_VIDEO_KEY_PREFIX } } });
  const records = new Map<string, SetupVideoRecord>();
  for (const row of rows) {
    const record = readSetupVideoRecord(row.value);
    if (record && setupVideoKey(record.orderId) === row.key) records.set(record.orderId, record);
  }
  return records;
}

async function chatOf(conversationId: string | null): Promise<Chat | null> {
  if (!conversationId) return null;
  const c = await prisma.conversation.findUnique({
    where: { conversationId },
    select: { conversationId: true, pageId: true, platform: true, participantPsid: true },
  });
  if (!c || c.platform !== "facebook" || !c.participantPsid) return null;
  return { conversationId: c.conversationId, pageId: c.pageId, psid: c.participantPsid };
}

async function threadTail(conversationId: string): Promise<ThreadTail> {
  const [customer, page] = await Promise.all([
    prisma.message.findFirst({
      where: { conversationId, senderType: "customer" },
      orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
      select: { messageId: true, createdTime: true },
    }),
    prisma.message.findFirst({
      where: { conversationId, senderType: { in: ["page_bot", "page_human"] } },
      orderBy: { createdTime: "desc" },
      select: { createdTime: true },
    }),
  ]);
  const claimed = customer
    ? (await prisma.botReplyAttempt.count({ where: { channel: "messenger", replyingToMessageId: customer.messageId } })) > 0
    : false;
  return { newestCustomerAt: customer?.createdTime ?? null, newestCustomerClaimed: claimed, newestPageAt: page?.createdTime ?? null };
}

/**
 * Who should get the video now, and who is skipped or given up on. Reads only, so it doubles as
 * the dry run: what the next pass would do, without sending or writing anything.
 */
export async function planSetupVideos(now: Date = new Date()): Promise<PlannedVideo[]> {
  const records = await readRecords();
  const oneChatSince = now.getTime() - ONE_PER_CHAT_MS;
  // Chats that have the video, or may have it (a send whose outcome is unknown).
  const servedChats = new Set(
    [...records.values()]
      .filter((r) => r.conversationId && ["sent", "sending", "unknown"].includes(r.state) && Date.parse(r.createdAt) >= oneChatSince)
      .map((r) => r.conversationId!),
  );

  const freshSince = new Date(now.getTime() - FRESH_DELIVERY_MS);
  const [shipments, marked, cameras] = await Promise.all([
    prisma.westoreShipment.findMany({
      where: {
        westoreStatusId: 6,
        state: { in: ["sent", "delivered"] },
        OR: [
          { westoreStatusAt: { gte: freshSince } },
          { westoreStatusAt: null, createdAt: { gte: new Date(now.getTime() - UNDATED_SHIPMENT_MS) } },
        ],
      },
      orderBy: { createdAt: "desc" },
      select: { orderId: true, westoreStatusId: true, state: true, westoreStatusAt: true },
    }),
    prisma.order.findMany({
      // The 2026-09-06 backfill's "delivered" rows are old sales nobody is waiting on.
      where: { status: "delivered", deliveredAt: { gte: freshSince }, source: { not: "analysis-backfill" } },
      select: { id: true },
    }),
    prisma.product.findMany({ where: { sku: { in: [...SETUP_VIDEO_SKUS] } }, select: { id: true } }),
  ]);
  const cameraIds = new Set(cameras.map((p) => p.id));
  const shipmentOf = new Map<string, (typeof shipments)[number]>();
  for (const s of shipments) if (!shipmentOf.has(s.orderId)) shipmentOf.set(s.orderId, s);

  const newIds = [...new Set([...shipments.map((s) => s.orderId), ...marked.map((o) => o.id)])].filter((id) => !records.has(id));
  const orders = newIds.length
    ? await prisma.order.findMany({
        where: { id: { in: newIds } },
        orderBy: { orderNumber: "asc" },
        select: {
          id: true,
          orderNumber: true,
          status: true,
          createdAt: true,
          deliveredAt: true,
          conversationId: true,
          items: { select: { productId: true, bundleContents: true } },
        },
      })
    : [];

  const planned: PlannedVideo[] = [];
  for (const order of orders) {
    const delivery = deliveryOf(
      { orderStatus: order.status, orderDeliveredAt: order.deliveredAt, shipment: shipmentOf.get(order.id) ?? null },
      now,
    );
    if (!delivery || !isFreshDelivery(delivery.at, now) || !hasSetupVideoCamera(order.items, cameraIds)) continue;
    const base = { orderId: order.id, orderNumber: order.orderNumber, trigger: delivery.trigger, deliveredAt: delivery.at };
    const chat = await chatOf(order.conversationId);
    if (!chat) {
      planned.push({ kind: "skip", ...base, conversationId: order.conversationId, reason: "no_messenger_chat", record: null });
      continue;
    }
    if (servedChats.has(chat.conversationId)) {
      planned.push({ kind: "skip", ...base, conversationId: chat.conversationId, reason: "already_sent_to_chat", record: null });
      continue;
    }
    if (!threadSettled(await threadTail(chat.conversationId), now)) {
      planned.push({ kind: "later", orderNumber: order.orderNumber });
      continue;
    }
    planned.push({ kind: "send", ...base, orderCreatedAt: order.createdAt, chat });
  }

  for (const record of records.values()) {
    if (record.state !== "waiting") continue;
    const order = await prisma.order.findUnique({ where: { id: record.orderId }, select: { status: true, createdAt: true } });
    // Given up on, too, once the order is gone, cancelled or lost: that camera came back.
    if (isExpired(record, now) || !order || (order.status !== "pending" && order.status !== "delivered")) {
      planned.push({ kind: "expire", record });
      continue;
    }
    const chat = await chatOf(record.conversationId);
    if (!chat) continue;
    if (servedChats.has(chat.conversationId)) {
      planned.push({
        kind: "skip",
        orderId: record.orderId,
        orderNumber: record.orderNumber,
        trigger: record.trigger,
        deliveredAt: new Date(record.deliveredAt),
        conversationId: chat.conversationId,
        reason: "already_sent_to_chat",
        record,
      });
      continue;
    }
    const tail = await threadTail(chat.conversationId);
    if (!retryDue(record, tail.newestCustomerAt)) continue;
    if (!threadSettled(tail, now)) {
      planned.push({ kind: "later", orderNumber: record.orderNumber });
      continue;
    }
    planned.push({ kind: "retry", record, orderCreatedAt: order.createdAt, chat });
  }
  return planned;
}

// ─── doing it ───────────────────────────────────────────────────────────────────────────────

/**
 * Whether the Page already sent a video in this chat since the order was booked: the owner has
 * been sending the setup video by hand from the inbox. Read from Meta, because the conversations
 * sync stores no attachments. Throws when Meta can't be read; the caller then waits a tick.
 */
async function sentByHand(chat: Chat, since: Date): Promise<boolean> {
  const accessToken = await getPageAccessToken(chat.pageId);
  let pages = 0;
  for await (const page of graphPaginate<GraphChatMessage>(`${chat.conversationId}/messages`, {
    accessToken,
    params: { fields: "from,created_time,attachments{mime_type,video_data}", limit: 25 },
  })) {
    if (pageSentVideo(page, chat.pageId, since)) return true;
    pages += 1;
    // Newest first: once a page reaches back past the order, nothing older matters.
    const oldest = page.length ? Date.parse(page[page.length - 1].created_time ?? "") : Number.NaN;
    if (pages >= HAND_CHECK_MAX_PAGES || !(oldest >= since.getTime())) return false;
  }
  return false;
}

/** The dashboard thread's copy of what went out, tagged page_bot like every bot send. Best effort: the send already happened. */
async function recordPageMessage(chat: Chat, mid: string, text: string, record: SetupVideoRecord) {
  try {
    await prisma.message.upsert({
      where: { messageId: mid },
      create: {
        messageId: mid,
        conversationId: chat.conversationId,
        senderId: chat.pageId,
        senderType: "page_bot",
        messageText: text,
        createdTime: new Date(),
        rawJson: asJson({ sentByBot: true, setupVideo: { orderId: record.orderId, orderNumber: record.orderNumber } }),
      },
      update: { senderType: "page_bot", messageText: text },
    });
  } catch (err) {
    console.error(`[setup-video] order #${record.orderNumber}: sent, but the thread row was not written:`, errorText(err));
  }
}

/** Sends the cached attachment; a code 100 (an id Meta no longer takes) gets one fresh upload, as product photos do. */
async function sendVideo(chat: Chat, attachmentId: string): Promise<string> {
  try {
    return await sendMessengerVideoUpdate(chat.pageId, chat.psid, attachmentId);
  } catch (err) {
    if (!(err instanceof MetaApiError) || err.code !== 100) throw err;
    return sendMessengerVideoUpdate(chat.pageId, chat.psid, await ensureAttachment(chat.pageId, true));
  }
}

/** The video, then one line under it. What comes back is the record's final state. */
async function deliver(chat: Chat, attachmentId: string, record: SetupVideoRecord): Promise<SetupVideoRecord> {
  let videoMid: string;
  try {
    videoMid = await sendVideo(chat, attachmentId);
  } catch (err) {
    const { state, reason } = classifySendError(err instanceof MetaApiError ? err : null);
    const at = new Date().toISOString();
    return { ...record, state, reason, error: errorText(err), waitingSince: state === "waiting" ? at : record.waitingSince, updatedAt: at };
  }
  await recordPageMessage(chat, videoMid, SETUP_VIDEO_LABEL, record);

  let textMid: string | null = null;
  let textError: string | null = null;
  try {
    textMid = await sendMessengerUpdateText(chat.pageId, chat.psid, SETUP_VIDEO_TEXT);
  } catch (err) {
    textError = errorText(err);
  }
  if (textMid) await recordPageMessage(chat, textMid, SETUP_VIDEO_TEXT, record);
  return {
    ...record,
    state: "sent",
    reason: textMid ? null : "text_failed",
    videoMid,
    textMid,
    error: textError,
    waitingSince: null,
    updatedAt: new Date().toISOString(),
  };
}

const isUniqueViolation = (err: unknown) => !!err && typeof err === "object" && (err as { code?: unknown }).code === "P2002";

/** A new order's row, written before the send. False: another pass got there first. */
async function claimNew(record: SetupVideoRecord): Promise<boolean> {
  try {
    await prisma.appSetting.create({ data: { key: setupVideoKey(record.orderId), value: asJson(record) } });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
}

/** A compare-and-set from one state; false when the row has moved on meanwhile. */
async function moveFrom(from: SetupVideoState, record: SetupVideoRecord): Promise<boolean> {
  const res = await prisma.appSetting.updateMany({
    where: { key: setupVideoKey(record.orderId), value: { path: ["state"], equals: from } },
    data: { value: asJson(record) },
  });
  return res.count === 1;
}

async function save(record: SetupVideoRecord) {
  await prisma.appSetting.update({ where: { key: setupVideoKey(record.orderId) }, data: { value: asJson(record) } });
}

export type SetupVideoPassResult = Record<"sent" | "waiting" | "failed" | "unknown" | "skipped" | "expired" | "later", number> & {
  /** Why nothing could be sent this pass (the file, its upload), once per new problem in the log. */
  problem: string | null;
};

/** One pass: plan, then claim → send → settle each. Never throws. */
export async function runSetupVideoPass(now: Date = new Date()): Promise<SetupVideoPassResult> {
  const result: SetupVideoPassResult = { sent: 0, waiting: 0, failed: 0, unknown: 0, skipped: 0, expired: 0, later: 0, problem: null };
  try {
    if (!(await isSetupVideoEnabled())) return result;
    const planned = await planSetupVideos(now);
    // Chats served earlier in this same pass (two orders, one customer).
    const servedNow = new Set<string>();
    const nowIso = now.toISOString();

    for (const p of planned) {
      if (p.kind === "later") {
        result.later += 1;
        continue;
      }
      if (p.kind === "expire") {
        if (await moveFrom("waiting", { ...p.record, state: "expired", updatedAt: nowIso })) result.expired += 1;
        continue;
      }
      if (p.kind === "skip") {
        const reason: SetupVideoReason = p.reason;
        if (p.record) {
          if (await moveFrom("waiting", { ...p.record, state: "skipped", reason, updatedAt: nowIso })) result.skipped += 1;
        } else if (
          await claimNew({
            orderId: p.orderId,
            orderNumber: p.orderNumber,
            state: "skipped",
            reason,
            trigger: p.trigger,
            deliveredAt: p.deliveredAt.toISOString(),
            conversationId: p.conversationId,
            attempts: 0,
            lastAttemptAt: null,
            waitingSince: null,
            videoMid: null,
            textMid: null,
            error: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
        ) {
          result.skipped += 1;
        }
        continue;
      }

      const chat = p.chat;
      const orderNumber = p.kind === "send" ? p.orderNumber : p.record.orderNumber;
      if (servedNow.has(chat.conversationId)) continue; // the next pass records the skip

      let byHand: boolean;
      try {
        byHand = await sentByHand(chat, p.orderCreatedAt);
      } catch (err) {
        // Unread is not "no": never send blind; the next tick reads again.
        result.problem = `reading order #${orderNumber}'s chat: ${errorText(err)}`;
        continue;
      }
      if (byHand) {
        const skipped: SetupVideoRecord =
          p.kind === "send"
            ? {
                orderId: p.orderId,
                orderNumber: p.orderNumber,
                state: "skipped",
                reason: "sent_by_hand",
                trigger: p.trigger,
                deliveredAt: p.deliveredAt.toISOString(),
                conversationId: chat.conversationId,
                attempts: 0,
                lastAttemptAt: null,
                waitingSince: null,
                videoMid: null,
                textMid: null,
                error: null,
                createdAt: nowIso,
                updatedAt: nowIso,
              }
            : { ...p.record, state: "skipped", reason: "sent_by_hand", updatedAt: nowIso };
        if (p.kind === "send" ? await claimNew(skipped) : await moveFrom("waiting", skipped)) result.skipped += 1;
        continue;
      }

      let attachmentId: string;
      try {
        attachmentId = await ensureAttachment(chat.pageId, false);
      } catch (err) {
        // Nothing was claimed: the next pass tries again (an upload no sooner than 30 min on).
        result.problem = errorText(err);
        break;
      }

      const sending: SetupVideoRecord =
        p.kind === "send"
          ? {
              orderId: p.orderId,
              orderNumber: p.orderNumber,
              state: "sending",
              reason: null,
              trigger: p.trigger,
              deliveredAt: p.deliveredAt.toISOString(),
              conversationId: chat.conversationId,
              attempts: 1,
              lastAttemptAt: nowIso,
              waitingSince: null,
              videoMid: null,
              textMid: null,
              error: null,
              createdAt: nowIso,
              updatedAt: nowIso,
            }
          : { ...p.record, state: "sending", attempts: p.record.attempts + 1, lastAttemptAt: nowIso, updatedAt: nowIso };
      const claimed = p.kind === "send" ? await claimNew(sending) : await moveFrom("waiting", sending);
      if (!claimed) continue;

      const final = await deliver(chat, attachmentId, sending);
      try {
        await save(final);
      } catch (err) {
        // The row stays "sending" (unknown to the owner), which never sends again: the safe side.
        console.error(`[setup-video] order #${orderNumber}: outcome "${final.state}" not saved:`, errorText(err));
      }
      if (final.state === "sent") servedNow.add(chat.conversationId);
      result[final.state as "sent" | "waiting" | "failed" | "unknown"] += 1;
      const why = final.reason ? ` (${final.reason}${final.error ? `: ${final.error}` : ""})` : "";
      console.info(`[setup-video] order #${orderNumber}: ${final.state}${why}`);
    }
  } catch (err) {
    result.problem = errorText(err);
  }
  if (result.problem && result.problem !== passState.lastProblem) console.error(`[setup-video] ${result.problem}`);
  passState.lastProblem = result.problem;
  return result;
}

// ─── for Settings ───────────────────────────────────────────────────────────────────────────

export type SetupVideoRow = {
  orderId: string;
  orderNumber: number;
  state: SetupVideoState;
  reason: SetupVideoReason | null;
  trigger: SetupVideoTrigger;
  deliveredAt: string;
  updatedAt: string;
  attempts: number;
};

export type SetupVideoView = {
  /** The server has a readable video file (SETUP_VIDEO_PATH). */
  fileReady: boolean;
  /** Newest activity first. */
  rows: SetupVideoRow[];
};

/** DB only (and one stat of the file). */
export async function readSetupVideoView(limit = 15, now: Date = new Date()): Promise<SetupVideoView> {
  const [records, fileReady] = await Promise.all([readRecords(), videoFile().then(() => true, () => false)]);
  const rows = [...records.values()]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, limit)
    .map((r) => ({
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      state: shownState(r, now),
      reason: r.reason,
      trigger: r.trigger,
      deliveredAt: r.deliveredAt,
      updatedAt: r.updatedAt,
      attempts: r.attempts,
    }));
  return { fileReady, rows };
}

