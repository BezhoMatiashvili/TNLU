/**
 * The camera setup video, sent on Messenger once a buyer has the camera (lib/westore/setupVideo.ts
 * does the database and Meta work). Pure rules only, so every one is tested without a database.
 *
 * What triggers it (owner, 2026-10-31): Westore's "დასრულებული" (status 6) on the order's
 * shipment, or the owner marking the order delivered by hand. Either way only once per order and
 * per chat, and only for the three current cameras, kits included.
 *
 * Meta allows a business to message a person only inside the standard messaging window: 24 hours
 * after their last message, up to 7 days after the first message that came from a Click-to-
 * Messenger ad. The POST_PURCHASE_UPDATE tag that once covered this is gone (error 100 since
 * 2026-04-27). So a parcel that lands after the window closed waits: the video goes when the
 * customer next writes, and is given up on two weeks after the delivery.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** The cameras the video is for: it shows the solar 4G one; the 4G mains and WiFi buyers get it too. */
export const SETUP_VIDEO_SKUS: readonly string[] = ["solar-4g", "4g-ups", "wifi-indoor"];

/** A delivery older than this when first seen gets nothing: from before this feature, or a link made long after. */
export const FRESH_DELIVERY_MS = 3 * DAY;
/** A video still waiting for the customer this long after the delivery is given up on. */
export const GIVE_UP_AFTER_MS = 14 * DAY;
/** The customer's newest message must be this old, or already taken by the bot, before a page message goes in after it. */
export const QUIET_BEFORE_SEND_MS = 15 * MINUTE;
/** Sends tried per order before it is left to the owner. */
export const MAX_ATTEMPTS = 5;
/** A "sending" record this old belongs to a process that died mid-send: unknown, never sent again by itself. */
export const SENDING_STALE_MS = 10 * MINUTE;
/** Meta's limit for a Messenger attachment. */
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;

/** One app_setting row per order: its primary key is what makes the send happen once. */
export const SETUP_VIDEO_KEY_PREFIX = "setup_video:";
export const setupVideoKey = (orderId: string) => `${SETUP_VIDEO_KEY_PREFIX}${orderId}`;

/** The dashboard thread's line for the video. Kept out of the model's history (lib/bot/history.ts), like photo labels. */
export const VIDEO_LABEL_PREFIX = "[video] ";
export const SETUP_VIDEO_LABEL = `${VIDEO_LABEL_PREFIX}კამერის დაყენების ვიდეო ინსტრუქცია`;

export function isVideoLabel(text: string | null | undefined): boolean {
  return typeof text === "string" && text.startsWith(VIDEO_LABEL_PREFIX);
}

/**
 * Sent right after the video. Says nothing about delivery (Westore's status time may run ahead of
 * the courier) and nothing model-specific (the video shows the SIM slot; WiFi buyers have none).
 * It stays in the bot's history, so a later "how do I set it up?" knows the video went out.
 */
export const SETUP_VIDEO_TEXT =
  "☝️ ეს არის ვიდეო ინსტრუქცია — როგორ ჩართოთ კამერა და დააკავშიროთ ტელეფონთან. თუ რამე კითხვა გაგიჩნდებათ, მოგვწერეთ და დაგეხმარებით 🙂";

export type SetupVideoState = "sending" | "sent" | "waiting" | "failed" | "unknown" | "skipped" | "expired";

export type SetupVideoReason =
  /** Meta: code 10, subcode 2018278 — the customer hasn't written within the window. */
  | "outside_window"
  /** Meta: code 10 with no subcode — this token may not message this person (the app gate). */
  | "gated"
  | "no_messenger_chat"
  | "already_sent_to_chat"
  /** The Page already sent a video in this chat after the order (the owner does it by hand from the inbox). */
  | "sent_by_hand"
  | "meta_error"
  /** No answer from Meta: it may or may not have arrived. */
  | "network"
  /** The video went; the line after it didn't. */
  | "text_failed";

export type SetupVideoTrigger = "westore" | "marked_delivered";

