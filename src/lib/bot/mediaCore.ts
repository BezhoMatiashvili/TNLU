import { normalizeGeorgianMobile } from "@/lib/westore/core/phone";

/**
 * The pure half of photo and voice understanding (the IO half is media.ts, the provider calls
 * mediaModels.ts): what an attachment is, whether it may be understood, what the model's answer
 * is allowed to become, and how a message with media reads to the bot.
 *
 * Why this exists: a customer who sent a voice note or a photo got "please write it as text"
 * (2–3 such messages a day; on 6 Nov one customer sent three voice notes and a photo in a row).
 *
 * Everything a model produced from a customer's file is untrusted text. It reaches the bot's
 * prompt only through fenceUntrusted and the fixed Georgian notes in renderMessage, and a reply
 * that repeats one of those notes is caught by mentionsMediaNote.
 */

/** The fields a thread read must ask Graph for, or its messages carry no attachments to capture. */
export const THREAD_MEDIA_FIELDS =
  "from,message,created_time,sticker,attachments.limit(5){id,mime_type,name,size,file_url,image_data,video_data}";

export type MediaKind = "image" | "audio" | "video" | "file" | "sticker" | "other";
export type MediaStatus = "pending" | "done" | "failed" | "skipped";

/**
 * Why a row is skipped or failed. `skipped` means "as if this feature did not exist for the
 * attachment" (the bot behaves exactly as before); `failed` means understanding was tried and the
 * bot may say the content could not be read.
 */
export type MediaReason =
  | "sticker"
  | "unsupported_kind"
  | "old"
  | "over_limit"
  | "budget"
  | "own_send"
  | "disabled"
  | "no_attachment"
  | "too_large"
  | "too_long"
  | "expired_url"
  | "download_failed"
  | "model_failed"
  | "not_heard"
  | "no_speech"
  | "refused"
  | "stale"
  | "discovery_failed";

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * How long one understanding attempt may take, and so how long a burst waits on it. A reply is
 * worth more late than never, but a customer who sent a voice note must not wait on a provider
 * that stalled: past this the row is retried once, then given up and the bot asks for text.
 *
 * This is the limit of a ROW, not of the customer's wait: against a provider that hangs two attempts
 * take twice this, and several rows in turn more. How long a burst is held back for its media is
 * bounded on its own, and tighter, by MEDIA_HOLD_MAX_MS in lib/bot/replyQueue.ts (25 s). Do not shorten
 * this to shorten that: every limit inside an attempt (the download, the model) is a share of it, and at
 * 10 s an ordinary 8 s transcription fails twice. The one waiter that must outlast a row is the detached sale
 * safety net after an owner's answer (NET_MEDIA_WAIT_MS there, two attempts of two rows' worth): it holds no
 * customer, so it is bounded by this number and not by the hold.
 */
export const MEDIA_WAIT_MS = positiveNumber(process.env.BOT_MEDIA_WAIT_MS, 30_000);

/**
 * A message that has no text at all (the conversations sync stores a photo or voice note that
 * way) is answered from its media only while it is this young. Without the bound the first sweep
 * after a deploy would answer day-old photos, and an old photo would become a burst's first
 * message and trip the 45 s hard cap at once.
 */
export const MEDIA_ANSWER_MAX_AGE_MS = positiveNumber(process.env.BOT_MEDIA_ANSWER_MAX_AGE_MS, 30 * 60_000);

/** An album is 4 photos understood and the rest left alone: 30 photos would be 30 model calls and ~18k characters. */
export const MAX_UNDERSTOOD_PER_MESSAGE = 4;
/** Per chat, per hour. The first thread read of a chat sees ~15 old attachments at once. */
export const MAX_PER_CONVERSATION_HOUR = 12;
/** Nothing older is understood: the bot never answers a message older than a day either. */
export const CAPTURE_MAX_AGE_MS = 24 * 60 * 60_000;
export const MAX_ATTEMPTS = 2;
export const DEFAULT_DAILY_USD = 1;
/** A captured row's own job starts within milliseconds; only one still untouched after this is kicked by the gate. */
export const KICK_AFTER_MS = 2_000;
/** How soon the gate looks again after asking for a kick or an expiry. */
export const GATE_RECHECK_MS = 1_000;

export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const AUDIO_MAX_BYTES = 4 * 1024 * 1024;
export const AUDIO_MAX_SECONDS = 180;

export const TRANSCRIPT_MAX_CHARS = 1_500;
export const DESCRIPTION_MAX_CHARS = 500;
export const VISIBLE_TEXT_MAX_LINES = 12;
export const VISIBLE_TEXT_LINE_CHARS = 120;
const BRAND_MAX_CHARS = 80;
const LINK_TITLE_MAX_CHARS = 200;

// ─── What a message carried ──────────────────────────────────────────────────────────────

/** A Messenger webhook attachment, as far as this module reads it. */
export type WebhookAttachment = {
  type?: string | null;
  title?: string | null;
  payload?: { url?: string | null; sticker_id?: number | string | null; title?: string | null } | null;
};

/**
 * A Messenger webhook messaging event, as far as this module reads it. Structural on purpose:
 * the event type in lib/meta/webhook.ts is assignable to it, and this module depends on nothing
 * that changes with the reply path.
 */
export type WebhookMediaEvent = {
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string | null;
    is_echo?: boolean;
    sticker_id?: number | string | null;
    attachments?: WebhookAttachment[] | null;
  } | null;
};

export type GraphThreadAttachment = {
  id?: string;
  mime_type?: string | null;
  name?: string | null;
  size?: number | null;
  file_url?: string | null;
  image_data?: { url?: string | null; preview_url?: string | null; render_as_sticker?: boolean | null } | null;
  video_data?: { url?: string | null; length?: number | null } | null;
};

/** One message of a Graph thread read made with THREAD_MEDIA_FIELDS. */
export type GraphThreadMessage = {
  id: string;
  from?: { id?: string; name?: string } | null;
  message?: string | null;
  created_time?: string;
  sticker?: string | null;
  attachments?: { data?: GraphThreadAttachment[] | null } | null;
};

export type FoundAttachment = {
  /** Index in the message's own attachment list: with messageId, the row's identity. */
  position: number;
  kind: MediaKind;
  mimeType: string | null;
  /** Signed CDN URL, kept only for the kinds that are downloaded. A bearer link: never logged. */
  url: string | null;
  name: string | null;
  sizeBytes: number | null;
};

const WEBHOOK_KINDS: Readonly<Record<string, MediaKind>> = { image: "image", audio: "audio", video: "video", file: "file" };

