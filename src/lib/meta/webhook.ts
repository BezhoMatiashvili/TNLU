import { createHmac } from "node:crypto";
import { safeCompare } from "@/lib/auth/timingSafeEqual";

/**
 * Verifies Meta's `X-Hub-Signature-256` header: HMAC-SHA256 of the exact raw request
 * body, keyed with the app secret, hex-encoded and prefixed "sha256=". Must run against
 * the raw body text — re-serializing the parsed JSON can byte-for-byte differ from what
 * Meta signed (key order, whitespace) and would make every request look tampered with.
 */
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | null, appSecret: string): boolean {
  if (!signatureHeader) return false;
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return safeCompare(expected, signatureHeader);
}

/** A photo, voice note, video, file, location or shared link arrives as an attachment, with no text. */
export type MessengerAttachment = {
  type?: string;
  title?: string;
  payload?: { url?: string; title?: string; sticker_id?: number | string | null } | null;
};

/**
 * One `messaging` event. A message the Page itself sent comes back as an echo (is_echo) once an
 * app is subscribed to `message_echoes`: there the SENDER is the Page and the recipient the
 * customer, `app_id` says which app sent it (ours, the Page inbox, a Meta automation) and
 * `metadata` is whatever the sender attached to the Send API call.
 */
export type MessengerEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    /** Meta documents a number; kept loose because app ids exceed what some JSON readers keep exact. */
    app_id?: number | string;
    metadata?: string;
    attachments?: MessengerAttachment[];
  };
};

export type FeedChangeValue = {
  item?: string;
  verb?: string;
  comment_id?: string;
  post_id?: string;
  parent_id?: string;
  message?: string;
  created_time?: number | string;
  from?: { id?: string; name?: string };
};

export type WebhookEntry = {
  id?: string;
  messaging?: MessengerEvent[];
  changes?: { field?: string; value?: FeedChangeValue }[];
};

export type WebhookPayload = {
  object?: string;
  entry?: WebhookEntry[];
};

/**
 * `created_time` on a `feed` change arrives as a Unix-seconds integer in the live
 * webhook payload — unlike the ISO-8601 string the same field name comes back as from
 * a Graph API GET read (see commentsSync.ts). Accepts either shape defensively rather
 * than assume one, since getting this wrong silently mis-dates every webhook-sourced
 * comment instead of failing loudly.
 */
export function parseCreatedTime(value: number | string | undefined): Date {
  if (typeof value === "number") return new Date(value * 1000);
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}