export type SetupVideoRecord = {
  orderId: string;
  orderNumber: number;
  state: SetupVideoState;
  reason: SetupVideoReason | null;
  trigger: SetupVideoTrigger;
  deliveredAt: string;
  conversationId: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  /** While waiting: when Meta last said no. A customer message after it reopens the window. */
  waitingSince: string | null;
  videoMid: string | null;
  textMid: string | null;
  /** Meta's own words for the last failure, shortened. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

const STATES: readonly SetupVideoState[] = ["sending", "sent", "waiting", "failed", "unknown", "skipped", "expired"];
const REASONS: readonly SetupVideoReason[] = [
  "outside_window",
  "gated",
  "no_messenger_chat",
  "already_sent_to_chat",
  "sent_by_hand",
  "meta_error",
  "network",
  "text_failed",
];

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const isoOrNull = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);

/** A stored record, or null when the row can't be read as one (never guessed into a state that sends). */
export function readSetupVideoRecord(value: unknown): SetupVideoRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const orderId = str(v.orderId);
  const deliveredAt = isoOrNull(v.deliveredAt);
  const createdAt = isoOrNull(v.createdAt);
  if (!orderId || !deliveredAt || !createdAt) return null;
  if (!STATES.includes(v.state as SetupVideoState)) return null;
  if (typeof v.orderNumber !== "number" || !Number.isSafeInteger(v.orderNumber)) return null;
  return {
    orderId,
    orderNumber: v.orderNumber,
    state: v.state as SetupVideoState,
    reason: REASONS.includes(v.reason as SetupVideoReason) ? (v.reason as SetupVideoReason) : null,
    trigger: v.trigger === "marked_delivered" ? "marked_delivered" : "westore",
    deliveredAt,
    conversationId: str(v.conversationId),
    attempts: typeof v.attempts === "number" && Number.isSafeInteger(v.attempts) && v.attempts >= 0 ? v.attempts : 0,
    lastAttemptAt: isoOrNull(v.lastAttemptAt),
    waitingSince: isoOrNull(v.waitingSince),
    videoMid: str(v.videoMid),
    textMid: str(v.textMid),
    error: str(v.error),
    createdAt,
    updatedAt: isoOrNull(v.updatedAt) ?? createdAt,
  };
}

/** What the owner sees: a send that never finished reads as unknown, not as still sending. */
export function shownState(record: Pick<SetupVideoRecord, "state" | "lastAttemptAt" | "updatedAt">, now: Date): SetupVideoState {
  if (record.state !== "sending") return record.state;
  const since = Date.parse(record.lastAttemptAt ?? record.updatedAt);
  return now.getTime() - since >= SENDING_STALE_MS ? "unknown" : "sending";
}

/** An order line as stored: a kit carries its parts in bundleContents (booking-time copy). */
export type OrderLine = { productId: string; bundleContents: unknown };

/** A message of the chat as Graph returns it with `from,created_time,attachments{mime_type,video_data}`. */
export type GraphChatMessage = {
  from?: { id?: string };
  created_time?: string;
  attachments?: { data?: { mime_type?: string; video_data?: unknown }[] };
};

/** The Page sent a video in this chat at or after `since`: the setup video, sent by hand before this existed. */
export function pageSentVideo(messages: readonly GraphChatMessage[], pageId: string, since: Date): boolean {
  return messages.some(
    (m) =>
      m.from?.id === pageId &&
      Date.parse(m.created_time ?? "") >= since.getTime() &&
      (m.attachments?.data ?? []).some((a) => (a.mime_type ?? "").startsWith("video/") || a.video_data != null),
  );
}

/** One of the cameras, bought on its own or inside a kit. */
export function hasSetupVideoCamera(lines: readonly OrderLine[], cameraIds: ReadonlySet<string>): boolean {
  return lines.some((line) => {
    if (cameraIds.has(line.productId)) return true;
    if (!Array.isArray(line.bundleContents)) return false;
    return line.bundleContents.some(
      (part) => !!part && typeof part === "object" && cameraIds.has(String((part as Record<string, unknown>).productId ?? "")),
    );
  });
}