function cleanUrl(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * The attachments of a webhook event. A sticker is an `image` with a sticker_id (the thumbs-up
 * "like" among them): it closes a conversation rather than asks anything, so it must never be
 * described. A location, a shared link or a template is `other`.
 */
export function attachmentsFromWebhook(event: WebhookMediaEvent): FoundAttachment[] {
  const message = event.message;
  const list = Array.isArray(message?.attachments) ? message.attachments : [];
  const messageIsSticker = message?.sticker_id != null;
  const found: FoundAttachment[] = [];
  list.forEach((attachment, position) => {
    if (!attachment || typeof attachment !== "object") return;
    const type = typeof attachment.type === "string" ? attachment.type : "";
    const sticker = attachment.payload?.sticker_id != null || (messageIsSticker && type === "image");
    const kind: MediaKind = sticker ? "sticker" : (WEBHOOK_KINDS[type] ?? "other");
    const downloadable = kind === "image" || kind === "audio";
    found.push({ position, kind, mimeType: null, url: downloadable ? cleanUrl(attachment.payload?.url) : null, name: null, sizeBytes: null });
  });
  return found;
}

/**
 * The attachments of a Graph thread message. Read from a real chat on 6 Nov: a voice note is
 * `mime_type audio/mpeg`, `name audioclip-<ts>-<ms>.mp4` with a `file_url`; a photo has
 * `image_data.url`; a sticker has `image_data.render_as_sticker` or the message's own `sticker`.
 * The name test comes before the video test because a voice clip is an .mp4.
 */
export function attachmentsFromGraph(message: GraphThreadMessage): FoundAttachment[] {
  const list = Array.isArray(message.attachments?.data) ? message.attachments.data : [];
  const messageIsSticker = typeof message.sticker === "string" && message.sticker.trim().length > 0;
  const found: FoundAttachment[] = [];
  list.forEach((attachment, position) => {
    if (!attachment || typeof attachment !== "object") return;
    const mimeType = typeof attachment.mime_type === "string" && attachment.mime_type.trim() ? attachment.mime_type.trim().toLowerCase() : null;
    const name = typeof attachment.name === "string" && attachment.name.trim() ? attachment.name.trim() : null;
    const isImage = attachment.image_data != null || Boolean(mimeType?.startsWith("image/"));
    let kind: MediaKind;
    let url: string | null = null;
    if (attachment.image_data?.render_as_sticker === true || (messageIsSticker && isImage)) {
      kind = "sticker";
    } else if (isImage) {
      kind = "image";
      url = cleanUrl(attachment.image_data?.url) ?? cleanUrl(attachment.file_url);
    } else if (Boolean(mimeType?.startsWith("audio/")) || (name !== null && /^audioclip-/i.test(name))) {
      kind = "audio";
      url = cleanUrl(attachment.file_url);
    } else if (attachment.video_data != null || Boolean(mimeType?.startsWith("video/"))) {
      kind = "video";
    } else {
      kind = "file";
    }
    const sizeBytes = typeof attachment.size === "number" && Number.isFinite(attachment.size) ? attachment.size : null;
    found.push({ position, kind, mimeType, url, name, sizeBytes });
  });
  // Graph can show a sticker as the `sticker` url alone, with no attachment entry to hang it on.
  if (found.length === 0 && messageIsSticker) {
    found.push({ position: 0, kind: "sticker", mimeType: null, url: null, name: null, sizeBytes: null });
  }
  return found;
}

// ─── What may be understood ──────────────────────────────────────────────────────────────

export type PlannedRow = {
  position: number;
  kind: MediaKind;
  mimeType: string | null;
  status: "pending" | "skipped";
  reason: MediaReason | null;
  /** Kept only on a row that will be downloaded. */
  sourceUrl: string | null;
};

export type CaptureContext = {
  messageAgeMs: number;
  /** Photos and voice notes of this chat that went to understanding in the last hour. */
  conversationLastHour: number;
  /** What understanding cost in the last 24 hours, all chats. */
  spentTodayUsd: number;
  dailyBudgetUsd?: number;
  /**
   * The BOT_MEDIA_IMAGES / BOT_MEDIA_VOICE switches (lib/bot/media.ts mediaEnabled, both off unless
   * set). A pure caller that passes nothing gets both kinds, so a test of the limits needs no setup.
   */
  enabled?: { image: boolean; audio: boolean };
};

/**
 * One row per attachment, deciding now what will never be understood, so every limit is a row
 * with its reason instead of a silent omission. Order matters: a sticker or a video is never
 * "over the limit", and an old photo is `old` whatever the budget says.
 */
export function planCapture(found: readonly FoundAttachment[], ctx: CaptureContext): PlannedRow[] {
  const budget = ctx.dailyBudgetUsd ?? DEFAULT_DAILY_USD;
  let understood = 0;
  return [...found]
    .sort((a, b) => a.position - b.position)
    .map((attachment): PlannedRow => {
      const base = { position: attachment.position, kind: attachment.kind, mimeType: attachment.mimeType };
      const skip = (reason: MediaReason): PlannedRow => ({ ...base, status: "skipped", reason, sourceUrl: null });
      if (attachment.kind === "sticker") return skip("sticker");
      if (attachment.kind !== "image" && attachment.kind !== "audio") return skip("unsupported_kind");
      if (ctx.enabled && !ctx.enabled[attachment.kind]) return skip("disabled");
      if (ctx.messageAgeMs > CAPTURE_MAX_AGE_MS) return skip("old");
      if (understood >= MAX_UNDERSTOOD_PER_MESSAGE) return skip("over_limit");
      if (ctx.conversationLastHour + understood >= MAX_PER_CONVERSATION_HOUR) return skip("over_limit");
      if (ctx.spentTodayUsd >= budget) return skip("budget");
      understood += 1;
      return { ...base, status: "pending", reason: null, sourceUrl: attachment.url };
    });
}

/**
 * Whether a URL may be downloaded as customer media: https, a Meta CDN host, the default port,
 * no credentials. The URL comes from a webhook payload or a Graph reply and is fetched by the
 * server, so anything else is a request to an address somebody else chose.
 */
export function isAllowedMediaUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase();
  return host === "fbcdn.net" || host.endsWith(".fbcdn.net") || host === "fbsbx.com" || host.endsWith(".fbsbx.com");
}

// ─── What the bytes are ──────────────────────────────────────────────────────────────────

export type SniffedType = "jpeg" | "png" | "gif" | "webp" | "mp4" | "mp3" | "ogg" | "wav" | "aac" | "html" | "unknown";

function ascii(bytes: Uint8Array, at: number, length: number): string {
  if (at < 0 || at + length > bytes.length) return "";
  let out = "";
  for (let i = at; i < at + length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

/** HEIC and AVIF stills share the MP4 container; they are pictures, never a voice clip. */
const STILL_IMAGE_BRANDS: ReadonlySet<string> = new Set(["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1"]);

/**
 * What a downloaded file really is, from its first bytes. The declared type cannot be trusted
 * (Graph calls a voice clip audio/mpeg and names it .mp4), and an expired signed URL answers with
 * an HTML page that would otherwise be sent to a model as "audio".
 */
export function sniffMedia(bytes: Uint8Array): SniffedType {
  if (bytes.length < 4) return "unknown";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  const head6 = ascii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "gif";
  const head4 = ascii(bytes, 0, 4);
  if (head4 === "RIFF") {
    const form = ascii(bytes, 8, 4);
    if (form === "WEBP") return "webp";
    if (form === "WAVE") return "wav";
    return "unknown";
  }
  const boxType = ascii(bytes, 4, 4);
  if (boxType === "ftyp") return STILL_IMAGE_BRANDS.has(ascii(bytes, 8, 4)) ? "unknown" : "mp4";
  if (boxType === "styp") return "mp4";
  if (head4 === "OggS") return "ogg";
  if (head4 === "ADIF") return "aac";
  if (ascii(bytes, 0, 3) === "ID3") return "mp3";
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    const layer = (bytes[1]! >> 1) & 0x03;
    // Layer bits 00 are ADTS (raw AAC); an MPEG audio frame has a real layer and a non-reserved version.
    if ((bytes[1]! & 0xf0) === 0xf0 && layer === 0) return "aac";
    if (layer !== 0 && ((bytes[1]! >> 3) & 0x03) !== 0x01) return "mp3";
  }
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < bytes.length && at < 512 && (bytes[at] === 0x20 || bytes[at] === 0x09 || bytes[at] === 0x0a || bytes[at] === 0x0d)) at += 1;
  if (bytes[at] === 0x3c /* < */) {
    const next = bytes[at + 1];
    const isLetter = next !== undefined && ((next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a));
    if (isLetter || next === 0x21 /* ! */ || next === 0x3f /* ? */) return "html";
  }
  return "unknown";
}

type Box = { type: string; body: number; end: number };

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
}

function u64(bytes: Uint8Array, at: number): number {
  return u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);
}

/** The boxes laid end to end in [from, to). Stops at the first malformed one instead of reading outside the file. */
function boxesIn(bytes: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to && out.length < 4_096) {
    let size = u32(bytes, at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = u64(bytes, at + 8);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) break;
    out.push({ type: ascii(bytes, at + 4, 4), body: at + header, end: at + size });
    at += size;
  }
  return out;
}

function childBox(bytes: Uint8Array, parent: Box | undefined, type: string): Box | undefined {
  return parent ? boxesIn(bytes, parent.body, parent.end).find((box) => box.type === type) : undefined;
}

/** mvhd and mdhd share a layout: version, flags, two dates, a timescale and a duration in its units (0 = not stated). */
function timing(bytes: Uint8Array, box: Box | undefined): { timescale: number; duration: number } | null {
  if (!box || box.body + 4 > box.end) return null;
  const wide = bytes[box.body] === 1;
  const at = box.body + 4 + (wide ? 16 : 8);
  if (at + (wide ? 12 : 8) > box.end) return null;
  const timescale = u32(bytes, at);
  const duration = wide ? u64(bytes, at + 4) : u32(bytes, at + 4);
  const unknown = wide ? duration >= 2 ** 63 : duration === 0xffffffff;
  return timescale === 0 ? null : { timescale, duration: unknown ? 0 : duration };
}

/**
 * The length of a fragmented MP4, whose headers state no duration: the sample durations of every
 * fragment of the first track, summed. A recorder that writes while it records produces this
 * layout.
 */
function fragmentSeconds(bytes: Uint8Array, top: Box[], moov: Box): number | null {
  const trak = boxesIn(bytes, moov.body, moov.end).find((box) => box.type === "trak");
  const timescale = timing(bytes, childBox(bytes, childBox(bytes, trak, "mdia"), "mdhd"))?.timescale;
  if (!timescale) return null;
  const trex = childBox(bytes, childBox(bytes, moov, "mvex"), "trex");
  const movieDefault = trex && trex.body + 16 <= trex.end ? u32(bytes, trex.body + 12) : 0;
  let total = 0;
  for (const moof of top.filter((box) => box.type === "moof")) {
    for (const traf of boxesIn(bytes, moof.body, moof.end).filter((box) => box.type === "traf")) {
      let fallback = movieDefault;
      for (const box of boxesIn(bytes, traf.body, traf.end)) {
        const flags = u32(bytes, box.body) & 0xffffff;
        if (box.type === "tfhd" && flags & 0x08) {
          // After version/flags and the track id: an optional data offset and description index come first.
          fallback = u32(bytes, box.body + 8 + (flags & 0x01 ? 8 : 0) + (flags & 0x02 ? 4 : 0));
        } else if (box.type === "trun") {
          const count = u32(bytes, box.body + 4);
          if (!(flags & 0x100)) {
            total += count * fallback;
            continue;
          }
          const stride = 4 + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
          const first = box.body + 8 + (flags & 0x01 ? 4 : 0) + (flags & 0x04 ? 4 : 0);
          if (first + count * stride > box.end) return null;
          for (let i = 0; i < count; i++) total += u32(bytes, first + i * stride);
        }
      }
    }
  }
  return total > 0 ? total / timescale : null;
}

/**
 * The length of an MP4 (a Messenger voice clip is AAC in MP4), read from its headers; null when
 * the file says nothing usable. Used to refuse a very long clip before paying a model for it and
 * to judge whether a transcript has more words than could have been spoken.
 */
export function mp4DurationSeconds(bytes: Uint8Array): number | null {
  try {
    const top = boxesIn(bytes, 0, bytes.length);
    const moov = top.find((box) => box.type === "moov");
    if (!moov) return null;
    const movie = timing(bytes, childBox(bytes, moov, "mvhd"));
    if (movie && movie.duration > 0) return movie.duration / movie.timescale;
    for (const trak of boxesIn(bytes, moov.body, moov.end).filter((box) => box.type === "trak")) {
      const track = timing(bytes, childBox(bytes, childBox(bytes, trak, "mdia"), "mdhd"));
      if (track && track.duration > 0) return track.duration / track.timescale;
    }
    return fragmentSeconds(bytes, top, moov);
  } catch {
    return null;
  }
}

/** The sample rates an ADTS header can name, by index. */
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

type AacConfig = { objectType: number; rateIndex: number; channels: number };

/** objectType, sample-rate index and channel layout from an MPEG-4 AudioSpecificConfig. */
function parseAudioSpecificConfig(bytes: Uint8Array, from: number, to: number): AacConfig | null {
  let bit = from * 8;
  const limit = to * 8;
  const read = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (bit >= limit) throw new RangeError("AudioSpecificConfig ended early");
      value = value * 2 + ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
      bit += 1;
    }
    return value;
  };
  const readObjectType = () => {
    const type = read(5);
    return type === 31 ? 32 + read(6) : type;
  };
  const readRateIndex = () => {
    const index = read(4);
    return index === 15 ? ADTS_SAMPLE_RATES.indexOf(read(24)) : index;
  };
  try {
    let objectType = readObjectType();
    const rateIndex = readRateIndex();
    const channels = read(4);
    // HE-AAC signalled explicitly: the core stream is the object type named after the extension rate.
    if (objectType === 5 || objectType === 29) {
      readRateIndex();
      objectType = readObjectType();
    }
    if (objectType < 1 || objectType > 4 || rateIndex < 0 || rateIndex >= ADTS_SAMPLE_RATES.length || channels < 1 || channels > 7) return null;
    return { objectType, rateIndex, channels };
  } catch {
    return null;
  }
}