export type DeliverySignal = {
  orderStatus: string;
  orderDeliveredAt: Date | null;
  /** The order's shipment that Westore reports, if any. */
  shipment: { westoreStatusId: number | null; state: string; westoreStatusAt: Date | null } | null;
};

/**
 * Whether the buyer has the camera, and since when. Westore's "დასრულებული" counts while the
 * order is pending (the sync may not be allowed to move it) or delivered; a cancelled or lost
 * order never gets a video, whatever Westore says. Westore's time wins: it is the parcel's own.
 */
export function deliveryOf(signal: DeliverySignal, now: Date): { trigger: SetupVideoTrigger; at: Date } | null {
  const { shipment } = signal;
  const open = signal.orderStatus === "pending" || signal.orderStatus === "delivered";
  if (open && shipment && shipment.westoreStatusId === 6 && (shipment.state === "sent" || shipment.state === "delivered")) {
    const at = shipment.westoreStatusAt ?? signal.orderDeliveredAt ?? now;
    return { trigger: "westore", at: at.getTime() > now.getTime() ? now : at };
  }
  if (signal.orderStatus === "delivered" && signal.orderDeliveredAt) {
    const at = signal.orderDeliveredAt;
    return { trigger: "marked_delivered", at: at.getTime() > now.getTime() ? now : at };
  }
  return null;
}

export function isFreshDelivery(at: Date, now: Date): boolean {
  return now.getTime() - at.getTime() <= FRESH_DELIVERY_MS;
}

export type ThreadTail = {
  newestCustomerAt: Date | null;
  /** The bot has claimed the newest customer message (a bot_reply_attempt row exists). */
  newestCustomerClaimed: boolean;
  newestPageAt: Date | null;
};

/**
 * Whether a page message may go in now. The bot's reply queue reads a page message newer than
 * the customer's as "already answered" (lib/bot/replyQueue.ts selectBurst), so a video landing
 * between the customer's message and the bot's claim would silence the bot. Safe once the
 * message is answered or claimed, or after a quarter of an hour (the bot answers in under a minute).
 */
export function threadSettled(tail: ThreadTail, now: Date): boolean {
  const { newestCustomerAt } = tail;
  if (!newestCustomerAt) return true;
  if (tail.newestPageAt && tail.newestPageAt.getTime() > newestCustomerAt.getTime()) return true;
  if (tail.newestCustomerClaimed) return true;
  return now.getTime() - newestCustomerAt.getTime() >= QUIET_BEFORE_SEND_MS;
}

/** A waiting video is tried again only after the customer wrote since Meta last said no. */
export function retryDue(record: Pick<SetupVideoRecord, "state" | "waitingSince" | "attempts">, newestCustomerAt: Date | null): boolean {
  if (record.state !== "waiting" || !newestCustomerAt || record.attempts >= MAX_ATTEMPTS) return false;
  const since = record.waitingSince ? Date.parse(record.waitingSince) : Number.NEGATIVE_INFINITY;
  return newestCustomerAt.getTime() > since;
}

export function isExpired(record: Pick<SetupVideoRecord, "state" | "deliveredAt">, now: Date): boolean {
  return record.state === "waiting" && now.getTime() - Date.parse(record.deliveredAt) > GIVE_UP_AFTER_MS;
}

/** Meta's answer to a failed send, as a record state. Only an answer with a code proves nothing was delivered. */
export function classifySendError(err: { code?: number; subcode?: number } | null): {
  state: "waiting" | "failed" | "unknown";
  reason: SetupVideoReason;
} {
  if (!err || typeof err.code !== "number") return { state: "unknown", reason: "network" };
  if (err.code === 10 && err.subcode === 2018278) return { state: "waiting", reason: "outside_window" };
  if (err.code === 10) return { state: "waiting", reason: "gated" };
  return { state: "failed", reason: "meta_error" };
}