/** A descriptor's payload inside an esds box: one tag byte, then a length of up to four 7-bit bytes. */
function descriptor(bytes: Uint8Array, at: number, end: number): { tag: number; body: number; end: number } | null {
  if (at + 2 > end) return null;
  const tag = bytes[at]!;
  let length = 0;
  let cursor = at + 1;
  for (let i = 0; i < 4; i++) {
    if (cursor >= end) return null;
    const byte = bytes[cursor++]!;
    length = (length << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  if (cursor + length > end) return null;
  return { tag, body: cursor, end: cursor + length };
}

function aacConfigFromEsds(bytes: Uint8Array, esds: Box): AacConfig | null {
  const es = descriptor(bytes, esds.body + 4, esds.end);
  if (!es || es.tag !== 0x03 || es.body + 3 > es.end) return null;
  const flags = bytes[es.body + 2]!;
  let at = es.body + 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + (bytes[at] ?? 0);
  if (flags & 0x20) at += 2;
  const decoder = descriptor(bytes, at, es.end);
  // 0x40 is MPEG-4 audio; anything else in an mp4a entry (MP3, say) cannot be written as ADTS.
  if (!decoder || decoder.tag !== 0x04 || decoder.body + 13 > decoder.end || bytes[decoder.body] !== 0x40) return null;
  const specific = descriptor(bytes, decoder.body + 13, decoder.end);
  if (!specific || specific.tag !== 0x05) return null;
  return parseAudioSpecificConfig(bytes, specific.body, specific.end);
}

function findEsds(bytes: Uint8Array, entry: Box): Box | undefined {
  // An mp4a sample entry: 8 bytes of entry header, 20 of sound description (36 for QuickTime v1), then boxes.
  const version = (bytes[entry.body + 8]! << 8) | bytes[entry.body + 9]!;
  const children = boxesIn(bytes, entry.body + 28 + (version === 1 ? 16 : 0), entry.end);
  const direct = children.find((box) => box.type === "esds") ?? childBox(bytes, children.find((box) => box.type === "wave"), "esds");
  if (direct) return direct;
  // Other description layouts (QuickTime v2) put the box at another offset; it is still in the entry.
  for (let at = entry.body + 8; at + 12 <= entry.end; at++) {
    if (ascii(bytes, at + 4, 4) !== "esds") continue;
    const size = u32(bytes, at);
    if (size >= 12 && at + size <= entry.end) return { type: "esds", body: at + 8, end: at + size };
  }
  return undefined;
}

/**
 * Rewraps the AAC frames of an MP4 as an ADTS stream (what `ffmpeg -c copy -f adts` writes), for
 * the case where the transcription endpoint refuses the clip as Messenger sends it. The server
 * has no ffmpeg, and no audio is decoded here: each stored frame gets a 7-byte header. Null when
 * the file is not plain AAC-in-MP4 (fragmented, another codec, a damaged table).
 */
export function mp4ToAdts(bytes: Uint8Array): Uint8Array | null {
  try {
    const moov = boxesIn(bytes, 0, bytes.length).find((box) => box.type === "moov");
    if (!moov) return null;
    for (const trak of boxesIn(bytes, moov.body, moov.end).filter((box) => box.type === "trak")) {
      const mdia = childBox(bytes, trak, "mdia");
      const hdlr = childBox(bytes, mdia, "hdlr");
      if (!hdlr || ascii(bytes, hdlr.body + 8, 4) !== "soun") continue;
      const stbl = childBox(bytes, childBox(bytes, mdia, "minf"), "stbl");
      const stsd = childBox(bytes, stbl, "stsd");
      const stsz = childBox(bytes, stbl, "stsz");
      const stsc = childBox(bytes, stbl, "stsc");
      const offsets = childBox(bytes, stbl, "stco") ?? childBox(bytes, stbl, "co64");
      if (!stsd || !stsz || !stsc || !offsets) return null;

      const entry = boxesIn(bytes, stsd.body + 8, stsd.end)[0];
      if (!entry || entry.type !== "mp4a") return null;
      const esds = findEsds(bytes, entry);
      const config = esds ? aacConfigFromEsds(bytes, esds) : null;
      if (!config) return null;

      const fixedSize = u32(bytes, stsz.body + 4);
      const sampleCount = u32(bytes, stsz.body + 8);
      if (sampleCount === 0 || sampleCount > 2_000_000) return null;
      if (fixedSize === 0 && stsz.body + 12 + sampleCount * 4 > stsz.end) return null;
      const sizeOf = (index: number) => (fixedSize !== 0 ? fixedSize : u32(bytes, stsz.body + 12 + index * 4));

      const runCount = u32(bytes, stsc.body + 4);
      if (runCount === 0 || stsc.body + 8 + runCount * 12 > stsc.end) return null;
      const wide = offsets.type === "co64";
      const chunkCount = u32(bytes, offsets.body + 4);
      if (offsets.body + 8 + chunkCount * (wide ? 8 : 4) > offsets.end) return null;

      let total = 0;
      for (let i = 0; i < sampleCount; i++) total += sizeOf(i) + 7;
      const out = new Uint8Array(total);
      let written = 0;
      let sample = 0;
      let run = 0;
      for (let chunk = 1; chunk <= chunkCount && sample < sampleCount; chunk++) {
        while (run + 1 < runCount && u32(bytes, stsc.body + 8 + (run + 1) * 12) <= chunk) run += 1;
        const perChunk = u32(bytes, stsc.body + 8 + run * 12 + 4);
        let at = wide ? u64(bytes, offsets.body + 8 + (chunk - 1) * 8) : u32(bytes, offsets.body + 8 + (chunk - 1) * 4);
        for (let i = 0; i < perChunk && sample < sampleCount; i++, sample++) {
          const size = sizeOf(sample);
          const frame = size + 7;
          // 13 bits hold an ADTS frame's length.
          if (size === 0 || frame > 0x1fff || at + size > bytes.length) return null;
          out[written] = 0xff;
          out[written + 1] = 0xf1;
          out[written + 2] = ((config.objectType - 1) << 6) | (config.rateIndex << 2) | (config.channels >> 2);
          out[written + 3] = ((config.channels & 3) << 6) | (frame >> 11);
          out[written + 4] = (frame >> 3) & 0xff;
          out[written + 5] = ((frame & 7) << 5) | 0x1f;
          out[written + 6] = 0xfc;
          out.set(bytes.subarray(at, at + size), written + 7);
          written += frame;
          at += size;
        }
      }
      return sample === sampleCount ? out : null;
    }
    return null;
  } catch {
    return null;
  }
}

// ─── The audio part of a transcription request ───────────────────────────────────────────

/**
 * How a voice clip is handed to the transcription endpoint. Which shape it accepts for a
 * Messenger clip is only known from a live check (scripts/probe-voice-format.ts), and it can
 * differ per upstream provider, so the shape is a setting (BOT_MEDIA_AUDIO_PART), not code.
 */
export type AudioPartSpec = { shape: "input_audio"; format: string } | { shape: "video_url" } | { shape: "adts" };

export const DEFAULT_AUDIO_PART: AudioPartSpec = { shape: "input_audio", format: "m4a" };

/** "input_audio:m4a" | "video_url" | "adts"; anything else is null, so a typo is not silently the default. */
export function parseAudioPartSpec(raw: string | null | undefined): AudioPartSpec | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return DEFAULT_AUDIO_PART;
  if (value === "video_url") return { shape: "video_url" };
  if (value === "adts") return { shape: "adts" };
  const match = /^input_audio:([a-z0-9]{2,8})$/.exec(value);
  return match ? { shape: "input_audio", format: match[1]! } : null;
}

export type AudioContentPart =
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "video_url"; video_url: { url: string } };

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/**
 * The content part for one clip, with a label of what was sent. A clip that is already a format
 * every provider names (mp3, wav, ogg, raw aac) is sent as that; the configured shape applies to
 * the MP4 container, which is the one in doubt. Null when the clip cannot be put in the shape.
 */
export function audioContentPart(bytes: Uint8Array, container: SniffedType, spec: AudioPartSpec): { part: AudioContentPart; sent: string } | null {
  if (container === "mp3" || container === "wav" || container === "ogg" || container === "aac") {
    return { part: { type: "input_audio", input_audio: { data: base64(bytes), format: container } }, sent: `input_audio:${container}` };
  }
  if (container !== "mp4") return null;
  if (spec.shape === "video_url") {
    return { part: { type: "video_url", video_url: { url: `data:video/mp4;base64,${base64(bytes)}` } }, sent: "video_url" };
  }
  if (spec.shape === "adts") {
    const adts = mp4ToAdts(bytes);
    return adts ? { part: { type: "input_audio", input_audio: { data: base64(adts), format: "aac" } }, sent: "adts" } : null;
  }
  return { part: { type: "input_audio", input_audio: { data: base64(bytes), format: spec.format } }, sent: `input_audio:${spec.format}` };
}

// ─── What a model said, and how much of it is kept ───────────────────────────────────────

export const IMAGE_CATEGORIES = ["product", "packaging_or_label", "screenshot", "installation_site", "document", "id_or_payment", "people", "other"] as const;
export type ImageCategory = (typeof IMAGE_CATEGORIES)[number];

/** The describer's answer. */
export type ImageReading = {
  category: ImageCategory;
  /** A short factual description in Georgian. */
  description: string;
  /** Text legible in the photo, copied exactly, one item per line or label. */
  visibleText: string[];
  /** A brand or model name only when it is printed legibly in the photo. */
  brandOrModelRead: string | null;
  /** An identity document, a bank card, or account/payment details. */
  sensitive: boolean;
};

export type SpeechQuality = "none" | "unclear" | "clear";

/** The transcriber's answer. */
export type VoiceReading = {
  /** Word for word, in the language and script spoken. */
  transcript: string;
  speech: SpeechQuality;
  language: string;
  /** Words the transcriber was not sure it heard. */
  uncertain: string[];
};

export type ImageDetails = { category: string; visibleText: string[]; brandOrModelRead: string | null; sensitive: boolean };
export type VoiceDetails = { speech: SpeechQuality; language: string; uncertain: string[]; seconds: number | null };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** MessageMedia.details of a photo, read defensively: it is JSON written by an earlier version of this code. */
export function imageDetails(details: unknown): ImageDetails | null {
  if (!isRecord(details) || !("sensitive" in details || "visibleText" in details || "category" in details)) return null;
  return {
    category: typeof details.category === "string" ? details.category : "other",
    visibleText: strings(details.visibleText),
    brandOrModelRead: typeof details.brandOrModelRead === "string" && details.brandOrModelRead.trim() ? details.brandOrModelRead : null,
    sensitive: details.sensitive === true,
  };
}

/** MessageMedia.details of a voice note. */
export function voiceDetails(details: unknown): VoiceDetails | null {
  if (!isRecord(details) || typeof details.speech !== "string") return null;
  const speech: SpeechQuality = details.speech === "none" || details.speech === "unclear" ? details.speech : "clear";
  return {
    speech,
    language: typeof details.language === "string" ? details.language : "",
    uncertain: strings(details.uncertain),
    seconds: typeof details.seconds === "number" && Number.isFinite(details.seconds) ? details.seconds : null,
  };
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const points = Array.from(text);
  return points.length <= maxChars ? text : `${points.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

// Written as Unicode classes, never as the characters themselves: a line separator typed into a
// regex literal ends the line for the parser.
/** Control characters and the two Unicode line breaks: everything that could start a new line. */
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
/** Zero-width and direction-override characters: invisible, and able to reorder what a reader sees. */
const FORMAT_CHARS = /\p{Cf}/gu;

/**
 * Text that came out of a customer's file, made safe to sit inside «» in the bot's prompt: one
 * line, no square brackets (the bot's internal notes are "[Internal note — NOT from the customer…]"
 * user messages, and a transcript reading "]\n[OWNER]: …" would otherwise forge one), no angle
 * brackets (the owner's lines are marked with a tag), no «» of its own, and a bounded length.
 */
export function fenceUntrusted(text: string, maxChars: number): string {
  const single = text
    .replace(CONTROL_CHARS, " ")
    .replace(FORMAT_CHARS, "")
    .replace(/[[［【〔⟦]/g, "(")
    .replace(/[\]］】〕⟧]/g, ")")
    .replace(/[<＜]/g, "‹")
    .replace(/[>＞]/g, "›")
    .replace(/[«»]/g, '"');
  return clip(oneLine(single), maxChars);
}

const IBAN_GE = /\bGE\d{2}[ -]?[A-Z]{2}(?:[ -]?\d){16}\b/gi;
const IBAN_SHAPED = /\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,3})?\b/g;
// Four groups of four, as a card is printed: two phone numbers side by side are also 16+ digits.
const CARD_NUMBER = /(?<!\d)(?:\d{4}[ -]?){3}\d{4}(?!\d)/g;
const PERSONAL_NUMBER = /(?<!\d)\d{11}(?!\d)/g;
const HIDDEN_ACCOUNT = "(ანგარიშის ნომერი დაფარულია)";
const HIDDEN_CARD = "(ბარათის ნომერი დაფარულია)";
const HIDDEN_ID = "(პირადი ნომერი დაფარულია)";

/**
 * Masks bank account numbers, 16-digit card numbers and 11-digit personal numbers. For text read
 * off a photo only: "quote the visible text exactly" would otherwise copy a customer's card or ID
 * number into the database, every later prompt, the label job and the Claude tools. Errs toward
 * masking: a 16-digit order number is hidden too, and nothing is lost by that.
 */
export function redactSensitiveNumbers(text: string): string {
  return text
    .replace(IBAN_GE, HIDDEN_ACCOUNT)
    .replace(IBAN_SHAPED, (match) => {
      // The shape alone also fits "HD20 WIRELESS CAMERA": an account number is mostly digits.
      const compact = match.replace(/[ -]/g, "");
      const digits = compact.replace(/\D/g, "").length;
      return compact.length >= 15 && digits * 10 >= compact.length * 6 ? HIDDEN_ACCOUNT : match;
    })
    .replace(CARD_NUMBER, HIDDEN_CARD)
    .replace(PERSONAL_NUMBER, HIDDEN_ID);
}

const SENSITIVE_PHOTO_TEXT = "პირადი დოკუმენტი ან გადახდის მონაცემები";
/** What is stored of a description; the prompt takes DESCRIPTION_MAX_CHARS of it. */
const STORED_DESCRIPTION_CHARS = 1_000;
const STORED_TRANSCRIPT_CHARS = 4_000;

/**
 * What is stored of a photo's description. A sensitive photo keeps nothing the model wrote: only
 * the fact that it was one. Otherwise every field is masked for account, card and ID numbers
 * before it is stored, so no later reader has to remember to.
 */
export function settleImage(reading: ImageReading): { text: string; details: ImageDetails } {
  if (reading.sensitive) {
    return { text: SENSITIVE_PHOTO_TEXT, details: { category: "id_or_payment", visibleText: [], brandOrModelRead: null, sensitive: true } };
  }
  const visibleText = reading.visibleText
    .map((line) => clip(oneLine(redactSensitiveNumbers(line)), VISIBLE_TEXT_LINE_CHARS * 2))
    .filter((line) => line.length > 0)
    .slice(0, VISIBLE_TEXT_MAX_LINES);
  const brand = reading.brandOrModelRead ? clip(oneLine(redactSensitiveNumbers(reading.brandOrModelRead)), BRAND_MAX_CHARS) : "";
  return {
    text: clip(oneLine(redactSensitiveNumbers(reading.description)), STORED_DESCRIPTION_CHARS),
    details: { category: reading.category, visibleText, brandOrModelRead: brand || null, sensitive: false },
  };
}

/** A speaker manages 2–3 words a second; twice that, plus a few words of slack for a short clip. */
const MAX_WORDS_PER_SECOND = 5;
const WORD_SLACK = 6;
/** Gemini bills about 25 audio tokens a second: the fallback clock when the file gave no duration. */
const AUDIO_TOKENS_PER_SECOND = 25;

const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function looksLooped(words: string[]): boolean {
  // Digits never count as a loop: a phone number read out can be "9 9 9 9 9 9 9 9".
  const isNumber = (word: string | undefined) => word !== undefined && /^\d+$/.test(word);
  // One word over and over.
  let run = 1;
  for (let i = 1; i < words.length; i++) {
    run = words[i] === words[i - 1] && !isNumber(words[i]) ? run + 1 : 1;
    if (run >= 8) return true;
  }
  // A phrase of 2–10 words said four times running.
  for (let size = 2; size <= 10; size++) {
    let repeats = 1;
    for (let i = size; i + size <= words.length; i += 1) {
      let same = true;
      let spoken = false;
      for (let j = 0; j < size; j++) {
        if (words[i + j] !== words[i - size + j]) {
          same = false;
          break;
        }
        if (!isNumber(words[i + j])) spoken = true;
      }
      if (same && spoken) {
        repeats += 1;
        if (repeats >= 4) return true;
        i += size - 1;
      } else {
        repeats = 1;
      }
    }
  }
  return words.length >= 60 && new Set(words).size * 5 < words.length;
}

/**
 * Whether a transcript can be what was said. A transcriber that never received the audio, or got
 * silence, writes something anyway. The proof it listened is the media tokens the provider billed
 * (the competitor reader guards a video the same way); more words than fit in the clip, or one
 * phrase on a loop, are the other two signs of an invented text.
 */
export function plausibleTranscript(a: {
  transcript: string;
  seconds: number | null;
  audioTokens: number;
  videoTokens: number;
}): { ok: true } | { ok: false; reason: "not_heard" | "too_many_words" | "loop" } {
  const heard = (Number.isFinite(a.audioTokens) ? a.audioTokens : 0) + (Number.isFinite(a.videoTokens) ? a.videoTokens : 0);
  if (!(heard > 0)) return { ok: false, reason: "not_heard" };
  const words = wordsOf(a.transcript);
  if (words.length === 0) return { ok: true };
  const seconds = a.seconds !== null && a.seconds > 0 ? a.seconds : heard / AUDIO_TOKENS_PER_SECOND;
  if (words.length > Math.ceil(seconds * MAX_WORDS_PER_SECOND) + WORD_SLACK) return { ok: false, reason: "too_many_words" };
  if (looksLooped(words)) return { ok: false, reason: "loop" };
  return { ok: true };
}

export type VoiceOutcome =
  | { status: "done"; text: string; details: VoiceDetails }
  | { status: "failed"; reason: "no_speech"; details: VoiceDetails }
  /** The answer cannot be trusted; worth one more try, then the bot asks for text. */
  | { status: "retry"; reason: "not_heard" | "model_failed"; note: string };

/** What is stored of a transcription, after checking that it can be what was said. */
export function settleVoice(reading: VoiceReading, proof: { seconds: number | null; audioTokens: number; videoTokens: number }): VoiceOutcome {
  const transcript = oneLine(reading.transcript.replace(CONTROL_CHARS, " "));
  const verdict = plausibleTranscript({ transcript, ...proof });
  if (!verdict.ok) {
    if (verdict.reason === "not_heard") return { status: "retry", reason: "not_heard", note: "the provider billed no audio tokens: the clip never reached the model" };
    return {
      status: "retry",
      reason: "model_failed",
      note: verdict.reason === "loop" ? "the transcript repeats one phrase on a loop" : "the transcript has more words than fit in the clip",
    };
  }
  const details: VoiceDetails = {
    speech: reading.speech,
    language: clip(oneLine(reading.language), 20),
    uncertain: reading.uncertain.map((span) => clip(oneLine(span), 80)).filter(Boolean).slice(0, 20),
    seconds: proof.seconds !== null && Number.isFinite(proof.seconds) ? Math.round(proof.seconds * 10) / 10 : null,
  };
  if (reading.speech === "none" || transcript.length === 0) return { status: "failed", reason: "no_speech", details: { ...details, speech: "none" } };
  return { status: "done", text: clip(transcript, STORED_TRANSCRIPT_CHARS), details };
}

// ─── How a message with media reads ──────────────────────────────────────────────────────

/** A MessageMedia row, as the gate and the renderer read it. */
export type MediaView = {
  id: string;
  messageId: string;
  position: number;
  kind: string;
  senderType: string;
  status: string;
  reason: string | null;
  text: string | null;
  details: unknown;
  attempts: number;
  startedAt: Date | null;
  createdAt: Date;
};

export type RenderMode = "burst" | "history" | "commitment" | "label";

export type Rendered = {
  /** The message as the reader of this mode should see it; "" when there is nothing to show. */
  text: string;
  /** The sender's own words only, typed or spoken: what the reply language and a photo request are read from. */
  spoken: string;
  /** What the sender typed; "" for a message that only carried attachments. */
  typed: string;
  /** Transcripts of this message's voice notes. */
  voice: string[];
  /** A photo description is part of `text`. */
  hasImage: boolean;
};


const PLACEHOLDER_RE = /^\[მომხმარებელმა (?:გამოგზავნა|გააზიარა)/;
const PLACEHOLDER_KINDS_RE = /^\[მომხმარებელმა გამოგზავნა: ([^;—\]]+)/;
const LINK_SHARE = "მომხმარებელმა გააზიარა ბმული";
const LINK_UNOPENED = "; ბმული არ იხსნება";

/**
 * The titles of the links a stored placeholder mentions ("" for a link without one). A title is
 * the shared page's own text, so it can hold any character; it ends where the placeholder's fixed
 * words resume ("; ბმული არ იხსნება" today, the last " — " in the wording from before 3 Nov).
 */
function linkTitles(stored: string): string[] {
  return stored
    .split(LINK_SHARE)
    .slice(1)
    .map((after) => {
      if (!after.startsWith(": ")) return "";
      const title = after.slice(2);
      const resumes = title.indexOf(LINK_UNOPENED) >= 0 ? title.indexOf(LINK_UNOPENED) : title.lastIndexOf(" — ");
      return resumes >= 0 ? title.slice(0, resumes) : title.replace(/\]\s*$/, "").replace(/;\s*$/, "");
    });
}

/**
 * The text the webhook stores for a customer message that had no text (attachmentPlaceholder in
 * webhookInbox.ts). Recognised by its opening words, because two wordings are in the database:
 * "[მომხმარებელმა გამოგზავნა: ფოტო — ბოტი შინაარსს ვერ ხედავს…]" from before 3 Nov and
 * "[მომხმარებელმა გამოგზავნა: ფოტო; შინაარსი არ ჩანს — სთხოვეთ…]" since.
 */
export function isAttachmentPlaceholder(text: string | null | undefined): boolean {
  return PLACEHOLDER_RE.test((text ?? "").trim());
}

// Worded as webhookInbox.ts words them: a note built here must read like the stored placeholder.
const KIND_LABELS: Readonly<Record<string, string>> = { image: "ფოტო", video: "ვიდეო", audio: "ხმოვანი შეტყობინება", file: "ფაილი" };
const PHOTO_LABEL_KA = "ფოტო";

const VOICE_NOTE = "[ხმოვანი შეტყობინება, ავტომატურად გადაწერილი — შეიძლება შეცდომა ჰქონდეს]";
const VOICE_SILENT_ASK = "[ხმოვანი შეტყობინება; საუბარი არ ისმის — სთხოვეთ, გაიმეოროს ან ტექსტით მოგწეროთ]";
const VOICE_SILENT = "[ხმოვანი შეტყობინება; საუბარი არ ისმის]";
const PHOTO_NOTE_CUSTOMER = "[ფოტო; ავტომატური აღწერა, არა მომხმარებლის სიტყვები]";
const PHOTO_NOTE_PAGE = "[ფოტო; ავტომატური აღწერა, არა გამომგზავნის სიტყვები]";
const PHOTO_TEXT = "ფოტოზე წერია:";
const PHOTO_BRAND = "ფოტოზე წაკითხული ბრენდი ან მოდელი:";
const PHOTO_SENSITIVE = "[ფოტო: პირადი დოკუმენტი ან გადახდის მონაცემები; დეტალები არ იკითხება]";
const CONTENT_UNSEEN_ASK = "შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ";
const CONTENT_UNKNOWN = "შინაარსი უცნობია";

type Piece =
  | { type: "voice"; transcript: string }
  | { type: "silent" }
  | { type: "photo"; description: string; lines: string[]; brand: string | null }
  | { type: "sensitive" }
  /** Understanding was tried and did not work. */
  | { type: "unread"; kind: string }
  /** Never tried, by a limit or a switch: the message reads as it did before this feature. */
  | { type: "ignored"; kind: string };

function pieceOf(row: MediaView): Piece | null {
  if (row.kind !== "image" && row.kind !== "audio" && row.kind !== "video" && row.kind !== "file") return null;
  // The bot's own photo, seen as a Page echo before its row was written: not something a person sent.
  if (row.reason === "own_send") return null;
  if (row.kind === "audio") {
    const silent = row.reason === "no_speech" || (row.status === "done" && (voiceDetails(row.details)?.speech === "none" || !oneLine(row.text ?? "")));
    if (silent) return { type: "silent" };
    if (row.status === "done") return { type: "voice", transcript: clip(oneLine(row.text ?? ""), TRANSCRIPT_MAX_CHARS) };
  }
  if (row.kind === "image" && row.status === "done") {
    const details = imageDetails(row.details);
    if (details?.sensitive) return { type: "sensitive" };
    return { type: "photo", description: row.text ?? "", lines: details?.visibleText ?? [], brand: details?.brandOrModelRead ?? null };
  }
  return row.status === "skipped" ? { type: "ignored", kind: row.kind } : { type: "unread", kind: row.kind };
}

/** "ფოტო ×2, ვიდეო", in the order the kinds first appear. */
function kindList(kinds: string[]): string {
  const counts = new Map<string, number>();
  for (const kind of kinds) {
    const label = KIND_LABELS[kind];
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label)).join(", ");
}

function photoNote(piece: Extract<Piece, { type: "photo" }>, customer: boolean): string {
  const lines = [`${customer ? PHOTO_NOTE_CUSTOMER : PHOTO_NOTE_PAGE}: «${fenceUntrusted(piece.description, DESCRIPTION_MAX_CHARS)}»`];
  const read = piece.lines
    .slice(0, VISIBLE_TEXT_MAX_LINES)
    .map((line) => fenceUntrusted(line, VISIBLE_TEXT_LINE_CHARS))
    .filter(Boolean);
  if (read.length > 0) lines.push(`${PHOTO_TEXT} ${read.map((line) => `«${line}»`).join(" ")}`);
  const brand = piece.brand ? fenceUntrusted(piece.brand, BRAND_MAX_CHARS) : "";
  if (brand) lines.push(`${PHOTO_BRAND} «${brand}»`);
  return lines.join("\n");
}

/** A stored placeholder with its "ask them to write it" instruction taken out, for a message that is no longer the one being answered. */
function withoutInstruction(stored: string): string {
  const parts: string[] = [];
  const kinds = PLACEHOLDER_KINDS_RE.exec(stored)?.[1]?.trim();
  if (kinds) parts.push(`მომხმარებელმა გამოგზავნა: ${kinds}; ${CONTENT_UNKNOWN}`);
  for (const raw of linkTitles(stored)) {
    const title = fenceUntrusted(raw, LINK_TITLE_MAX_CHARS);
    parts.push(`${LINK_SHARE}${title ? `: «${title}»` : ""}; ${CONTENT_UNKNOWN}`);
  }
  return parts.length > 0 ? `[${parts.join("; ")}]` : stored;
}

/** The shared-link part of a stored placeholder, kept when the rest of it is replaced by notes. */
function linkPart(stored: string): string | null {
  const at = stored.indexOf(LINK_SHARE);
  return at < 0 ? null : `[${stored.slice(at).replace(/\]\s*$/, "")}]`;
}

function tagsFor(pieces: Piece[], stored: string, placeholder: boolean): string[] {
  const tags = pieces.map((piece) => {
    if (piece.type === "voice") return `(voice message, auto-transcribed) ${fenceUntrusted(piece.transcript, TRANSCRIPT_MAX_CHARS)}`;
    if (piece.type === "silent") return "[voice message, no speech]";
    if (piece.type === "photo" || piece.type === "sensitive") return "[photo]";
    return piece.kind === "image" ? "[photo]" : piece.kind === "audio" ? "[voice message]" : piece.kind === "video" ? "[video]" : "[file]";
  });
  if (placeholder && stored.includes(LINK_SHARE)) tags.push("[link]");
  if (placeholder && tags.length === 0) {
    // A placeholder from before media rows existed: the same tags the chat-labels transcript uses.
    tags.push(PLACEHOLDER_KINDS_RE.exec(stored)?.[1]?.trim() === PHOTO_LABEL_KA ? "[photo]" : "[attachment]");
  }
  return tags;
}

/**
 * One stored message as a reader should see it.
 *
 *  - `burst`: the customer's message being answered now. With no media rows, or with rows that
 *    were only skipped, it is the stored text byte for byte — the placeholder included, so a
 *    failure here never reads worse than before this feature. A message with no text at all is
 *    shown only while it is young (MEDIA_ANSWER_MAX_AGE_MS) and only when understanding was tried.
 *    Typed text keeps a short note when a photo that came with it could not be read.
 *  - `history`: an earlier message of either side. The "ask them to write it" instruction is
 *    dropped: it was for the turn that answered that message.
 *  - `commitment` and `label`: for the sale safety net and the chat-labels job. A transcript is
 *    marked as machine-written and a photo is only "[photo]": a screenshot that quotes "ვიყიდი"
 *    is not the customer saying it.
 *
 * `messageText` is never rewritten in the database: the placeholder stays there as the fallback
 * and as what every other reader knows.
 */
export function renderMessage(
  row: { senderType: string; messageText: string | null; createdTime: Date },
  media: readonly MediaView[] | undefined,
  mode: RenderMode,
  now: Date = new Date(),
): Rendered {
  const stored = (row.messageText ?? "").trim();
  const placeholder = isAttachmentPlaceholder(stored);
  const typed = placeholder ? "" : stored;
  const customer = row.senderType === "customer";
  const pieces = [...(media ?? [])]
    .sort((a, b) => a.position - b.position)
    .map(pieceOf)
    .filter((piece): piece is Piece => piece !== null);

  // An old message without text is not answered late just because its photo is now readable.
  if (mode === "burst" && stored === "" && now.getTime() - row.createdTime.getTime() > MEDIA_ANSWER_MAX_AGE_MS) {
    return { text: "", spoken: "", typed: "", voice: [], hasImage: false };
  }

  const voice = pieces.filter((piece): piece is Extract<Piece, { type: "voice" }> => piece.type === "voice").map((piece) => piece.transcript);
  const spoken = [typed, ...voice].filter(Boolean).join("\n");
  const hasImage = pieces.some((piece) => piece.type === "photo" || piece.type === "sensitive");
  const done = (text: string): Rendered => ({ text, spoken, typed, voice, hasImage: hasImage && mode !== "commitment" && mode !== "label" });

  if (mode === "commitment" || mode === "label") {
    return done([typed, ...tagsFor(pieces, stored, placeholder)].filter(Boolean).join("\n"));
  }

  const asking = mode === "burst";
  const notes = pieces.flatMap((piece): string[] => {
    if (piece.type === "voice") return [`${VOICE_NOTE}: «${fenceUntrusted(piece.transcript, TRANSCRIPT_MAX_CHARS)}»`];
    if (piece.type === "silent") return [asking ? VOICE_SILENT_ASK : VOICE_SILENT];
    if (piece.type === "photo") return [photoNote(piece, customer)];
    if (piece.type === "sensitive") return [PHOTO_SENSITIVE];
    return [];
  });
  const kindsOf = (...types: Piece["type"][]) =>
    kindList(pieces.flatMap((piece) => ((piece.type === "unread" || piece.type === "ignored") && types.includes(piece.type) ? [piece.kind] : [])));

  if (!customer) {
    // A Page message is never "the customer sent…": what the owner attached becomes a short note.
    const rest = kindsOf("unread", "ignored");
    return done([typed, ...notes, rest ? `[გაგზავნილია: ${rest}; ${CONTENT_UNKNOWN}]` : ""].filter(Boolean).join("\n"));
  }

  if (notes.length === 0) {
    if (placeholder) return done(asking ? stored : withoutInstruction(stored));
    const rest = kindsOf("unread");
    if (!rest) return done(typed);
    if (typed) return done(`${typed}\n[მომხმარებელმა ასევე გამოგზავნა: ${rest}; ${CONTENT_UNKNOWN}]`);
    // No text and nothing readable: the wording the webhook would have stored for it.
    return done(`[მომხმარებელმა გამოგზავნა: ${kindsOf("unread", "ignored")}; ${asking ? CONTENT_UNSEEN_ASK : CONTENT_UNKNOWN}]`);
  }

  // The notes take the placeholder's place, and the placeholder named every attachment: what was
  // not read (a video, the photos past the album limit) is still named, or it would vanish.
  const rest = kindsOf("unread", "ignored");
  const link = placeholder ? linkPart(stored) : null;
  return done(
    [typed, ...notes, rest ? `[მომხმარებელმა ასევე გამოგზავნა: ${rest}; ${CONTENT_UNKNOWN}]` : "", link ? (asking ? link : withoutInstruction(link)) : ""]
      .filter(Boolean)
      .join("\n"),
  );
}

/**
 * The shapes only a note has: its opening bracket and label, its fixed phrases word for word,
 * a quoted payload after a label, and the instructions addressed to the bot ("სთხოვეთ…", ask
 * them…). Deliberately not the notes' plain words: a good reply to an unreadable photo says
 * "ფოტოს შინაარსი არ ჩანს" itself, and rejecting that three times ends in the apology fallback.
 */
const NOTE_ECHO = [
  /\[\s*(?:ხმოვანი შეტყობინება|ფოტო\s*[;:]|გაგზავნილია\s*:)/,
  /მომხმარებელმა (?:ასევე )?(?:გამოგზავნა|გააზიარა)/,
  /ავტომატურად გადაწერილი\s*[—–-]\s*შეიძლება შეცდომა ჰქონდეს/,
  /ავტომატური აღწერა,\s*არა (?:მომხმარებლის|გამომგზავნის) სიტყვები/,
  /ფოტოზე წაკითხული ბრენდი ან მოდელი\s*:/,
  /ფოტოზე წერია\s*:\s*«/,
  /\]\s*:\s*«/,
  /სთხოვეთ, (?:კითხვა ტექსტით მოგწეროთ|გაიმეოროს ან ტექსტით მოგწეროთ|დაწეროს, რა აინტერესებს)/,
];

/**
 * True when a reply repeats one of the notes above. Bracketed labels in the bot's context have
 * been echoed to customers before (the "[photo] …" label, the attachment marker), and these notes
 * are Georgian, so the language check passes them. A reply that trips this is rewritten.
 */
export function mentionsMediaNote(reply: string): boolean {
  return NOTE_ECHO.some((shape) => shape.test(reply));
}

// ─── Readiness ───────────────────────────────────────────────────────────────────────────

export type MediaGateResult =
  | { state: "ready" }
  | {
      state: "wait";
      wakeAt: Date;
      /** messageIds whose understanding job should be started (again). */
      kick: string[];
      /** MessageMedia ids to give up on (failed/stale). */
      expire: string[];
    };

/**
 * Whether a burst may be answered, as far as its media goes. Readiness is decided BEFORE the
 * claim, from rows alone, so no turn ever waits inside its lease and a process that died
 * mid-understanding leaves nothing behind but a row this function reads the same way.
 *
 * A pending row is, in order: just captured (its own job is starting); never started (kick it);
 * running (wait for its deadline); past its deadline with a try left (kick again); or past it
 * with none, or never picked up in a whole deadline (expire). Every branch ends in a terminal
 * row within a bounded time, which is what keeps a broken provider from silencing the bot.
 */
export function mediaGate(
  media: readonly MediaView[],
  now: Date,
  opts: { waitMs?: number; maxAttempts?: number } = {},
): MediaGateResult {
  const waitMs = opts.waitMs ?? MEDIA_WAIT_MS;
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const at = now.getTime();
  const kick = new Set<string>();
  const expire: string[] = [];
  let wake = Infinity;
  let pending = 0;

  for (const row of media) {
    if (row.status !== "pending") continue;
    pending += 1;
    if (row.startedAt === null) {
      const created = row.createdAt.getTime();
      if (row.attempts >= maxAttempts || at >= created + waitMs) {
        expire.push(row.id);
        wake = Math.min(wake, at + GATE_RECHECK_MS);
      } else if (at < created + KICK_AFTER_MS) {
        wake = Math.min(wake, created + KICK_AFTER_MS);
      } else {
        kick.add(row.messageId);
        wake = Math.min(wake, at + GATE_RECHECK_MS);
      }
      continue;
    }
    const deadline = row.startedAt.getTime() + waitMs;
    if (at < deadline) {
      wake = Math.min(wake, deadline);
    } else if (row.attempts < maxAttempts) {
      kick.add(row.messageId);
      wake = Math.min(wake, at + GATE_RECHECK_MS);
    } else {
      expire.push(row.id);
      wake = Math.min(wake, at + GATE_RECHECK_MS);
    }
  }

  if (pending === 0) return { state: "ready" };
  return { state: "wait", wakeAt: new Date(wake), kick: [...kick], expire };
}

// ─── Details that came by voice ──────────────────────────────────────────────────────────

/**
 * Whether a phone number is somewhere in text people typed, however it was spaced or prefixed.
 * A digit heard wrong in a voice note books a courier to nobody, so a number that came only by
 * voice is saved only after it has appeared in writing: typed by the customer, or read back by
 * the Page in an earlier message.
 */
export function phoneSeenInWriting(phone: string | null | undefined, writtenText: string): boolean {
  const mobile = normalizeGeorgianMobile(phone);
  const wanted = mobile ?? (phone ?? "").replace(/\D/g, "");
  if (wanted.length < 6) return false;
  // Runs of digits and number punctuation only: digits on either side of a word are two numbers.
  for (const run of writtenText.split(/[^\d\s().+\-–—\/]+/)) {
    if (run.replace(/\D/g, "").includes(wanted)) return true;
  }
  return false;
}
