import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

/**
 * Database-level proof of what photo and voice understanding guarantees (lib/bot/media.ts), on the
 * throwaway Postgres only. No .env is loaded, so no real Meta, Anthropic or OpenRouter key is in
 * this process; fetch is replaced before anything loads, and any host the fake does not know
 * throws, so nothing leaves the machine.
 *
 * Checked here:
 *   1.  a voice note from the webhook: pending → done, the URL dropped, the transcript rendered
 *   2.  the same event delivered twice at once: one set of rows, one model call
 *   3.  caption + photo, then the sync overwrites the message row: text and media intact
 *   4.  discovery of a message stored with no text; Graph down, hanging, or not showing it
 *   5.  nothing older than a day is understood
 *   6.  a thumbs-up from the webhook and from Graph: one marker row, no model call
 *   7.  a six-photo album: four understood, two over the limit
 *   9.  a model that never answers: failed after the deadline and both attempts
 *   10. a row a dead process left behind: started again, by the gate and by the sweep
 *   11. an expired CDN URL: re-read from Graph once; a second refusal fails the row
 *   12. no audio tokens → not_heard; no speech → the no-speech note
 *   13. an oversized download, a pixel bomb, a long clip, a wrong host, a redirect
 *   14. the owner's voice note (Page side)
 *   15. the bot's own photo, echoed back: never described
 *   16. the hourly limit and the daily budget
 *   17. the voice context the phone gate reads
 *   18. BOT_MEDIA off, and each kind's own switch
 *   plus: refusals, sensitive photos, masking, the OpenRouter photo path, two jobs at a time,
 *   a job that hangs, loaders that never throw, and no signed URL in any log line or row.
 *
 * And what the reply path does with it (lib/bot/replyQueue.ts, webhookInbox.ts, tools.ts,
 * commitmentCheck.ts), every scenario driven through the real claim and never through a turn: the
 * claim waits on the gate and claims with the transcript rendered in; a young blank row is looked up
 * and an old one is not; a thumbs-up is never claimed; a failed voice note is today's placeholder; the
 * owner's transcript is in the history and the claim waits on Page media; a second voice note is not
 * a repeat tap; the character cap counts rendered text; scheduleBurstReply starts what a wait needs
 * and the settled handler looks at the conversation again; the webhook and an echo capture before
 * they store; record_order and the safety net refuse a voice-only phone until it has been read back;
 * with BOT_MEDIA off a claim is exactly what it was.
 *
 * Run it alone: it scans the whole message_media table.
 *
 *   DATABASE_URL=postgresql://postgres:verify@127.0.0.1:55999/tnlu_verify npx tsx scripts/verify-bot-media.ts
 */

const THROWAWAY_DATABASE = "postgresql://postgres:verify@127.0.0.1:55999/tnlu_verify";
const PAGE = "verify-media-page";
const VERSION = "v99.0";
const WAIT_MS = 3_000;
const tag = `verify-media:${randomUUID().slice(0, 8)}`;
/** In every fake CDN URL's query. It must never show up in a log line or in a settled row. */
const SIGNATURE = `SIGNED${randomUUID().replace(/-/g, "")}`;
/** The id of the Page's own app, as the echo handler is told which messages are the bot's. */
const OUR_APP = "900000000000001";
/** An app that is not ours: the Page inbox, as Meta documents its id. */
const INBOX_APP = "263902037430900";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  process.stdout.write(`${ok ? "  ✅" : "  ❌"} ${name}${!ok && detail ? ` — ${detail}` : ""}\n`);
}
function section(title: string) {
  process.stdout.write(`\n${title}\n`);
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ─── captured output ────────────────────────────────────────────────────────────────────────

const logged: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((arg) => (typeof arg === "string" ? arg : arg instanceof Error ? `${arg.message} ${arg.stack ?? ""}` : JSON.stringify(arg))).join(" "));
    if (process.env.VERIFY_VERBOSE) original(...args);
  };
}

// ─── fixtures made in memory ────────────────────────────────────────────────────────────────

/** 0.25 s of 8 kHz AAC in an MP4 (ffmpeg's own output; the same clip mediaCore.test.ts uses). */
const VOICE_CLIP = Buffer.from(
  [
    "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAACcm1kYXTeAgBMYXZjNjIuMjguMTAyAAJwpSfMUqqrfr9Pr73x",
    "dyIkkkkku5dgJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQlKlSvhUeCvXdwZEqWWXE2illllllNyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyygY",
    "GBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGB8A3JzYUBcj3BP5ify0CPLz//z/T/+iXN/XfN/5/PP//PP/6C6D8eOf/+ef/0RK1yn7",
    "98//8+//6NVXt4qCU3kivGlroZCE7hChG8V+7vzL3srXvd7vRjEKKTgiLlIwhBw2AXLhxlJlJiN1FLWorIomoro52XUd7vd6MYit",
    "UGOVJ2WqUhCEYXFhYFwqARneqEhG6nD77i5cYT922qEPGQrOQnltPgFAnbQdoCMAi7/Afh8f/wq6qdf/G5/V/jjjV6XAHIA5AHIP",
    "8Q/xD/EC8QFggggCwALid+yzD0re8P2XlUWBkm6OwD8p5K4H8AS8IgYdO0sAQOtiGiAEtBdBZQBaYu1p6gIBLhsDDIkPALoR/Rlc",
    "f/5nG2oCsAABP5v61EEzuCYptkiHgABJhf3tZjyYGqaexrgAACdT1MSzEEwFwq5Y4jcAAJSHQIbHHkAU+g8usmboW+ItEQAAAMAN",
    "lctbBl0V3jwQX3WhgyJH8wzc579FoCAAAAAY8HdY/y3CBwMNoC+BocH9itwRDQYrEne+YtAXY+gAAAAAA4AAAAMHbW9vdgAAAGxt",
    "dmhkAAAAAAAAAAAAAAAAAAAD6AAAAPoAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAA",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAPoAAAAAAAAA",
    "AAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAA",
    "AAEAAAD6AAAEAAABAAAAAAGpbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAfQAAAC9BVxAAAAAAALWhkbHIAAAAAAAAAAHNvdW4A",
    "AAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAABVG1pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAA",
    "DHVybCAAAAABAAABGHN0YmwAAABqc3RzZAAAAAAAAAABAAAAWm1wNGEAAAAAAAAAAQAAAAAAAAAAAAEAEAAAAAAfQAAAAAAANmVz",
    "ZHMAAAAAA4CAgCUAAQAEgICAF0AVAAAAAAAzFwAAMxcFgICABRWIVuUABoCAgAECAAAAIHN0dHMAAAAAAAAAAgAAAAIAAAQAAAAA",
    "AQAAA9AAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAMAAAABAAAAIHN0c3oAAAAAAAAAAAAAAAMAAADPAAAApAAAAPcAAAAUc3RjbwAA",
    "AAAAAAABAAAALAAAABpzZ3BkAQAAAHJvbGwAAAACAAAAAf//AAAAHHNiZ3AAAAAAcm9sbAAAAAEAAAADAAAAAQAAAGJ1ZHRhAAAA",
    "Wm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABM",
    "YXZmNjIuMTIuMTAy",
  ].join(""),
  "base64",
);

/** The same clip claiming to last 200 s: the movie header's duration is the 4 bytes after its timescale. */
function longClip(): Buffer {
  const clip = Buffer.from(VOICE_CLIP);
  const mvhd = clip.indexOf("mvhd");
  clip.writeUInt32BE(1_000, mvhd + 4 + 12);
  clip.writeUInt32BE(200_000, mvhd + 4 + 16);
  return clip;
}

/** A PNG whose header claims width × height; the pixel data is a few bytes. */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body) >>> 0, 0);
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.alloc(4_096))), chunk("IEND", Buffer.alloc(0))]);
}

// ─── the fake network ───────────────────────────────────────────────────────────────────────

type FileBehaviour =
  | { kind: "bytes"; bytes: Buffer; contentLength?: boolean }
  | { kind: "status"; status: number }
  | { kind: "declared"; bytes: Buffer; declaredLength: number }
  | { kind: "stream"; totalBytes: number }
  | { kind: "redirect" };

/** CDN path → what it answers. */
const files = new Map<string, FileBehaviour>();
/** conversationId → the messages a Graph thread read returns. */
const threads = new Map<string, unknown[]>();
let graphMode: "ok" | "down" | "hang" = "ok";

type ModelReply = (signal: AbortSignal | null | undefined, body: Record<string, unknown>) => Promise<Response> | Response;
let anthropicReply: ModelReply = () => anthropicJson({ category: "product", description: "თეთრი გარე კამერა.", visibleText: [], brandOrModelRead: null, sensitive: false });
let openRouterReply: ModelReply = () => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] });

/** The bot's own model, when a scenario drives a whole turn: what it says next, and what it was asked. */
type BotStep = { text?: string; toolCalls?: { name: string; args: Record<string, unknown> }[] };
let botScript: BotStep[] = [];
const botRequests: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[] }[] = [];
/** The sale safety net's classifier: the verdict it answers with, and the transcripts it was given. */
let classifierVerdict: Record<string, unknown> = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
const classifierTranscripts: string[] = [];
/** What the fake Send API was asked to send. */
const sentMessages: { psid: string; text: string | null; mid: string }[] = [];

const calls = {
  anthropic: [] as Record<string, unknown>[],
  anthropicHeaders: [] as Headers[],
  openRouter: [] as Record<string, unknown>[],
  openRouterHeaders: [] as Headers[],
  cdn: [] as { path: string; redirect: string | undefined }[],
  threadReads: [] as { conversationId: string; fields: string | null; limit: string | null }[],
  /** Graph paths this script does not script: a lookup of a conversation, say. Each one is also thrown. */
  graphOther: [] as string[],
  streamedBytes: 0,
  inFlight: 0,
  maxInFlight: 0,
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function anthropicJson(reading: unknown, over: Record<string, unknown> = {}) {
  return json(
    {
      id: "msg_fake",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: typeof reading === "string" ? reading : JSON.stringify(reading) }],
      stop_reason: "end_turn",
      stop_sequence: null,
      stop_details: null,
      usage: { input_tokens: 1_500, output_tokens: 100 },
      ...over,
    },
    200,
    { "request-id": "req_fake" },
  );
}

function openRouterJson(answer: unknown, usage: { audio?: number; video?: number; cost?: number } = {}) {
  return json({
    id: "gen-fake",
    model: "google/gemini-3.8-flash-20260902",
    provider: "Google AI Studio",
    choices: [{ message: { role: "assistant", content: typeof answer === "string" ? answer : JSON.stringify(answer) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 400, completion_tokens: 40, cost: usage.cost ?? 0.0004, prompt_tokens_details: { audio_tokens: usage.audio ?? 120, video_tokens: usage.video ?? 0 } },
  });
}

/** Never answers; rejects the way fetch does when the caller's signal fires. */
function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function tracked<T>(work: () => Promise<T> | T): Promise<T> {
  calls.inFlight += 1;
  calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
  try {
    return await work();
  } finally {
    calls.inFlight -= 1;
  }
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = init?.method ?? "GET";
  const host = url.hostname;

  if (host === "graph.facebook.com") {
    const path = url.pathname.replace(`/${VERSION}/`, "");
    if (method === "GET" && path === PAGE) return json({ id: PAGE, access_token: "fake-page-token" });
    if (method === "GET" && path.endsWith("/messages")) {
      const conversationId = decodeURIComponent(path.slice(0, -"/messages".length));
      calls.threadReads.push({ conversationId, fields: url.searchParams.get("fields"), limit: url.searchParams.get("limit") });
      if (graphMode === "down") return json({ error: { message: "Service temporarily unavailable", code: 2, type: "OAuthException" } }, 500);
      if (graphMode === "hang") return hang(init?.signal);
      return json({ data: threads.get(conversationId) ?? [] });
    }
    if (method === "POST" && path === "me/messages") {
      const form = init?.body as URLSearchParams;
      const psid = (JSON.parse(form.get("recipient") ?? "{}") as { id?: string }).id ?? "";
      const message = JSON.parse(form.get("message") ?? "{}") as { text?: string };
      const messageId = `${tag}-sent-${sentMessages.length + 1}`;
      sentMessages.push({ psid, text: message.text ?? null, mid: messageId });
      return json({ recipient_id: psid, message_id: messageId });
    }
    calls.graphOther.push(`${method} ${path}`);
    // Never echo the URL's query: it carries the token.
    throw new Error(`unexpected Graph call ${method} /${path}`);
  }

  if (host.endsWith(".fbcdn.net") || host.endsWith(".fbsbx.com")) {
    calls.cdn.push({ path: url.pathname, redirect: init?.redirect });
    const file = files.get(url.pathname);
    if (!file) throw new Error(`unexpected CDN path ${url.pathname}`);
    if (file.kind === "status") return new Response(file.status === 403 ? "URL signature expired" : "gone", { status: file.status });
    if (file.kind === "redirect") {
      if (init?.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
      throw new Error("a CDN download followed a redirect");
    }
    if (file.kind === "declared") return new Response(new Uint8Array(file.bytes), { headers: { "content-length": String(file.declaredLength) } });
    if (file.kind === "stream") {
      let sent = 0;
      const block = new Uint8Array(256 * 1024);
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= file.totalBytes) return controller.close();
            sent += block.length;
            calls.streamedBytes += block.length;
            controller.enqueue(block);
          },
        }),
      );
    }
    return new Response(new Uint8Array(file.bytes), { headers: file.contentLength === false ? {} : { "content-length": String(file.bytes.length) } });
  }

  if (host === "openrouter.ai") {
    if (method !== "POST" || url.pathname !== "/api/v1/chat/completions") throw new Error(`unexpected OpenRouter call ${method} ${url.pathname}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // The bot's own turn (it carries tools) and the safety net's classifier are not the photo and voice
    // models this script counts: they are served from their own scripts.
    const first = (body.messages as { content?: unknown }[] | undefined)?.[0]?.content;
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      botRequests.push(body as (typeof botRequests)[number]);
      const step = botScript.shift() ?? { text: "გასაგებია 😊" };
      return json({
        choices: [
          {
            message: {
              role: "assistant",
              content: step.text ?? null,
              ...(step.toolCalls
                ? { tool_calls: step.toolCalls.map((call, index) => ({ id: `call_${botRequests.length}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
                : {}),
            },
            finish_reason: step.toolCalls ? "tool_calls" : "stop",
          },
        ],
      });
    }
    if (typeof first === "string" && first.startsWith("You are auditing ONE conversation")) {
      classifierTranscripts.push(String((body.messages as { content?: unknown }[])[1]?.content ?? ""));
      return json({ choices: [{ message: { content: JSON.stringify(classifierVerdict) } }] });
    }
    calls.openRouter.push(body);
    calls.openRouterHeaders.push(new Headers(init?.headers));
    return tracked(() => openRouterReply(init?.signal, body));
  }

  if (host === "api.anthropic.com") {
    if (method !== "POST" || url.pathname !== "/v1/messages") throw new Error(`unexpected Anthropic call ${method} ${url.pathname}`);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.anthropic.push(body);
    calls.anthropicHeaders.push(new Headers(init?.headers));
    return tracked(() => anthropicReply(init?.signal, body));
  }

  throw new Error(`unexpected host ${host}`);
}

// ─── the run ────────────────────────────────────────────────────────────────────────────────

async function main() {
  if (process.env.DATABASE_URL !== THROWAWAY_DATABASE) {
    throw new Error(`DATABASE_URL must be exactly the throwaway database (${THROWAWAY_DATABASE}); this script writes and deletes rows`);
  }
  process.env.META_SYSTEM_USER_TOKEN = "fake-system-token";
  process.env.META_GRAPH_API_VERSION = VERSION;
  process.env.OPENROUTER_API_KEY = "fake-openrouter-key";
  process.env.ANTHROPIC_API_KEY = "fake-anthropic-key";
  // The Page's own app id: an echo from any other app is somebody else's message (scenario 14).
  process.env.META_APP_ID = OUR_APP;
  for (const name of [
    "BOT_LLM_PROVIDER",
    "ANTHROPIC_MODEL",
    "BOT_MEDIA_VISION_MODEL",
    "BOT_MEDIA_VOICE_MODEL",
    "BOT_MEDIA_VOICE_PROVIDER",
    "BOT_MEDIA_IMAGES",
    "COMPETITOR_VISION_MODEL",
    "META_MESSENGER_SYSTEM_USER_TOKEN",
    "META_MESSENGER_APP_ID",
    "META_MESSENGER_APP_SECRET",
    "BOT_ECHO_INGEST",
    "BOT_QUIET_WINDOW_MS",
    "BOT_MAX_WAIT_MS",
    "BOT_OWNER_MARKERS",
    "BOT_OWNER_RULES",
    "BOT_THREAD_REFRESH",
  ]) {
    delete process.env[name];
  }
  // Every switch is off in the code until it is set, so each one this run needs is set here.
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_IMAGES = "1";
  process.env.BOT_MEDIA_VOICE = "1";
  process.env.BOT_MEDIA_AUDIO_PART = "input_audio:m4a";
  process.env.BOT_MEDIA_DAILY_USD = "1";
  // Short, so a hanging model is two attempts of 1.8 s and not of 18 s. Every step limit scales with it.
  process.env.BOT_MEDIA_WAIT_MS = String(WAIT_MS);
  globalThis.fetch = fakeFetch as typeof fetch;

  const { default: sharp } = await import("sharp");
  const { prisma } = await import("../src/lib/db");
  const media = await import("../src/lib/bot/media");
  const core = await import("../src/lib/bot/mediaCore");
  // The reply path, imported BEFORE this script sets its own settled handler below: the queue registers
  // its handler when it loads, and a later import would take this script's handler away.
  const queue = await import("../src/lib/bot/replyQueue");
  const tools = await import("../src/lib/bot/tools");
  const commitment = await import("../src/lib/sales/commitmentCheck");
  const webhook = await import("../src/lib/bot/webhookInbox");
  const chatHistory = await import("../src/lib/bot/history");
  const { setStockCount } = await import("../src/lib/sales/stock");
  type MediaView = import("../src/lib/bot/mediaCore").MediaView;
  type GraphThreadMessage = import("../src/lib/bot/mediaCore").GraphThreadMessage;
  type MessengerEvent = import("../src/lib/meta/webhook").MessengerEvent;

  // Nothing here may start a turn: a claim that is allowed to would call the bot's model. The queue's own
  // timers and settled handler claim without the verification seam, and with the global switch absent they
  // answer "none". So the switch must not be on in this database (and this script never writes it).
  const globalFlag = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  if (globalFlag?.value === true) throw new Error("bot_enabled_global is on in this database: a stray timer could start a turn. Refusing to run");

  // This script never writes bot_enabled_global (and refuses to run when it is on), so the global switch reads "off" in
  // this database. The media module has a verification seam for that, like the claim's skipGlobalFlag: with it set, only
  // the chat's own switch is read (every fixture chat is botEnabled). Section 19 turns it off to prove the global one.
  media.skipGlobalFlagForMedia(true);

  // The queue registered a handler of its own when it loaded. Taken now, before this script's replaces it.
  const mediaState = (globalThis as unknown as { __tnluBotMedia?: { settled: ((conversationId: string) => void) | null } }).__tnluBotMedia;
  const queueHandler = mediaState?.settled ?? null;

  const settled: string[] = [];
  media.setMediaSettledHandler((conversationId) => {
    settled.push(conversationId);
  });
  // The claims below are driven directly, with the seam that keeps bot_enabled_global out of it.
  const skip = { skipGlobalFlag: true } as const;
  /** The claim as scheduleBurstReply makes it: with the media loaded first, outside the transaction. */
  const claim = async (conversationId: string) => queue.claimReadyBurst(conversationId, { ...skip, media: await queue.loadBurstMedia(conversationId) });
  const attemptsOf = (conversationId: string) => prisma.botReplyAttempt.findMany({ where: { conversationId }, orderBy: { replyingToMessageId: "asc" } });
  const ordersOf = (conversationId: string) => prisma.order.findMany({ where: { conversationId } });

  const photoBytes = await sharp({ create: { width: 2_400, height: 1_200, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();
  const smallPhoto = await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 20, g: 90, b: 160 } } }).png().toBuffer();

  // ── helpers ──
  const conversationIds: string[] = [];
  let serial = 0;
  const mid = (name: string) => `${tag}-m-${name}-${++serial}`;
  const cdnUrl = (path: string, host = "scontent.ftbs5-2.fna.fbcdn.net") => `https://${host}${path}?oh=${SIGNATURE}&oe=6712`;
  const psidOf = (conversationId: string) => `${conversationId}-psid`;
  async function chat(name: string) {
    const conversationId = `${tag}:${name}`;
    await prisma.conversation.create({
      data: { conversationId, pageId: PAGE, platform: "facebook", participantPsid: psidOf(conversationId), updatedTime: new Date(), botEnabled: true, rawJson: {} },
    });
    conversationIds.push(conversationId);
    return conversationId;
  }
  const storeMessage = (conversationId: string, messageId: string, senderType: string, text: string | null, at = new Date(), rawJson: object = {}) =>
    prisma.message.create({ data: { messageId, conversationId, senderType, messageText: text, createdTime: at, rawJson } });
  const event = (messageId: string, attachments: { type: string; url?: string; stickerId?: number }[], over: { text?: string; echo?: boolean; at?: number } = {}) => ({
    sender: { id: "psid" },
    recipient: { id: PAGE },
    timestamp: over.at ?? Date.now(),
    message: {
      mid: messageId,
      ...(over.text ? { text: over.text } : {}),
      ...(over.echo ? { is_echo: true } : {}),
      attachments: attachments.map((a) => ({ type: a.type, payload: { ...(a.url ? { url: a.url } : {}), ...(a.stickerId ? { sticker_id: a.stickerId } : {}) } })),
    },
  });
  const rowsOf = (messageId: string) => prisma.messageMedia.findMany({ where: { messageId }, orderBy: { position: "asc" } });
  const rowOf = async (messageId: string, position = 0) => (await rowsOf(messageId)).find((row) => row.position === position) ?? null;
  const brief = (rows: { status: string; reason: string | null }[]) => rows.map((row) => `${row.status}${row.reason ? `/${row.reason}` : ""}`).join(", ");
  const mark = () => ({ anthropic: calls.anthropic.length, openRouter: calls.openRouter.length, cdn: calls.cdn.length, threadReads: calls.threadReads.length, graphOther: calls.graphOther.length, settled: settled.length });
  const since = (m: ReturnType<typeof mark>) => ({
    anthropic: calls.anthropic.length - m.anthropic,
    openRouter: calls.openRouter.length - m.openRouter,
    cdn: calls.cdn.length - m.cdn,
    threadReads: calls.threadReads.length - m.threadReads,
    graphOther: calls.graphOther.length - m.graphOther,
    settled: settled.slice(m.settled),
  });
  /** A model call that waits until released, so the row can be looked at while its job runs. */
  function held(answer: () => Response): { reply: ModelReply; release: () => void; started: Promise<void> } {
    let release!: () => void;
    let begin!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (begin = resolve));
    return {
      release,
      started,
      reply: async () => {
        begin();
        await gate;
        return answer();
      },
    };
  }
  const voiceFile = (name: string, bytes: Buffer = VOICE_CLIP) => {
    const path = `/v/${tag}/${name}.mp4`;
    files.set(path, { kind: "bytes", bytes });
    return cdnUrl(path, "cdn.fbsbx.com");
  };
  const photoFile = (name: string, bytes: Buffer = photoBytes) => {
    const path = `/v/${tag}/${name}.jpg`;
    files.set(path, { kind: "bytes", bytes });
    return cdnUrl(path);
  };
  const VOICE_PLACEHOLDER = "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]";
  const PHOTO_PLACEHOLDER = "[მომხმარებელმა გამოგზავნა: ფოტო; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]";
  const graphVoice = (messageId: string, senderId: string, fileUrl: string, at = new Date()): GraphThreadMessage => ({
    id: messageId,
    from: { id: senderId },
    message: "",
    created_time: at.toISOString(),
    attachments: { data: [{ id: "1", mime_type: "audio/mpeg", name: "audioclip-1730900000000-250.mp4", size: VOICE_CLIP.length, file_url: fileUrl }] },
  });
  const graphPhoto = (messageId: string, senderId: string, urls: string[], at = new Date(), text = ""): GraphThreadMessage => ({
    id: messageId,
    from: { id: senderId },
    message: text,
    created_time: at.toISOString(),
    attachments: { data: urls.map((url, i) => ({ id: String(i), mime_type: "image/jpeg", name: `photo-${i}.jpg`, image_data: { url, preview_url: url } })) },
  });

  let cameraId = "";
  try {
    // One camera on the shelf, for the scenarios that book an order (the phone gate).
    const camera = await prisma.product.create({ data: { sku: `${tag}-cam`, name: "Verify media camera", nameKa: "ტესტ კამერა", salePriceGel: 120 } });
    cameraId = camera.id;
    await prisma.$transaction((tx) => setStockCount(tx, { productId: camera.id, newQty: 20, actor: "verify-script" }));

    // ── 1 ──
    section("1. a voice note from the webhook");
    {
      const conversationId = await chat("voice");
      const messageId = mid("voice");
      const url = voiceFile("voice-1");
      const transcript = "მინდა კამერა, ნომერი 555 12 34 56";
      const hold = held(() => openRouterJson({ transcript, speech: "clear", language: "ka", uncertain: ["555 12 34 56"] }));
      openRouterReply = hold.reply;
      const before = mark();

      const captured = await media.captureFromWebhook({ event: event(messageId, [{ type: "audio", url }]), conversationId, senderType: "customer" });
      // Ten seconds old: past the quiet window, so what the claim waits for is the transcript and nothing else.
      await storeMessage(conversationId, messageId, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 10_000));
      await hold.started;
      const running = await rowOf(messageId);
      check("capture wrote one row and said so", captured.created === 1 && running !== null, JSON.stringify(captured));
      check("while the model works the row is pending, started, with its URL", running?.status === "pending" && running.attempts === 1 && running.startedAt !== null && running.sourceUrl === url && running.source === "webhook", brief(running ? [running] : []));
      const waiting = core.mediaGate((await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId) ?? [], new Date());
      check("the gate waits on it, without kicking or giving up", waiting.state === "wait" && waiting.kick.length === 0 && waiting.expire.length === 0, JSON.stringify(waiting));
      const whilePending = await claim(conversationId);
      check(
        "the claim waits for the transcript, and writes nothing while it does",
        whilePending.kind === "wait" && whilePending.media !== undefined && whilePending.media.kick.length === 0 && whilePending.media.discover.length === 0 && (await attemptsOf(conversationId)).length === 0,
        JSON.stringify(whilePending),
      );

      hold.release();
      await media.whenMediaIdle();
      const done = await rowOf(messageId);
      check("done, with the transcript", done?.status === "done" && done.text === transcript && done.reason === null, `${done?.status}/${done?.reason} ${done?.text}`);
      check("the signed URL is gone from the row", done?.sourceUrl === null);
      const details = done?.details as { speech?: string; language?: string; uncertain?: string[]; seconds?: number } | null;
      check("details: speech, language, uncertain spans, seconds", details?.speech === "clear" && details.language === "ka" && details.uncertain?.[0] === "555 12 34 56" && details.seconds === 0.3, JSON.stringify(details));
      check("model and cost recorded", done?.model === "google/gemini-3.8-flash-20260902" && Number(done.costUsd) === 0.0004, `${done?.model} ${done?.costUsd}`);
      const delta = since(before);
      check("one download, one model call, no Graph read", delta.cdn === 1 && delta.openRouter === 1 && delta.threadReads === 0 && delta.anthropic === 0, JSON.stringify(delta));
      check("the settled handler was told, once", delta.settled.length === 1 && delta.settled[0] === conversationId, JSON.stringify(delta.settled));

      const request = calls.openRouter.at(-1)!;
      const parts = ((request.messages as { content: unknown }[])[1]!.content as { type: string; input_audio?: { data: string; format: string } }[]) ?? [];
      const audio = parts.find((part) => part.type === "input_audio")?.input_audio;
      check("the request: Gemini, the clip as received, a JSON schema, low reasoning", request.model === "google/gemini-3.8-flash-20260902" && audio?.format === "m4a" && audio.data === VOICE_CLIP.toString("base64") && (request.response_format as { type?: string })?.type === "json_schema" && (request.reasoning as { effort?: string })?.effort === "low", JSON.stringify({ model: request.model, format: audio?.format }));
      check("sent with the bot's own key, and no balance check before it", calls.openRouterHeaders.at(-1)!.get("authorization") === "Bearer fake-openrouter-key");

      const views = await media.loadMediaByMessage({ conversationId });
      const rendered = core.renderMessage({ senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }, views.get(messageId), "burst");
      check("rendered for the bot: the transcript in a note, in place of the placeholder", rendered.text === `[ხმოვანი შეტყობინება, ავტომატურად გადაწერილი — შეიძლება შეცდომა ჰქონდეს]: «${transcript}»` && rendered.spoken === transcript, rendered.text);
      check("after it settled the gate is ready", core.mediaGate(views.get(messageId) ?? [], new Date()).state === "ready");
      const ready = await claim(conversationId);
      const attempts = await attemptsOf(conversationId);
      check(
        "once understood the claim takes the burst: the text is the transcript's note, rendered at the claim, with what was said apart from it",
        ready.kind === "claimed" &&
          ready.burst.text === rendered.text &&
          ready.burst.spoken === transcript &&
          ready.burst.typed === "" &&
          ready.burst.voice?.join() === transcript &&
          ready.burst.hasImage === false &&
          ready.burst.mediaNotes === true &&
          ready.burst.commitmentText === `(voice message, auto-transcribed) ${transcript}`,
        JSON.stringify(ready),
      );
      check(
        "its one attempt row is written at the instant the burst says it was claimed",
        ready.kind === "claimed" && attempts.length === 1 && attempts[0]!.status === "pending" && attempts[0]!.createdAt.getTime() === ready.burst.claimedAt.getTime(),
        JSON.stringify(attempts.map((a) => [a.status, a.createdAt])),
      );

      // ── 17 (the part that is this module's) ──
      section("17. what the phone gate reads");
      const dayAgo = new Date(Date.now() - 24 * 3_600_000);
      const voiceOnly = await media.loadVoiceContext(conversationId, dayAgo);
      check("the transcript is voice; the stored placeholder is not writing", voiceOnly.voiceTexts.length === 1 && voiceOnly.voiceTexts[0] === transcript && voiceOnly.writtenText === "", JSON.stringify(voiceOnly));
      check("a number that came only by voice has not been seen in writing", core.phoneSeenInWriting("555123456", voiceOnly.writtenText) === false);
      await storeMessage(conversationId, mid("readback"), "page_bot", "ნომერი 555 12 34 56 — სწორია?");
      const afterReadBack = await media.loadVoiceContext(conversationId, dayAgo);
      check("after the Page read it back in a message, it has", core.phoneSeenInWriting("+995 555 12 34 56", afterReadBack.writtenText) === true, afterReadBack.writtenText);
      const quiet = await media.loadVoiceContext(await chat("no-voice"), dayAgo);
      check("a chat with no voice note: nothing to gate", quiet.voiceTexts.length === 0 && quiet.writtenText === "");

      // The order tool, with the gate built the way reply.ts builds it: from what was read BEFORE the
      // turn, kept for the whole turn.
      const orderArgs = {
        items: [{ sku: `${tag}-cam`, quantity: 1 }],
        customerName: "ნინო",
        customerPhone: "555 12 34 56",
        deliveryAddress: "თბილისი, ტესტის ქუჩა 1",
        customerQuote: "მინდა კამერა",
      };
      const recordOrder = (gate: ReturnType<typeof tools.voiceGateOf>) => tools.salesTools({ conversationId, channel: "messenger", ...(gate ? { voice: gate } : {}) }).find((tool) => tool.name === "record_order")!;
      const gateBefore = tools.voiceGateOf(voiceOnly);
      const refused = (await recordOrder(gateBefore).execute(orderArgs)).content as { ok?: boolean; needsConfirmation?: boolean; instruction?: string };
      check(
        "record_order refuses a number that came only by voice: ok false, needsConfirmation, and no order",
        refused.ok === false && refused.needsConfirmation === true && Boolean(refused.instruction) && (await ordersOf(conversationId)).length === 0,
        JSON.stringify(refused),
      );
      const stillRefused = (await recordOrder(gateBefore).execute({ ...orderArgs, customerPhone: "555 12 34 57" })).content as { ok?: boolean };
      check("a number that is not the one spoken is not confirmed either", stillRefused.ok === false && (await ordersOf(conversationId)).length === 0);

      // The bot's read-back is in writing now, and the customer has seen it. A new turn reads the context again.
      const gateAfter = tools.voiceGateOf(afterReadBack);
      const booked = (await recordOrder(gateAfter).execute(orderArgs)).content as { ok?: boolean; orderNumber?: number };
      const order = (await ordersOf(conversationId))[0];
      check(
        "after the read-back it is booked, with the number, and the customer's words marked as spoken",
        booked.ok === true && order?.customerPhone === "555 12 34 56" && order.evidenceQuote === `${tools.VOICE_QUOTE_MARK} მინდა კამერა`,
        JSON.stringify({ booked, phone: order?.customerPhone, quote: order?.evidenceQuote }),
      );
      const again = (await recordOrder(gateBefore).execute({ items: orderArgs.items, deliveryNote: "მესამე სართული" })).content as { ok?: boolean };
      check("a call with no phone in it is never held up by the gate", again.ok === true);
      const same = (await recordOrder(gateBefore).execute({ ...orderArgs, deliveryAddress: "თბილისი, ტესტის ქუჩა 1, სართ. 3" })).content as { ok?: boolean };
      check("nor is the number the order already holds, even by a gate that has not seen it written", same.ok === true, JSON.stringify(same));

      // The safety net reads the same transcript as a customer line: it must not book what the tool refused.
      const net = await chat("voice-net");
      const netMessage = mid("net-voice");
      await storeMessage(net, netMessage, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
      await prisma.messageMedia.create({
        data: { messageId: netMessage, conversationId: net, position: 0, kind: "audio", senderType: "customer", status: "done", text: transcript, details: { speech: "clear", language: "ka", uncertain: [], seconds: 4 }, source: "webhook" },
      });
      const verdict = { committed: true, sku: `${tag}-cam`, quantity: 1, customerName: "ნინო", customerPhone: "555 12 34 56", deliveryAddress: "თბილისი, ტესტის ქუჩა 1", evidenceQuote: "მინდა კამერა", confidence: 0.99 };
      classifierVerdict = verdict;
      const netArgs = { conversationId: net, channel: "messenger", history: [], userMessage: `(voice message, auto-transcribed) ${transcript}`, botReply: "გასაგებია" };
      // The construction reply.ts uses, not a copy of it (tools.phoneGateOf).
      const phoneGateOf = (context: Awaited<ReturnType<typeof media.loadVoiceContext>>) => tools.phoneGateOf(tools.voiceGateOf(context));
      const netContext = await media.loadVoiceContext(net, dayAgo);
      const netRefused = await commitment.recordSaleIfMissed({ ...netArgs, phoneGate: phoneGateOf(netContext) });
      check("the safety net books nothing while the number has not been seen in writing", netRefused === null && (await ordersOf(net)).length === 0, JSON.stringify(netRefused));
      await storeMessage(net, mid("net-readback"), "page_bot", "ნომერი 555 12 34 56 სწორია?");
      const netBooked = await commitment.recordSaleIfMissed({ ...netArgs, phoneGate: phoneGateOf(await media.loadVoiceContext(net, dayAgo)) });
      check("after a read-back it does", netBooked !== null && (await ordersOf(net))[0]?.customerPhone === "555 12 34 56", JSON.stringify(netBooked));
      const typedChat = await chat("typed-phone");
      await storeMessage(typedChat, mid("typed"), "customer", "ვიყიდი, ნომერი 555 12 34 56", new Date(Date.now() - 20_000));
      const typed = await commitment.recordSaleIfMissed({ ...netArgs, conversationId: typedChat, phoneGate: phoneGateOf(await media.loadVoiceContext(typedChat, dayAgo)) });
      check("a chat with no voice note has no gate, and a typed number is booked as before", typed !== null && (await ordersOf(typedChat))[0]?.customerPhone === "555 12 34 56", JSON.stringify(typed));

      // R2-VOICE-GATE-1: the gate reads as far back as the model is shown the thread (reply.ts VOICE_GATE_WINDOW_MS, a week), not a day.
      // A voice note 25 hours old is outside a one-day window and inside the gate's. First the pieces, then the real wiring: the owner
      // answers first, and the net behind him reads the chat (reply.ts snapshotVoiceGate, through the queue and catchSaleLeftToOwner).
      const { VOICE_GATE_WINDOW_MS } = await import("../src/lib/bot/reply");
      const oldChat = await chat("voice-25h");
      const oldVoice = mid("voice-25h");
      const longAgo = new Date(Date.now() - 25 * 3_600_000);
      await storeMessage(oldChat, oldVoice, "customer", VOICE_PLACEHOLDER, longAgo);
      await prisma.messageMedia.create({
        data: { messageId: oldVoice, conversationId: oldChat, position: 0, kind: "audio", senderType: "customer", status: "done", text: transcript, details: { speech: "clear", language: "ka", uncertain: [], seconds: 4 }, source: "webhook", createdAt: longAgo },
      });
      const oldInADay = await media.loadVoiceContext(oldChat, new Date(Date.now() - 24 * 3_600_000));
      const oldInTheGateWindow = await media.loadVoiceContext(oldChat, new Date(Date.now() - VOICE_GATE_WINDOW_MS));
      check(
        "a voice note 25 hours old is outside a one-day window and inside the gate's",
        oldInADay.voiceTexts.length === 0 && oldInTheGateWindow.voiceTexts.length === 1 && tools.voiceGateOf(oldInADay) === undefined && tools.voiceGateOf(oldInTheGateWindow)?.needsReadBack("555123456") === true,
        JSON.stringify({ day: oldInADay.voiceTexts.length, gate: oldInTheGateWindow.voiceTexts.length, windowDays: VOICE_GATE_WINDOW_MS / 86_400_000 }),
      );
      const oldTool = tools.salesTools({ conversationId: oldChat, channel: "messenger", voice: tools.voiceGateOf(oldInTheGateWindow) }).find((tool) => tool.name === "record_order")!;
      const oldRefused = (await oldTool.execute({ ...orderArgs, customerQuote: "კი, ვიყიდი" })).content as { ok?: boolean; needsConfirmation?: boolean };
      check("with the gate's window the order tool refuses the number that note holds, and writes nothing", oldRefused.ok === false && oldRefused.needsConfirmation === true && (await ordersOf(oldChat)).length === 0, JSON.stringify(oldRefused));
      await storeMessage(oldChat, mid("voice-25h-typed"), "customer", "კი, ვიყიდი", new Date(Date.now() - 60_000));
      await storeMessage(oldChat, mid("voice-25h-owner"), "page_human", "მიღებულია", new Date(Date.now() - 40_000));
      classifierVerdict = { committed: true, sku: `${tag}-cam`, quantity: 1, customerName: "ნინო", customerPhone: "555 12 34 56", deliveryAddress: "თბილისი, ტესტის ქუჩა 1", evidenceQuote: "კი, ვიყიდი", confidence: 0.99 };
      const classifierBeforeOld = classifierTranscripts.length;
      await queue.scheduleBurstReply(oldChat, skip);
      const waitedForNet = Date.now();
      while (Date.now() - waitedForNet < 8_000 && classifierTranscripts.length === classifierBeforeOld) await sleep(25);
      await sleep(400);
      check(
        "owner first, a voice-only number from a note 25 hours old: the net read the chat and booked nothing (it used to book the number no one had read back)",
        classifierTranscripts.length === classifierBeforeOld + 1 && (await ordersOf(oldChat)).length === 0,
        JSON.stringify({ classifier: classifierTranscripts.length - classifierBeforeOld, orders: (await ordersOf(oldChat)).map((order) => order.customerPhone) }),
      );
      const oldTimers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      if (oldTimers?.has(oldChat)) {
        clearTimeout(oldTimers.get(oldChat));
        oldTimers.delete(oldChat);
      }
      classifierVerdict = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
    }

    // ── 2 ──
    section("2. the same event from both apps at once");
    {
      const conversationId = await chat("twice");
      const messageId = mid("twice");
      const delivery = event(messageId, [{ type: "image", url: photoFile("twice") }]);
      anthropicReply = () => anthropicJson({ category: "product", description: "წითელი კოლოფი.", visibleText: [], brandOrModelRead: null, sensitive: false });
      const before = mark();
      const results = await Promise.all([
        media.captureFromWebhook({ event: delivery, conversationId, senderType: "customer" }),
        media.captureFromWebhook({ event: delivery, conversationId, senderType: "customer" }),
      ]);
      await storeMessage(conversationId, messageId, "customer", PHOTO_PLACEHOLDER);
      await media.whenMediaIdle();
      const third = await media.captureFromWebhook({ event: delivery, conversationId, senderType: "customer" });
      media.kickUnderstanding(messageId);
      await media.whenMediaIdle();
      const rows = await rowsOf(messageId);
      const delta = since(before);
      check("exactly one of the two captures created the row", results.map((r) => r.created).sort().join() === "0,1", JSON.stringify(results));
      check("one row, done", rows.length === 1 && rows[0]!.status === "done" && rows[0]!.attempts === 1, brief(rows));
      check("one download and one model call, not two", delta.cdn === 1 && delta.anthropic === 1, JSON.stringify(delta));
      check("a third delivery and an extra kick change nothing", third.created === 0 && since(before).anthropic === 1);
    }

    // ── 3 ──
    section("3. caption + photo, then the sync rewrites the message row");
    {
      const conversationId = await chat("caption");
      const messageId = mid("caption");
      anthropicReply = () => anthropicJson({ category: "Product", description: "თეთრი გარე კამერა მზის პანელით.", visibleText: ["V380 Pro", "IBAN GE29NB0000000101904917"], brandOrModelRead: "V380 Pro", sensitive: false });
      await media.captureFromWebhook({ event: event(messageId, [{ type: "image", url: photoFile("caption") }], { text: "ეს მოდელი გაქვთ?" }), conversationId, senderType: "customer" });
      await storeMessage(conversationId, messageId, "customer", "ეს მოდელი გაქვთ?");
      await media.whenMediaIdle();

      const request = calls.anthropic.at(-1)!;
      const content = (request.messages as { content: { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[] }[])[0]!.content;
      const image = content.find((block) => block.type === "image")?.source;
      const sent = image ? await sharp(Buffer.from(image.data, "base64")).metadata() : null;
      const config = request.output_config as { effort?: string; format?: { type?: string; schema?: { properties?: object } } };
      check("the request: Sonnet 5.5, structured output, low effort, no thinking or tool settings", request.model === "claude-sonnet-5-5" && config?.effort === "low" && config.format?.type === "json_schema" && !!config.format.schema?.properties && !("thinking" in request) && !("tool_choice" in request) && !("tools" in request), JSON.stringify({ model: request.model, effort: config?.effort }));
      check("the photo went as a JPEG no larger than 1568 px", image?.type === "base64" && image.media_type === "image/jpeg" && sent?.format === "jpeg" && sent.width === 1_568 && sent.height === 784, `${sent?.format} ${sent?.width}x${sent?.height}`);
      check("the caption went along as context, inside quotes", content.some((block) => block.type === "text" && block.text!.includes("«ეს მოდელი გაქვთ?»") && block.text!.includes("Sender: the customer.")));
      check("sent with the Anthropic key", calls.anthropicHeaders.at(-1)!.get("x-api-key") === "fake-anthropic-key");

      const before = await rowOf(messageId);
      const details = before?.details as { category?: string; visibleText?: string[]; brandOrModelRead?: string; sensitive?: boolean } | null;
      check("done: description, category, brand", before?.status === "done" && before.text === "თეთრი გარე კამერა მზის პანელით." && details?.category === "product" && details.brandOrModelRead === "V380 Pro" && details.sensitive === false, JSON.stringify(details));
      check("an account number in the photo's text is masked before it is stored", details?.visibleText?.[1] === "IBAN (ანგარიშის ნომერი დაფარულია)" && !JSON.stringify(before).includes("GE29NB"), JSON.stringify(details?.visibleText));
      check("cost counted from the reported tokens", Number(before?.costUsd) === 0.004, String(before?.costUsd));

      // What conversationsSync's upsert does to a stored message: text kept, rawJson replaced by Graph's copy.
      await prisma.message.update({ where: { messageId }, data: { messageText: "ეს მოდელი გაქვთ?", rawJson: { id: messageId, from: { id: "psid" }, message: "ეს მოდელი გაქვთ?", created_time: new Date().toISOString() } } });
      const after = await rowOf(messageId);
      const stored = await prisma.message.findUnique({ where: { messageId } });
      const rendered = core.renderMessage({ senderType: "customer", messageText: stored!.messageText, createdTime: stored!.createdTime }, (await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId), "burst");
      check("after the sync: the media row is untouched", after?.status === "done" && after.text === before?.text && after.updatedAt.getTime() === before!.updatedAt.getTime());
      check(
        "rendered: the caption, then the description, the text read off the photo, the brand",
        rendered.text === ["ეს მოდელი გაქვთ?", "[ფოტო; ავტომატური აღწერა, არა მომხმარებლის სიტყვები]: «თეთრი გარე კამერა მზის პანელით.»", "ფოტოზე წერია: «V380 Pro» «IBAN (ანგარიშის ნომერი დაფარულია)»", "ფოტოზე წაკითხული ბრენდი ან მოდელი: «V380 Pro»"].join("\n") && rendered.spoken === "ეს მოდელი გაქვთ?" && rendered.hasImage,
        rendered.text,
      );
    }

    // ── 4 ──
    section("4. a message the sync stored with no text");
    {
      const conversationId = await chat("discover");
      const psid = psidOf(conversationId);
      const found = mid("found");
      const empty = mid("empty");
      const absent = mid("absent");
      for (const id of [found, empty, absent]) await storeMessage(conversationId, id, "customer", "", new Date(Date.now() - 120_000));
      threads.set(conversationId, [graphVoice(found, psid, voiceFile("discovered")), { id: empty, from: { id: psid }, message: "", created_time: new Date().toISOString() }]);
      openRouterReply = () => openRouterJson({ transcript: "როდის მომიტანთ", speech: "clear", language: "ka", uncertain: [] });
      const before = mark();
      const looking = await claim(conversationId);
      check(
        "the claim does not answer three messages nobody has looked at: it waits, and names them for discovery",
        looking.kind === "wait" && looking.media !== undefined && [...looking.media.discover].sort().join() === [found, empty, absent].sort().join() && looking.media.kick.length === 0 && (await attemptsOf(conversationId)).length === 0,
        JSON.stringify(looking),
      );
      await media.discoverMedia(conversationId, [found, empty, absent]);
      await media.whenMediaIdle();
      const delta = since(before);
      const read = calls.threadReads.at(-1)!;
      check("one Graph thread read, asking for the media fields, newest 25", delta.threadReads === 1 && read.conversationId === conversationId && read.fields === core.THREAD_MEDIA_FIELDS && read.limit === "25", JSON.stringify(read));
      const foundRow = await rowOf(found);
      check("the voice note Graph showed is understood", foundRow?.status === "done" && foundRow.text === "როდის მომიტანთ" && foundRow.source === "graph" && foundRow.kind === "audio" && foundRow.mimeType === "audio/mpeg" && foundRow.sourceUrl === null, brief(foundRow ? [foundRow] : []));
      check("a message Graph shows without attachments gets a marker", brief(await rowsOf(empty)) === "skipped/no_attachment");
      check("a message Graph does not show gets a failure marker", brief(await rowsOf(absent)) === "failed/discovery_failed");
      check("markers sit outside the attachment positions", (await rowsOf(empty))[0]?.position === -1 && (await rowsOf(absent))[0]?.position === -1);
      const lateDelivery = await media.captureFromWebhook({ event: event(empty, [{ type: "image", url: photoFile("late-1", smallPhoto) }, { type: "image", url: photoFile("late-2", smallPhoto) }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      const lateRows = await rowsOf(empty);
      check("a webhook delivery that does carry attachments replaces the marker and captures every one", lateDelivery.created === 2 && brief(lateRows) === "done, done" && lateRows.map((row) => row.position).join() === "0,1", `${brief(lateRows)} at ${lateRows.map((row) => row.position).join()}`);
      check("the waiting burst is told", delta.settled.includes(conversationId));
      await media.discoverMedia(conversationId, [found, empty, absent]);
      check("asked again: every message has a row, so Graph is not read", since(before).threadReads === 1);
      const young = core.renderMessage({ senderType: "customer", messageText: "", createdTime: new Date(Date.now() - 120_000) }, (await media.loadMediaByMessage({ messageIds: [found] })).get(found), "burst");
      check("rendered: a message with no text now reads as its transcript", young.text.endsWith("«როდის მომიტანთ»"), young.text);
      const understood = await claim(conversationId);
      check(
        "once every message has a row the claim answers: the voice note and the late photos, not the message Graph never showed",
        understood.kind === "claimed" &&
          understood.burst.messageIds.includes(found) &&
          understood.burst.messageIds.includes(empty) &&
          !understood.burst.messageIds.includes(absent) &&
          understood.burst.text.includes("«როდის მომიტანთ»") &&
          understood.burst.text.includes("[ფოტო;"),
        JSON.stringify(understood),
      );

      const down = mid("graph-down");
      await storeMessage(conversationId, down, "customer", "", new Date(Date.now() - 60_000));
      graphMode = "down";
      const beforeDown = mark();
      await media.discoverMedia(conversationId, [down]);
      check("Graph down: a failure marker, so the burst stops waiting", brief(await rowsOf(down)) === "failed/discovery_failed" && since(beforeDown).settled.includes(conversationId), brief(await rowsOf(down)));
      graphMode = "ok";
      const laterRead = [graphVoice(down, psid, voiceFile("late"))];
      const late = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: laterRead });
      await media.whenMediaIdle();
      const recovered = await rowsOf(down);
      check("a later thread read that does see the attachment replaces the marker", late.created === 1 && recovered.length === 1 && recovered[0]!.status === "done" && recovered[0]!.kind === "audio", brief(recovered));

      const hung = mid("graph-hang");
      await storeMessage(conversationId, hung, "customer", "", new Date(Date.now() - 60_000));
      graphMode = "hang";
      const startedAt = Date.now();
      await media.discoverMedia(conversationId, [hung]);
      const took = Date.now() - startedAt;
      graphMode = "ok";
      check("Graph hanging: discovery gives up within its own limit and leaves a marker", brief(await rowsOf(hung)) === "failed/discovery_failed" && took < WAIT_MS, `${took} ms, ${brief(await rowsOf(hung))}`);

      const plain = mid("text-only");
      const plainRead = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [{ id: plain, from: { id: psid }, message: "გამარჯობა", created_time: new Date().toISOString() }] });
      check("a thread read writes no row for a message without attachments", plainRead.created === 0 && (await rowsOf(plain)).length === 0);
    }

    // ── 5 ──
    section("5. nothing older than a day");
    {
      const conversationId = await chat("old");
      const psid = psidOf(conversationId);
      const old = mid("old");
      const before = mark();
      const captured = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphPhoto(old, psid, [photoFile("old")], new Date(Date.now() - 25 * 3_600_000))] });
      const oldWebhook = mid("old-webhook");
      await media.captureFromWebhook({ event: event(oldWebhook, [{ type: "audio", url: voiceFile("old") }], { at: Date.now() - 30 * 3_600_000 }), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      const delta = since(before);
      check("old photo from Graph and old voice note from a late webhook: skipped/old", captured.created === 1 && brief(await rowsOf(old)) === "skipped/old" && brief(await rowsOf(oldWebhook)) === "skipped/old", `${brief(await rowsOf(old))} | ${brief(await rowsOf(oldWebhook))}`);
      check("no download, no model call, no URL kept", delta.cdn === 0 && delta.anthropic === 0 && delta.openRouter === 0 && (await rowOf(old))?.sourceUrl === null, JSON.stringify(delta));

      // A blank row the sync stored 31 minutes ago: past the bound, so nothing looks at it at all.
      const stale = await chat("blank-old");
      await storeMessage(stale, mid("blank-31"), "customer", "", new Date(Date.now() - 31 * 60_000));
      const beforeClaim = mark();
      const none = await claim(stale);
      const afterClaim = since(beforeClaim);
      check(
        "a blank message older than 30 minutes: the claim is none, with no Graph read, no model call and no attempt row",
        none.kind === "none" && afterClaim.threadReads === 0 && afterClaim.graphOther === 0 && afterClaim.anthropic === 0 && afterClaim.openRouter === 0 && afterClaim.cdn === 0 && (await attemptsOf(stale)).length === 0,
        JSON.stringify({ none, afterClaim }),
      );
      const youngBlank = mid("blank-29");
      await storeMessage(stale, youngBlank, "customer", "", new Date(Date.now() - 29 * 60_000));
      const lookup = await claim(stale);
      check(
        "the same chat with a blank one 29 minutes old: the claim waits, and asks for that message only",
        lookup.kind === "wait" && lookup.media?.discover.join() === youngBlank,
        JSON.stringify(lookup),
      );
    }

    // ── 6 ──
    section("6. a thumbs-up");
    {
      const conversationId = await chat("sticker");
      const psid = psidOf(conversationId);
      const before = mark();
      const viaWebhook = mid("like-webhook");
      const first = await media.captureFromWebhook({ event: event(viaWebhook, [{ type: "image", url: photoFile("like"), stickerId: 369239263222822 }]), conversationId, senderType: "customer" });
      const again = await media.captureFromWebhook({ event: event(viaWebhook, [{ type: "image", url: photoFile("like"), stickerId: 369239263222822 }]), conversationId, senderType: "customer" });
      const viaGraph = mid("like-graph");
      const likeMessage: GraphThreadMessage = { id: viaGraph, from: { id: psid }, message: "", created_time: new Date().toISOString(), sticker: "https://scontent.xx.fbcdn.net/like.png", attachments: { data: [{ mime_type: "image/png", image_data: { url: cdnUrl("/like.png"), render_as_sticker: true } }] } };
      const second = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [likeMessage] });
      const discovered = mid("like-discovered");
      await storeMessage(conversationId, discovered, "customer", "", new Date(Date.now() - 30_000));
      threads.set(conversationId, [{ id: discovered, from: { id: psid }, message: "", created_time: new Date().toISOString(), sticker: "https://scontent.xx.fbcdn.net/like.png" }]);
      await media.discoverMedia(conversationId, [discovered]);
      await media.whenMediaIdle();
      const webhookRows = await rowsOf(viaWebhook);
      check("from the webhook: one marker row, written once", first.created === 1 && again.created === 0 && webhookRows.length === 1 && webhookRows[0]!.kind === "sticker" && brief(webhookRows) === "skipped/sticker" && webhookRows[0]!.sourceUrl === null, brief(webhookRows));
      check("from Graph: one marker row", second.created === 1 && brief(await rowsOf(viaGraph)) === "skipped/sticker" && (await rowOf(viaGraph))?.kind === "sticker");
      check("found by discovery: one marker row", brief(await rowsOf(discovered)) === "skipped/sticker");
      const delta = since(before);
      check("no download and no model call for any of them", delta.cdn === 0 && delta.anthropic === 0 && delta.openRouter === 0, JSON.stringify(delta));
      check("a sticker renders as nothing", core.renderMessage({ senderType: "customer", messageText: "", createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [discovered] })).get(discovered), "burst").text === "");

      // The sync stores the like it sees afterwards as a blank row; its marker is what keeps it quiet.
      await storeMessage(conversationId, viaWebhook, "customer", "", new Date(Date.now() - 30_000));
      await storeMessage(conversationId, viaGraph, "customer", "", new Date(Date.now() - 20_000));
      const beforeLikes = mark();
      const likes = await claim(conversationId);
      const afterLikes = since(beforeLikes);
      check(
        "three thumbs-ups: none is claimed, none is looked up, nobody waits, nothing is written",
        likes.kind === "none" && afterLikes.threadReads === 0 && afterLikes.graphOther === 0 && afterLikes.anthropic === 0 && afterLikes.openRouter === 0 && (await attemptsOf(conversationId)).length === 0,
        JSON.stringify({ likes, afterLikes }),
      );
      const asked = await queue.loadBurstMedia(conversationId);
      check("they are known to the claim: each has a row", [viaWebhook, viaGraph, discovered].every((id) => asked?.byMessage.has(id) && asked.knownIds.has(id)));
    }

    // ── 7 ──
    section("7. a six-photo album");
    {
      const conversationId = await chat("album");
      const messageId = mid("album");
      let described = 0;
      anthropicReply = () => anthropicJson({ category: "product", description: `ფოტო ${++described}.`, visibleText: [], brandOrModelRead: null, sensitive: false });
      const before = mark();
      const captured = await media.captureFromWebhook({ event: event(messageId, [0, 1, 2, 3, 4, 5].map((i) => ({ type: "image", url: photoFile(`album-${i}`, smallPhoto) }))), conversationId, senderType: "customer" });
      await storeMessage(conversationId, messageId, "customer", PHOTO_PLACEHOLDER);
      await media.whenMediaIdle();
      const rows = await rowsOf(messageId);
      const delta = since(before);
      check("six rows: four understood, two over the limit", captured.created === 6 && brief(rows) === "done, done, done, done, skipped/over_limit, skipped/over_limit", brief(rows));
      check("four downloads and four model calls", delta.cdn === 4 && delta.anthropic === 4, JSON.stringify(delta));
      check("described in attachment order, one job, one notice", rows.slice(0, 4).map((row) => row.text).join(" ") === "ფოტო 1. ფოტო 2. ფოტო 3. ფოტო 4." && delta.settled.length === 1, rows.map((row) => row.text).join(" "));
    }

    // ── 9 ──
    section("9. a model that never answers");
    {
      const conversationId = await chat("hang");
      const voiceId = mid("hang-voice");
      const photoId = mid("hang-photo");
      openRouterReply = (signal) => hang(signal);
      anthropicReply = (signal) => hang(signal);
      const before = mark();
      const startedAt = Date.now();
      await media.captureFromWebhook({ event: event(voiceId, [{ type: "audio", url: voiceFile("hang") }]), conversationId, senderType: "customer" });
      await media.captureFromWebhook({ event: event(photoId, [{ type: "image", url: photoFile("hang", smallPhoto) }]), conversationId, senderType: "customer" });
      await storeMessage(conversationId, voiceId, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
      await sleep(400);
      const midway = core.mediaGate((await media.loadMediaByMessage({ messageIds: [voiceId, photoId] })).get(voiceId) ?? [], new Date());
      check("meanwhile the gate waits; it does not start a second job", midway.state === "wait" && midway.kick.length === 0 && midway.expire.length === 0, JSON.stringify(midway));
      const midwayClaim = await claim(conversationId);
      check("and so does the claim: a model that has not answered yet holds the burst, not the lease", midwayClaim.kind === "wait" && (await attemptsOf(conversationId)).length === 0, JSON.stringify(midwayClaim));
      await media.whenMediaIdle();
      const took = Date.now() - startedAt;
      const voice = await rowOf(voiceId);
      const photo = await rowOf(photoId);
      const delta = since(before);
      check("the voice note fails after both attempts", voice?.status === "failed" && voice.reason === "model_failed" && voice.attempts === 2 && voice.text === null && voice.sourceUrl === null, `${voice?.status}/${voice?.reason} attempts ${voice?.attempts}`);
      check("so does the photo (the SDK's abort is read as a timeout, not a crash)", photo?.status === "failed" && photo.reason === "model_failed" && photo.attempts === 2 && /in time/.test(photo.errorMessage ?? ""), `${photo?.status}/${photo?.reason} ${photo?.errorMessage}`);
      check("two model calls each, but each file downloaded once", delta.openRouter === 2 && delta.anthropic === 2 && delta.cdn === 2, JSON.stringify(delta));
      check(`bounded: both attempts' limits, not the provider's patience (${took} ms)`, took >= WAIT_MS * 0.6 * 2 - 200 && took < WAIT_MS * 2, `${took} ms`);
      const rendered = core.renderMessage({ senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [voiceId] })).get(voiceId), "burst");
      check("the bot is shown exactly today's placeholder", rendered.text === VOICE_PLACEHOLDER && rendered.voice.length === 0);
      const afterwards = await claim(conversationId);
      check(
        "and the claimed burst is exactly today's: the placeholder as its text, nothing spoken, no note for the prompt to explain beyond it",
        afterwards.kind === "claimed" && afterwards.burst.text === VOICE_PLACEHOLDER && afterwards.burst.spoken === "" && afterwards.burst.voice?.length === 0 && afterwards.burst.hasImage === false,
        JSON.stringify(afterwards),
      );
    }

    // ── 10 ──
    section("10. rows a dead process left behind");
    {
      const conversationId = await chat("stale");
      openRouterReply = () => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] });
      const tenMinutesAgo = new Date(Date.now() - 600_000);
      const seed = async (name: string, over: { attempts: number; startedAt: Date | null; createdAt?: Date }) => {
        const messageId = mid(name);
        await storeMessage(conversationId, messageId, "customer", VOICE_PLACEHOLDER, over.createdAt ?? tenMinutesAgo);
        const row = await prisma.messageMedia.create({
          data: { messageId, conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile(name), source: "webhook", attempts: over.attempts, startedAt: over.startedAt, createdAt: over.createdAt ?? tenMinutesAgo },
        });
        return { messageId, id: row.id };
      };
      const view = async (messageId: string): Promise<MediaView[]> => (await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId) ?? [];

      const viaGate = await seed("stale-gate", { attempts: 1, startedAt: tenMinutesAgo });
      const gate = core.mediaGate(await view(viaGate.messageId), new Date());
      check("the gate: started long ago, one try left → kick", gate.state === "wait" && gate.kick.join() === viaGate.messageId && gate.expire.length === 0, JSON.stringify(gate));
      if (gate.state === "wait") await media.advanceMedia(conversationId, { kick: gate.kick, expire: gate.expire, discover: [] });
      await media.whenMediaIdle();
      const kicked = await rowOf(viaGate.messageId);
      check("kicked, then done on its second attempt", kicked?.status === "done" && kicked.attempts === 2, `${kicked?.status}/${kicked?.reason} attempts ${kicked?.attempts}`);

      const spent = await seed("stale-spent", { attempts: 2, startedAt: tenMinutesAgo });
      const spentGate = core.mediaGate(await view(spent.messageId), new Date());
      check("the gate: started long ago, no try left → give up", spentGate.state === "wait" && spentGate.expire.join() === spent.id && spentGate.kick.length === 0, JSON.stringify(spentGate));
      const beforeExpire = mark();
      if (spentGate.state === "wait") await media.advanceMedia(conversationId, { kick: spentGate.kick, expire: spentGate.expire, discover: [] });
      const expired = await rowOf(spent.messageId);
      check("given up: failed/stale, URL dropped, the burst told", expired?.status === "failed" && expired.reason === "stale" && expired.sourceUrl === null && since(beforeExpire).settled.includes(conversationId), `${expired?.status}/${expired?.reason}`);

      const orphan = await seed("orphan", { attempts: 0, startedAt: null });
      const orphanGate = core.mediaGate(await view(orphan.messageId), new Date());
      check("the gate: never started in a whole deadline → give up", orphanGate.state === "wait" && orphanGate.expire.join() === orphan.id, JSON.stringify(orphanGate));
      if (orphanGate.state === "wait") await media.advanceMedia(conversationId, { kick: orphanGate.kick, expire: orphanGate.expire, discover: [] });
      await media.whenMediaIdle();
      const rescued = await rowOf(orphan.messageId);
      check("but a row this process never tried gets one job first, and is understood", rescued?.status === "done" && rescued.attempts === 1, `${rescued?.status}/${rescued?.reason}`);

      const bySweep = await seed("sweep", { attempts: 1, startedAt: tenMinutesAgo });
      const sweepSpent = await seed("sweep-spent", { attempts: 2, startedAt: tenMinutesAgo });
      const sweepOrphan = await seed("sweep-orphan", { attempts: 0, startedAt: null });
      const running = await seed("running-elsewhere", { attempts: 1, startedAt: new Date(), createdAt: new Date() });
      const ancient = await seed("ancient", { attempts: 0, startedAt: null, createdAt: new Date(Date.now() - 26 * 3_600_000) });
      const moved = await media.recoverStaleMedia();
      await media.whenMediaIdle();
      check("the sweep moved the four it should", moved === 4, `moved ${moved}`);
      check("the sweep: a try left → started again and done", (await rowOf(bySweep.messageId))?.status === "done" && (await rowOf(sweepOrphan.messageId))?.status === "done", `${brief(await rowsOf(bySweep.messageId))} | ${brief(await rowsOf(sweepOrphan.messageId))}`);
      check("the sweep: no try left, or older than a day → failed/stale", brief(await rowsOf(sweepSpent.messageId)) === "failed/stale" && brief(await rowsOf(ancient.messageId)) === "failed/stale", `${brief(await rowsOf(sweepSpent.messageId))} | ${brief(await rowsOf(ancient.messageId))}`);
      const untouched = await rowOf(running.messageId);
      check("a row inside its deadline (another process's job) is left alone", untouched?.status === "pending" && untouched.attempts === 1, `${untouched?.status} attempts ${untouched?.attempts}`);
      await prisma.messageMedia.update({ where: { id: running.id }, data: { status: "failed", reason: "stale", sourceUrl: null } });
    }

    // ── 11 ──
    section("11. an expired CDN URL");
    {
      const conversationId = await chat("expired");
      const psid = psidOf(conversationId);
      openRouterReply = () => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] });
      const expiredPath = (name: string) => {
        const path = `/v/${tag}/${name}.mp4`;
        files.set(path, { kind: "status", status: 403 });
        return cdnUrl(path, "cdn.fbsbx.com");
      };

      const reread = mid("reread");
      const freshUrl = voiceFile("fresh");
      threads.set(conversationId, [graphVoice(reread, psid, freshUrl)]);
      let before = mark();
      await media.captureFromWebhook({ event: event(reread, [{ type: "audio", url: expiredPath("expired-1") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      let delta = since(before);
      const ok = await rowOf(reread);
      check("403 → one Graph re-read → the fresh URL works → done", ok?.status === "done" && ok.attempts === 1 && delta.cdn === 2 && delta.threadReads === 1 && delta.openRouter === 1 && ok.sourceUrl === null, `${ok?.status}/${ok?.reason} ${JSON.stringify(delta)}`);

      const twice = mid("twice-expired");
      threads.set(conversationId, [graphVoice(twice, psid, expiredPath("expired-3"))]);
      before = mark();
      await media.captureFromWebhook({ event: event(twice, [{ type: "audio", url: expiredPath("expired-2") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      delta = since(before);
      const dead = await rowOf(twice);
      check("403 again on the re-read URL → failed/expired_url, no model call, no third try", dead?.status === "failed" && dead.reason === "expired_url" && delta.cdn === 2 && delta.threadReads === 1 && delta.openRouter === 0 && dead.sourceUrl === null, `${dead?.status}/${dead?.reason} ${JSON.stringify(delta)}`);

      const page = mid("html");
      const htmlPath = `/v/${tag}/login-page.mp4`;
      files.set(htmlPath, { kind: "bytes", bytes: Buffer.from("<!DOCTYPE html><html><body>Sorry, this content isn't available right now</body></html>") });
      threads.set(conversationId, [graphVoice(page, psid, freshUrl)]);
      before = mark();
      await media.captureFromWebhook({ event: event(page, [{ type: "audio", url: cdnUrl(htmlPath, "cdn.fbsbx.com") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      delta = since(before);
      check("an HTML page with status 200 is an expired link too, never sent to the model as audio", (await rowOf(page))?.status === "done" && delta.threadReads === 1 && delta.openRouter === 1 && !JSON.stringify(calls.openRouter.at(-1)).includes(Buffer.from("<!DOCTYPE").toString("base64").slice(0, 8)), `${brief(await rowsOf(page))} ${JSON.stringify(delta)}`);

      const gone = mid("gone");
      threads.set(conversationId, []);
      before = mark();
      await media.captureFromWebhook({ event: event(gone, [{ type: "audio", url: expiredPath("expired-4") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("expired and no longer in the thread → failed/expired_url", brief(await rowsOf(gone)) === "failed/expired_url" && since(before).openRouter === 0, brief(await rowsOf(gone)));
    }

    // ── 12 ──
    section("12. a transcript nobody can vouch for, and a clip with no speech");
    {
      const conversationId = await chat("unheard");
      const unheard = mid("unheard");
      openRouterReply = () => openRouterJson({ transcript: "მინდა ორი კამერა ხვალ", speech: "clear", language: "ka", uncertain: [] }, { audio: 0, video: 0 });
      let before = mark();
      await media.captureFromWebhook({ event: event(unheard, [{ type: "audio", url: voiceFile("unheard") }]), conversationId, senderType: "customer" });
      await storeMessage(conversationId, unheard, "customer", VOICE_PLACEHOLDER);
      await media.whenMediaIdle();
      const row = await rowOf(unheard);
      check("zero audio tokens, twice → failed/not_heard, and the invented text is not kept", row?.status === "failed" && row.reason === "not_heard" && row.text === null && row.attempts === 2 && since(before).openRouter === 2, `${row?.status}/${row?.reason} text=${row?.text}`);
      check("both calls' cost is on the row", Number(row?.costUsd) === 0.0008, String(row?.costUsd));
      check("the bot is shown today's placeholder", core.renderMessage({ senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [unheard] })).get(unheard), "burst").text === VOICE_PLACEHOLDER);

      const silent = mid("silent");
      openRouterReply = () => openRouterJson({ transcript: "", speech: "none", language: "other", uncertain: [] });
      before = mark();
      await media.captureFromWebhook({ event: event(silent, [{ type: "audio", url: voiceFile("silent") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      const silentRow = await rowOf(silent);
      check("no speech → failed/no_speech after one call", silentRow?.status === "failed" && silentRow.reason === "no_speech" && silentRow.attempts === 1 && since(before).openRouter === 1 && (silentRow.details as { speech?: string })?.speech === "none", `${silentRow?.status}/${silentRow?.reason}`);
      check("the bot is shown the no-speech note", core.renderMessage({ senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [silent] })).get(silent), "burst").text === "[ხმოვანი შეტყობინება; საუბარი არ ისმის — სთხოვეთ, გაიმეოროს ან ტექსტით მოგწეროთ]");

      const looped = mid("looped");
      openRouterReply = () => openRouterJson({ transcript: Array(6).fill("მინდა კამერა").join(" "), speech: "clear", language: "ka", uncertain: [] }, { audio: 2_000 });
      await media.captureFromWebhook({ event: event(looped, [{ type: "audio", url: voiceFile("looped") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("more words than fit in a quarter-second clip → failed/model_failed", brief(await rowsOf(looped)) === "failed/model_failed" && (await rowOf(looped))?.text === null, brief(await rowsOf(looped)));

      const garbled = mid("garbled");
      openRouterReply = () => openRouterJson("Sure! Here is the transcript: გამარჯობა");
      await media.captureFromWebhook({ event: event(garbled, [{ type: "audio", url: voiceFile("garbled") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("an answer that is not the schema's JSON → failed/model_failed, both calls' cost kept", brief(await rowsOf(garbled)) === "failed/model_failed" && Number((await rowOf(garbled))?.costUsd) === 0.0008, `${brief(await rowsOf(garbled))} ${(await rowOf(garbled))?.costUsd}`);
    }

    // ── 13 ──
    section("13. files that must not be read");
    {
      const conversationId = await chat("limits");
      const run = async (name: string, type: "image" | "audio", url: string) => {
        const messageId = mid(name);
        const before = mark();
        await media.captureFromWebhook({ event: event(messageId, [{ type, url }]), conversationId, senderType: "customer" });
        await media.whenMediaIdle();
        return { row: await rowOf(messageId), delta: since(before) };
      };
      const noModel = (delta: { anthropic: number; openRouter: number }) => delta.anthropic === 0 && delta.openRouter === 0;

      files.set(`/v/${tag}/declared-huge.jpg`, { kind: "declared", bytes: smallPhoto, declaredLength: 9 * 1024 * 1024 });
      const declared = await run("declared", "image", cdnUrl(`/v/${tag}/declared-huge.jpg`));
      check("a photo declared at 9 MB → failed/too_large, no model call", declared.row?.status === "failed" && declared.row.reason === "too_large" && noModel(declared.delta) && declared.row.attempts === 1, `${declared.row?.status}/${declared.row?.reason}`);

      files.set(`/v/${tag}/endless.mp4`, { kind: "stream", totalBytes: 64 * 1024 * 1024 });
      const bytesBefore = calls.streamedBytes;
      const streamed = await run("streamed", "audio", cdnUrl(`/v/${tag}/endless.mp4`, "cdn.fbsbx.com"));
      const pulled = calls.streamedBytes - bytesBefore;
      check("a clip with no declared size is cut off at the 4 MB limit as it arrives", streamed.row?.status === "failed" && streamed.row.reason === "too_large" && noModel(streamed.delta) && pulled <= 4 * 1024 * 1024 + 2 * 256 * 1024, `${streamed.row?.status}/${streamed.row?.reason}, ${pulled} bytes pulled`);

      files.set(`/v/${tag}/bomb.png`, { kind: "bytes", bytes: pngClaiming(30_000, 30_000) });
      const bomb = await run("bomb", "image", cdnUrl(`/v/${tag}/bomb.png`));
      check("a PNG claiming 900 megapixels is never decoded → failed/too_large, no model call", bomb.row?.status === "failed" && bomb.row.reason === "too_large" && noModel(bomb.delta), `${bomb.row?.status}/${bomb.row?.reason} ${bomb.row?.errorMessage}`);

      const long = await run("long", "audio", voiceFile("long", longClip()));
      check("a 200-second clip → failed/too_long, no model call", long.row?.status === "failed" && long.row.reason === "too_long" && noModel(long.delta), `${long.row?.status}/${long.row?.reason}`);

      files.set(`/v/${tag}/noise.jpg`, { kind: "bytes", bytes: Buffer.from(Array.from({ length: 4_096 }, (_, i) => (i * 37 + 11) % 251)) });
      const noise = await run("noise", "image", cdnUrl(`/v/${tag}/noise.jpg`));
      check("bytes that are no image format → failed/download_failed, the decoder never sees them", noise.row?.status === "failed" && noise.row.reason === "download_failed" && noModel(noise.delta), `${noise.row?.status}/${noise.row?.reason}`);

      const wrongKind = await run("photo-as-voice", "audio", photoFile("photo-as-voice", smallPhoto));
      check("a picture where a voice note should be → failed/download_failed, no model call", wrongKind.row?.status === "failed" && wrongKind.row.reason === "download_failed" && noModel(wrongKind.delta), `${wrongKind.row?.status}/${wrongKind.row?.reason}`);

      const elsewhere = await run("elsewhere", "image", `https://attacker.example/internal.jpg?oh=${SIGNATURE}`);
      check("a URL on another host is never requested → failed/download_failed", elsewhere.row?.status === "failed" && elsewhere.row.reason === "download_failed" && elsewhere.delta.cdn === 0 && noModel(elsewhere.delta), `${elsewhere.row?.status}/${elsewhere.row?.reason}`);
      const plainHttp = await run("plain-http", "image", `http://scontent.xx.fbcdn.net/v/${tag}/a.jpg?oh=${SIGNATURE}`);
      check("nor is an http:// one", plainHttp.row?.status === "failed" && plainHttp.row.reason === "download_failed" && plainHttp.delta.cdn === 0, `${plainHttp.row?.status}/${plainHttp.row?.reason}`);

      files.set(`/v/${tag}/moved.jpg`, { kind: "redirect" });
      const moved = await run("moved", "image", cdnUrl(`/v/${tag}/moved.jpg`));
      check("a redirect is refused, not followed → failed/download_failed after both attempts", moved.row?.status === "failed" && moved.row.reason === "download_failed" && moved.row.attempts === 2 && noModel(moved.delta), `${moved.row?.status}/${moved.row?.reason} attempts ${moved.row?.attempts}`);
      check('every CDN request was made with redirect: "error"', calls.cdn.length > 0 && calls.cdn.every((call) => call.redirect === "error"));
    }

    // ── 14 ──
    section("14. the owner's voice note");
    {
      const conversationId = await chat("owner");
      const messageId = mid("owner-voice");
      const hold = held(() => openRouterJson({ transcript: "ხვალ დილით მოგიტანთ", speech: "clear", language: "ka", uncertain: [] }));
      openRouterReply = hold.reply;
      // The customer asked half a minute ago; the owner answers by voice; the customer asks something else.
      // (Changed on purpose, PT-3 of the review: this section used to say that an owner's voice note is "not an answer
      // that silences the bot". It is one now, on positive evidence — a voice row from the Page, pending or heard — so the
      // question before it is the owner's, and what the bot answers is what the customer asked after it.)
      const question = mid("owner-question");
      await storeMessage(conversationId, question, "customer", "როდის მოიტანთ?", new Date(Date.now() - 30_000));
      const captured = await media.captureFromWebhook({ event: event(messageId, [{ type: "audio", url: voiceFile("owner") }], { echo: true }), conversationId, senderType: "page_human" });
      await storeMessage(conversationId, messageId, "page_human", "", new Date(Date.now() - 20_000));
      const followUp = mid("owner-follow-up");
      await storeMessage(conversationId, followUp, "customer", "და ბარათი?", new Date(Date.now() - 8_000));
      const early = core.mediaGate((await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId) ?? [], new Date());
      check("captured as the Page's, and the gate waits on it", captured.created === 1 && (await rowOf(messageId))?.senderType === "page_human" && early.state === "wait", JSON.stringify(early));
      const holding = await claim(conversationId);
      check(
        "an owner's voice note that is half transcribed already answers the question before it, and the question after it waits on the Page's media",
        holding.kind === "wait" &&
          holding.media !== undefined &&
          holding.ownerAnswered?.messageIds.join() === question &&
          holding.ownerAnswered.ownerMessageId === messageId &&
          (await attemptsOf(conversationId)).map((attempt) => `${attempt.replyingToMessageId}:${attempt.status}`).join() === `${question}:owner_answered`,
        JSON.stringify(holding),
      );
      await hold.started;
      hold.release();
      await media.whenMediaIdle();
      const row = await rowOf(messageId);
      check("transcribed", row?.status === "done" && row.text === "ხვალ დილით მოგიტანთ", `${row?.status}/${row?.reason}`);
      const rendered = core.renderMessage({ senderType: "page_human", messageText: "", createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId), "history");
      check("rendered for history: the owner's words in a note", rendered.text === "[ხმოვანი შეტყობინება, ავტომატურად გადაწერილი — შეიძლება შეცდომა ჰქონდეს]: «ხვალ დილით მოგიტანთ»" && rendered.voice[0] === "ხვალ დილით მოგიტანთ", rendered.text);
      check("the owner's voice is not the customer's: the phone gate does not read it", (await media.loadVoiceContext(conversationId, new Date(Date.now() - 3_600_000))).voiceTexts.length === 0);
      const answerable = await claim(conversationId);
      check(
        "once it is transcribed the question asked after it is claimed, and the one before it stays the owner's",
        answerable.kind === "claimed" && answerable.burst.messageIds.join() === followUp && (await attemptsOf(conversationId)).map((attempt) => `${attempt.replyingToMessageId}:${attempt.status}`).sort().join() === [`${question}:owner_answered`, `${followUp}:pending`].sort().join(),
        JSON.stringify(answerable),
      );
      if (answerable.kind === "claimed") {
        const shown = await chatHistory.loadChatHistory(conversationId, {
          excludeMessageIds: answerable.burst.messageIds,
          customerUntil: new Date(answerable.burst.claimedAt.getTime() + chatHistory.CLAIM_MARGIN_MS),
          mediaMode: "history",
        });
        const turn = shown.turns.find((candidate) => candidate.role === "assistant");
        check(
          "the model is shown it inside the owner's tag: what the owner said, as a machine heard it",
          turn?.content === '<owner when="today">[ხმოვანი შეტყობინება, ავტომატურად გადაწერილი — შეიძლება შეცდომა ჰქონდეს]: «ხვალ დილით მოგიტანთ»</owner>' && shown.ownerInThread && shown.mediaInThread && shown.ownerLines.length === 0,
          JSON.stringify(shown),
        );
        const untouched = await chatHistory.loadChatHistory(conversationId, { excludeMessageIds: answerable.burst.messageIds });
        check("asked without the media mode, as when BOT_MEDIA is off, the same owner row is only a note that something was sent", !untouched.turns.some((candidate) => candidate.content.includes("ხვალ დილით")) && !untouched.mediaInThread, JSON.stringify(untouched.turns));
      }
    }

    // ── the webhook handlers ──
    section("The webhook handlers capture before they store");
    {
      const conversationId = await chat("webhook");
      const psid = psidOf(conversationId);
      const customerEvent = (messageId: string, attachments: { type: string; url?: string; stickerId?: number }[], text?: string): MessengerEvent => ({
        sender: { id: psid },
        recipient: { id: PAGE },
        timestamp: Date.now(),
        message: {
          mid: messageId,
          ...(text ? { text } : {}),
          attachments: attachments.map((a) => ({ type: a.type, payload: { ...(a.url ? { url: a.url } : {}), ...(a.stickerId ? { sticker_id: a.stickerId } : {}) } })),
        },
      });
      // What the media table holds at the instant a row is written: the proof that capture comes first.
      const seenAtStore: Record<string, number> = {};
      const messageDelegate = prisma.message as unknown as { upsert: (args: { create: { messageId: string } }) => Promise<unknown>; createMany: (args: { data: { messageId: string }[] }) => Promise<unknown> };
      const originals = { upsert: messageDelegate.upsert, createMany: messageDelegate.createMany };
      messageDelegate.upsert = async function (this: unknown, args) {
        seenAtStore[args.create.messageId] = await prisma.messageMedia.count({ where: { messageId: args.create.messageId } });
        return originals.upsert.call(this, args);
      };
      messageDelegate.createMany = async function (this: unknown, args) {
        for (const row of args.data) seenAtStore[row.messageId] = await prisma.messageMedia.count({ where: { messageId: row.messageId } });
        return originals.createMany.call(this, args);
      };
      try {
        openRouterReply = () => openRouterJson({ transcript: "მინდა კამერა", speech: "clear", language: "ka", uncertain: [] });
        const voiceId = mid("wh-voice");
        const voiceEvent = customerEvent(voiceId, [{ type: "audio", url: voiceFile("wh-voice") }]);
        const before = mark();
        await Promise.all([webhook.handleMessengerEvent(PAGE, voiceEvent), webhook.handleMessengerEvent(PAGE, voiceEvent)]);
        await media.whenMediaIdle();
        const stored = await prisma.message.findUnique({ where: { messageId: voiceId } });
        check("a voice note from both apps at once: stored once, with today's placeholder as its text", stored?.messageText === VOICE_PLACEHOLDER && stored.senderType === "customer" && (await prisma.message.count({ where: { messageId: voiceId } })) === 1, stored?.messageText ?? "no row");
        check("its media rows existed before its message row did, and there is one of them and one model call", seenAtStore[voiceId] === 1 && brief(await rowsOf(voiceId)) === "done" && since(before).openRouter === 1, JSON.stringify({ seen: seenAtStore[voiceId], rows: brief(await rowsOf(voiceId)), calls: since(before).openRouter }));

        const captionId = mid("wh-caption");
        anthropicReply = () => anthropicJson({ category: "product", description: "კამერა.", visibleText: [], brandOrModelRead: null, sensitive: false });
        await webhook.handleMessengerEvent(PAGE, customerEvent(captionId, [{ type: "image", url: photoFile("wh-caption", smallPhoto) }], "ეს გაქვთ?"));
        await media.whenMediaIdle();
        const caption = await prisma.message.findUnique({ where: { messageId: captionId } });
        check("a photo with a caption: the caption is the text, the photo has its row, captured first", caption?.messageText === "ეს გაქვთ?" && seenAtStore[captionId] === 1 && brief(await rowsOf(captionId)) === "done", JSON.stringify({ text: caption?.messageText, seen: seenAtStore[captionId] }));

        const likeId = mid("wh-like");
        const beforeLike = mark();
        await webhook.handleMessengerEvent(PAGE, customerEvent(likeId, [{ type: "image", url: photoFile("wh-like", smallPhoto), stickerId: 369239263222822 }]));
        check(
          "a thumbs-up from a customer we know: a marker row, no message row, nothing downloaded or described",
          brief(await rowsOf(likeId)) === "skipped/sticker" && (await prisma.message.count({ where: { messageId: likeId } })) === 0 && since(beforeLike).cdn === 0 && since(beforeLike).anthropic === 0,
          brief(await rowsOf(likeId)),
        );

        const stranger = mid("wh-stranger-like");
        const beforeStranger = mark();
        await webhook.handleMessengerEvent(PAGE, { ...customerEvent(stranger, [{ type: "image", stickerId: 369239263222822 }]), sender: { id: `${tag}-unknown-psid` } });
        check(
          "from somebody the database has never seen: nothing at all — no row, no lookup of a new conversation",
          (await rowsOf(stranger)).length === 0 && since(beforeStranger).graphOther === 0 && (await prisma.conversation.count({ where: { participantPsid: `${tag}-unknown-psid` } })) === 0,
          JSON.stringify(since(beforeStranger)),
        );

        // The owner's own voice note, through the real echo handler with its real dependencies.
        const echoOf = (messageId: string, appId: string): MessengerEvent => ({
          sender: { id: PAGE },
          recipient: { id: psid },
          timestamp: Date.now(),
          message: { mid: messageId, is_echo: true, app_id: appId, attachments: [{ type: "audio", payload: { url: voiceFile(`echo-${messageId.slice(-6)}`) } }] },
        });
        const echoId = mid("wh-echo");
        const beforeEcho = mark();
        const outcome = await webhook.handlePageEcho(PAGE, echoOf(echoId, INBOX_APP));
        await media.whenMediaIdle();
        const echoed = await prisma.message.findUnique({ where: { messageId: echoId } });
        check(
          "the owner's voice note from the Page inbox: stored as the Page's, its media captured first and transcribed",
          outcome === "stored" && echoed?.senderType === "page_human" && seenAtStore[echoId] === 1 && brief(await rowsOf(echoId)) === "done" && (await rowOf(echoId))?.senderType === "page_human" && since(beforeEcho).openRouter === 1,
          JSON.stringify({ outcome, seen: seenAtStore[echoId], rows: brief(await rowsOf(echoId)) }),
        );
        const ours = mid("wh-echo-own");
        const beforeOurs = mark();
        const ourOutcome = await webhook.handlePageEcho(PAGE, echoOf(ours, OUR_APP));
        check("the bot's own app's echo is never captured or stored", ourOutcome === "own_app" && (await rowsOf(ours)).length === 0 && (await prisma.message.count({ where: { messageId: ours } })) === 0 && since(beforeOurs).cdn === 0);
      } finally {
        messageDelegate.upsert = originals.upsert;
        messageDelegate.createMany = originals.createMany;
      }

      // BOT_MEDIA off: the handler is what it was.
      process.env.BOT_MEDIA = "0";
      try {
        const offVoice = mid("wh-off-voice");
        const beforeOff = mark();
        await webhook.handleMessengerEvent(PAGE, customerEvent(offVoice, [{ type: "audio", url: voiceFile("wh-off") }]));
        const offLike = mid("wh-off-like");
        await webhook.handleMessengerEvent(PAGE, customerEvent(offLike, [{ type: "image", stickerId: 369239263222822 }]));
        const offEcho = mid("wh-off-echo");
        await webhook.handlePageEcho(PAGE, echoOf0(offEcho));
        await media.whenMediaIdle();
        check(
          "with BOT_MEDIA off a voice note is stored with the placeholder and no row of any kind is written; a like is dropped before any lookup",
          (await prisma.message.findUnique({ where: { messageId: offVoice } }))?.messageText === VOICE_PLACEHOLDER &&
            (await rowsOf(offVoice)).length === 0 &&
            (await rowsOf(offLike)).length === 0 &&
            (await rowsOf(offEcho)).length === 0 &&
            since(beforeOff).cdn === 0 &&
            since(beforeOff).openRouter === 0,
          JSON.stringify(since(beforeOff)),
        );
      } finally {
        process.env.BOT_MEDIA = "1";
      }

      function echoOf0(messageId: string): MessengerEvent {
        return { sender: { id: PAGE }, recipient: { id: psid }, timestamp: Date.now(), message: { mid: messageId, is_echo: true, app_id: INBOX_APP, attachments: [{ type: "audio", payload: { url: voiceFile("wh-off-echo") } }] } };
      }
    }

    // ── 15 ──
    section("15. the bot's own photo, echoed back");
    {
      const conversationId = await chat("own");
      anthropicReply = () => anthropicJson({ category: "product", description: "არ უნდა აღიწეროს.", visibleText: [], brandOrModelRead: null, sensitive: false });
      const before = mark();

      const echoFirst = mid("echo-first");
      await media.captureFromWebhook({ event: event(echoFirst, [{ type: "image", url: photoFile("own-1", smallPhoto) }], { echo: true }), conversationId, senderType: "page_human" });
      const pendingFirst = await rowOf(echoFirst);
      // The bot's row lands after the echo, as it does when the Send API returns late.
      await storeMessage(conversationId, echoFirst, "page_bot", "[photo] Solar camera (sku=solar-4g)", new Date(), { sentByBot: true });
      await media.whenMediaIdle();
      check("echo before the bot's row: held back, then skipped/own_send", pendingFirst?.status === "pending" && brief(await rowsOf(echoFirst)) === "skipped/own_send" && (await rowOf(echoFirst))?.sourceUrl === null, brief(await rowsOf(echoFirst)));

      const rowFirst = mid("row-first");
      await storeMessage(conversationId, rowFirst, "page_bot", "[photo] Solar camera (sku=solar-4g)", new Date(), { sentByBot: true });
      await media.captureFromWebhook({ event: event(rowFirst, [{ type: "image", url: photoFile("own-2", smallPhoto) }], { echo: true }), conversationId, senderType: "page_human" });
      check("the bot's row first: skipped/own_send at once", brief(await rowsOf(rowFirst)) === "skipped/own_send");

      const viaGraph = mid("own-graph");
      await storeMessage(conversationId, viaGraph, "page_bot", "[photo] Solar camera (sku=solar-4g)");
      await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphPhoto(viaGraph, PAGE, [photoFile("own-3", smallPhoto)])] });
      const viaLog = mid("own-log");
      await prisma.botReplyAttempt.create({ data: { channel: "messenger", conversationId, replyingToMessageId: `${viaLog}-asked`, status: "sent", sentMessageId: viaLog } });
      await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphPhoto(viaLog, PAGE, [photoFile("own-4", smallPhoto)])] });
      await media.whenMediaIdle();
      check("seen in a thread read: the bot's row, or its reply log, marks it as its own", brief(await rowsOf(viaGraph)) === "skipped/own_send" && brief(await rowsOf(viaLog)) === "skipped/own_send", `${brief(await rowsOf(viaGraph))} | ${brief(await rowsOf(viaLog))}`);
      const delta = since(before);
      check("none of them was downloaded or described", delta.cdn === 0 && delta.anthropic === 0, JSON.stringify(delta));

      const ownerPhoto = mid("owner-photo");
      anthropicReply = () => anthropicJson({ category: "packaging_or_label", description: "კამერის კოლოფი.", visibleText: [], brandOrModelRead: null, sensitive: false });
      await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphPhoto(ownerPhoto, PAGE, [photoFile("owner-photo", smallPhoto)])] });
      await storeMessage(conversationId, ownerPhoto, "page_human", "");
      await media.whenMediaIdle();
      const owner = await rowOf(ownerPhoto);
      const text = (calls.anthropic.at(-1)!.messages as { content: { type: string; text?: string }[] }[])[0]!.content.find((block) => block.type === "text")?.text ?? "";
      check("a photo a person sent from the Page is described, and the describer is told who sent it", owner?.status === "done" && owner.senderType === "page_human" && text.includes("the shop's own Page"), `${owner?.status}/${owner?.reason}`);
    }

    // ── 16 ──
    section("16. the hourly limit and the daily budget");
    {
      const conversationId = await chat("limits-hour");
      anthropicReply = () => anthropicJson({ category: "product", description: "კამერა.", visibleText: [], brandOrModelRead: null, sensitive: false });
      await prisma.messageMedia.createMany({
        data: Array.from({ length: 11 }, (_, i) => ({ messageId: `${tag}-m-earlier-${i}`, conversationId, position: 0, kind: "image", senderType: "customer", status: "done", text: "ადრინდელი", source: "webhook" })),
      });
      const twelfth = mid("twelfth");
      const before = mark();
      await media.captureFromWebhook({ event: event(twelfth, [{ type: "image", url: photoFile("h-1", smallPhoto) }, { type: "image", url: photoFile("h-2", smallPhoto) }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("11 in the last hour: the 12th is understood, the 13th is over the limit", brief(await rowsOf(twelfth)) === "done, skipped/over_limit" && since(before).anthropic === 1, brief(await rowsOf(twelfth)));
      const another = await chat("limits-other-chat");
      const elsewhere = mid("other-chat");
      await media.captureFromWebhook({ event: event(elsewhere, [{ type: "image", url: photoFile("h-3", smallPhoto) }]), conversationId: another, senderType: "customer" });
      await media.whenMediaIdle();
      check("the limit is per chat", brief(await rowsOf(elsewhere)) === "done");

      const spender = await prisma.messageMedia.create({ data: { messageId: `${tag}-m-spender`, conversationId: another, position: 0, kind: "audio", senderType: "customer", status: "done", source: "webhook", costUsd: 1 } });
      const overBudget = mid("over-budget");
      const beforeBudget = mark();
      await media.captureFromWebhook({ event: event(overBudget, [{ type: "audio", url: voiceFile("budget") }, { type: "image", url: photoFile("budget", smallPhoto) }]), conversationId: another, senderType: "customer" });
      await media.whenMediaIdle();
      const delta = since(beforeBudget);
      check("a dollar spent in the last day: skipped/budget, nothing downloaded", brief(await rowsOf(overBudget)) === "skipped/budget, skipped/budget" && delta.cdn === 0 && delta.openRouter === 0 && delta.anthropic === 0, brief(await rowsOf(overBudget)));

      // Captured while there was budget, run after it was spent.
      const lateBudget = mid("late-budget");
      await prisma.messageMedia.create({ data: { messageId: lateBudget, conversationId: another, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("late-budget"), source: "webhook" } });
      media.kickUnderstanding(lateBudget);
      await media.whenMediaIdle();
      check("a row captured before the budget ran out ends skipped/budget when its job starts", brief(await rowsOf(lateBudget)) === "skipped/budget" && since(beforeBudget).openRouter === 0, brief(await rowsOf(lateBudget)));
      await prisma.messageMedia.delete({ where: { id: spender.id } });

      process.env.BOT_MEDIA_DAILY_USD = "0.000001";
      const tinyBudget = mid("tiny-budget");
      await media.captureFromWebhook({ event: event(tinyBudget, [{ type: "image", url: photoFile("tiny-budget", smallPhoto) }]), conversationId: another, senderType: "customer" });
      process.env.BOT_MEDIA_DAILY_USD = "1";
      check("BOT_MEDIA_DAILY_USD sets the budget", brief(await rowsOf(tinyBudget)) === "skipped/budget", brief(await rowsOf(tinyBudget)));
    }

    // ── 18 ──
    section("18. the switches");
    {
      const conversationId = await chat("switches");
      const psid = psidOf(conversationId);
      openRouterReply = () => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] });
      anthropicReply = () => anthropicJson({ category: "product", description: "კამერა.", visibleText: [], brandOrModelRead: null, sensitive: false });
      const known = mid("known");
      await media.captureFromWebhook({ event: event(known, [{ type: "audio", url: voiceFile("known") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      const blank = mid("blank");
      await storeMessage(conversationId, blank, "customer", "", new Date(Date.now() - 60_000));
      threads.set(conversationId, [graphVoice(blank, psid, voiceFile("blank"))]);
      const stale = await prisma.messageMedia.create({ data: { messageId: mid("off-stale"), conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("off-stale"), source: "webhook", attempts: 1, startedAt: new Date(Date.now() - 600_000), createdAt: new Date(Date.now() - 600_000) } });

      process.env.BOT_MEDIA = "0";
      const before = mark();
      const off = mid("off");
      const viaWebhook = await media.captureFromWebhook({ event: event(off, [{ type: "audio", url: voiceFile("off") }, { type: "image", url: photoFile("off", smallPhoto) }]), conversationId, senderType: "customer" });
      const viaGraph = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphVoice(blank, psid, voiceFile("blank"))] });
      await media.discoverMedia(conversationId, [blank]);
      media.kickUnderstanding(stale.messageId);
      await media.advanceMedia(conversationId, { kick: [stale.messageId], expire: [stale.id], discover: [blank] });
      const recovered = await media.recoverStaleMedia();
      await media.whenMediaIdle();
      const delta = since(before);
      check("BOT_MEDIA off: no row is written by the webhook, a thread read or discovery", viaWebhook.created === 0 && viaGraph.created === 0 && (await rowsOf(off)).length === 0 && (await rowsOf(blank)).length === 0);
      check("nothing is fetched and no stuck row is touched", delta.cdn === 0 && delta.threadReads === 0 && delta.openRouter === 0 && delta.anthropic === 0 && recovered === 0 && (await prisma.messageMedia.findUnique({ where: { id: stale.id } }))?.status === "pending", JSON.stringify(delta));
      const loaded = await media.loadMediaByMessage({ conversationId });
      const voiceContext = await media.loadVoiceContext(conversationId, new Date(Date.now() - 3_600_000));
      check("existing rows are not read either, so every reader sees today's text", loaded.size === 0 && voiceContext.voiceTexts.length === 0 && media.mediaEnabled() === false && media.mediaEnabled("image") === false);
      check("with no media the stored placeholder is the burst text, byte for byte", core.renderMessage({ senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }, loaded.get(known), "burst").text === VOICE_PLACEHOLDER);
      process.env.BOT_MEDIA = "1";
      check("switched back on, the rows are there again", (await media.loadMediaByMessage({ conversationId })).get(known)?.[0]?.status === "done");
      await prisma.messageMedia.update({ where: { id: stale.id }, data: { status: "failed", reason: "stale", sourceUrl: null } });

      delete process.env.BOT_MEDIA_VOICE;
      const defaults = mid("defaults");
      await media.captureFromWebhook({ event: event(defaults, [{ type: "audio", url: voiceFile("defaults") }, { type: "image", url: photoFile("defaults", smallPhoto) }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("voice has its own switch, off until the live format check: with the photo switch on the photo is understood and the voice note is skipped/disabled", media.mediaEnabled("audio") === false && media.mediaEnabled("image") === true && brief(await rowsOf(defaults)) === "skipped/disabled, done", brief(await rowsOf(defaults)));
      process.env.BOT_MEDIA_VOICE = "1";
      process.env.BOT_MEDIA_IMAGES = "off";
      const noPhotos = mid("no-photos");
      await media.captureFromWebhook({ event: event(noPhotos, [{ type: "audio", url: voiceFile("no-photos") }, { type: "image", url: photoFile("no-photos", smallPhoto) }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      process.env.BOT_MEDIA_IMAGES = "1";
      check("BOT_MEDIA_IMAGES off: the voice note is understood, the photo is skipped/disabled", brief(await rowsOf(noPhotos)) === "done, skipped/disabled", brief(await rowsOf(noPhotos)));

      // Dark by default: the code ships with every switch off, and photos need two of them.
      const keep = { media: process.env.BOT_MEDIA, images: process.env.BOT_MEDIA_IMAGES, voice: process.env.BOT_MEDIA_VOICE };
      const setSwitches = (values: { media?: string; images?: string; voice?: string }) => {
        for (const [name, value] of [["BOT_MEDIA", values.media], ["BOT_MEDIA_IMAGES", values.images], ["BOT_MEDIA_VOICE", values.voice]] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      };
      const state = () => [media.mediaEnabled(), media.mediaEnabled("image"), media.mediaEnabled("audio")].join();
      setSwitches({});
      const unset = state();
      const darkBefore = mark();
      const darkId = mid("dark");
      const dark = await media.captureFromWebhook({ event: event(darkId, [{ type: "image", url: photoFile("dark", smallPhoto) }, { type: "audio", url: voiceFile("dark") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("with nothing set every switch reads off: no row, no download, no model call", unset === "false,false,false" && dark.created === 0 && (await rowsOf(darkId)).length === 0 && since(darkBefore).cdn === 0 && since(darkBefore).anthropic === 0 && since(darkBefore).openRouter === 0, unset);
      setSwitches({ images: "1", voice: "1" });
      check("the kind switches alone do nothing without BOT_MEDIA", state() === "false,false,false", state());
      setSwitches({ media: "1" });
      const mediaOnly = mid("media-only");
      await media.captureFromWebhook({ event: event(mediaOnly, [{ type: "image", url: photoFile("media-only", smallPhoto) }, { type: "audio", url: voiceFile("media-only") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      check("BOT_MEDIA alone records the attachments as skipped/disabled and understands none", state() === "true,false,false" && brief(await rowsOf(mediaOnly)) === "skipped/disabled, skipped/disabled", `${state()} ${brief(await rowsOf(mediaOnly))}`);
      setSwitches({ media: "1", images: "1" });
      check("photos need BOT_MEDIA and BOT_MEDIA_IMAGES; voice still waits for its own", state() === "true,true,false", state());
      setSwitches({ media: keep.media, images: keep.images, voice: keep.voice });

      const switchedLate = mid("switched-late");
      await prisma.messageMedia.create({ data: { messageId: switchedLate, conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("switched-late"), source: "webhook" } });
      delete process.env.BOT_MEDIA_VOICE;
      media.kickUnderstanding(switchedLate);
      await media.whenMediaIdle();
      process.env.BOT_MEDIA_VOICE = "1";
      check("a kind switched off after capture ends skipped/disabled, not pending forever", brief(await rowsOf(switchedLate)) === "skipped/disabled", brief(await rowsOf(switchedLate)));
    }

    // ── 19 ──
    section("19. the bot's own switches stop photo and voice understanding too");
    {
      // An owner who switches the bot off, for everyone or for the chat he is handling himself, expects no model to be
      // reading that chat: no download, no model call, no spend, and no row that would hide the message for good.
      const rowsIn = (conversationId: string) => prisma.messageMedia.count({ where: { conversationId } });
      const quiet = (delta: ReturnType<typeof since>) => delta.anthropic === 0 && delta.openRouter === 0 && delta.cdn === 0 && delta.threadReads === 0 && delta.graphOther === 0;

      // The chat's own switch.
      const offChat = await chat("switched-off");
      await prisma.conversation.update({ where: { conversationId: offChat }, data: { botEnabled: false } });
      const before = mark();
      const fromWebhook = await media.captureFromWebhook({ event: event(mid("off-photo"), [{ type: "image", url: photoFile("off-photo") }]), conversationId: offChat, senderType: "customer" });
      const fromEcho = await media.captureFromWebhook({ event: event(mid("off-echo"), [{ type: "audio", url: voiceFile("off-echo") }], { echo: true }), conversationId: offChat, senderType: "page_human" });
      const graphMessages = [graphPhoto(mid("off-graph"), psidOf(offChat), [photoFile("off-graph")], new Date(), "")];
      threads.set(offChat, graphMessages);
      const fromGraph = await media.captureFromGraph({ conversationId: offChat, pageId: PAGE, messages: graphMessages });
      await media.discoverMedia(offChat, [mid("off-discover")]);
      await media.whenMediaIdle();
      check(
        "a chat the bot is switched off for: nothing is recorded (webhook, echo, thread read, discovery), nothing is downloaded, described, transcribed or read from Graph",
        fromWebhook.created + fromEcho.created + fromGraph.created === 0 && (await rowsIn(offChat)) === 0 && quiet(since(before)),
        JSON.stringify({ created: [fromWebhook.created, fromEcho.created, fromGraph.created], rows: await rowsIn(offChat), ...since(before) }),
      );

      // A row captured while the bot was on, and the bot switched off since: left exactly as it is, by the job and by the sweep.
      const laterChat = await chat("switched-off-later");
      const pendingId = mid("pending-then-off");
      await prisma.messageMedia.create({ data: { messageId: pendingId, conversationId: laterChat, position: 0, kind: "image", senderType: "customer", status: "pending", sourceUrl: photoFile("pending-then-off"), source: "webhook", createdAt: new Date(Date.now() - 10_000) } });
      await prisma.conversation.update({ where: { conversationId: laterChat }, data: { botEnabled: false } });
      const beforeLater = mark();
      media.kickUnderstanding(pendingId);
      await media.whenMediaIdle();
      await media.recoverStaleMedia();
      await media.whenMediaIdle();
      const left = await rowOf(pendingId);
      check(
        "a pending row of a chat switched off since is not started, not retried, not given up on, not downloaded, not described — by its job or by the sweep",
        left?.status === "pending" && left.attempts === 0 && left.startedAt === null && quiet(since(beforeLater)),
        JSON.stringify({ row: left && { status: left.status, attempts: left.attempts, startedAt: left.startedAt }, ...since(beforeLater) }),
      );
      await prisma.conversation.update({ where: { conversationId: laterChat }, data: { botEnabled: true } });
      media.kickUnderstanding(pendingId);
      await media.whenMediaIdle();
      check("switched back on, the same row is understood: nothing was lost for good", (await rowOf(pendingId))?.status === "done", brief(await rowsOf(pendingId)));

      // The global switch. This database has no bot_enabled_global row (the script never writes it), which reads as off,
      // as it does in the claim: with the seam off, a chat whose own switch is on is still not read.
      media.skipGlobalFlagForMedia(false);
      try {
        const onChat = await chat("global-off");
        const beforeGlobal = mark();
        const capturedGlobal = await media.captureFromWebhook({ event: event(mid("global-off"), [{ type: "image", url: photoFile("global-off") }]), conversationId: onChat, senderType: "customer" });
        await media.whenMediaIdle();
        check(
          "the global switch off: the same capture on a chat whose own switch is on records nothing and calls nothing",
          capturedGlobal.created === 0 && (await rowsIn(onChat)) === 0 && quiet(since(beforeGlobal)),
          JSON.stringify({ created: capturedGlobal.created, rows: await rowsIn(onChat), ...since(beforeGlobal) }),
        );
      } finally {
        media.skipGlobalFlagForMedia(true);
      }
      const controlChat = await chat("global-control");
      const controlId = mid("control");
      const controlCapture = await media.captureFromWebhook({ event: event(controlId, [{ type: "image", url: photoFile("control") }]), conversationId: controlChat, senderType: "customer" });
      await media.whenMediaIdle();
      check("and with the bot on the same capture is written and understood", controlCapture.created === 1 && (await rowOf(controlId))?.status === "done", brief(await rowsOf(controlId)));
    }

    // ── more ──
    section("Refusals, sensitive photos, provider errors");
    {
      const conversationId = await chat("models");
      const photoRun = async (name: string) => {
        const messageId = mid(name);
        const before = mark();
        await media.captureFromWebhook({ event: event(messageId, [{ type: "image", url: photoFile(name, smallPhoto) }]), conversationId, senderType: "customer" });
        await storeMessage(conversationId, messageId, "customer", PHOTO_PLACEHOLDER);
        await media.whenMediaIdle();
        return { messageId, row: await rowOf(messageId), delta: since(before) };
      };

      anthropicReply = () => anthropicJson("I can't help with describing this image.", { stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms", explanation: null } });
      const refused = await photoRun("refused");
      check("the model declines → failed/refused, one call, no retry", refused.row?.status === "failed" && refused.row.reason === "refused" && refused.row.attempts === 1 && refused.delta.anthropic === 1 && refused.row.text === null && /general_harms/.test(refused.row.errorMessage ?? ""), `${refused.row?.status}/${refused.row?.reason} ${refused.row?.errorMessage}`);
      check("what the declined call cost still counts toward the budget", Number(refused.row?.costUsd) === 0.004, String(refused.row?.costUsd));

      anthropicReply = () => anthropicJson({ category: "document", description: "პირადობის მოწმობა: გიორგი ბერიძე, 01024012345.", visibleText: ["გიორგი ბერიძე", "01024012345"], brandOrModelRead: null, sensitive: true });
      const sensitive = await photoRun("sensitive");
      const kept = JSON.stringify(sensitive.row);
      check("an ID photo: nothing the model read is stored", sensitive.row?.status === "done" && sensitive.row.text === "პირადი დოკუმენტი ან გადახდის მონაცემები" && !kept.includes("ბერიძე") && !kept.includes("01024012345") && (sensitive.row.details as { sensitive?: boolean })?.sensitive === true, kept);
      const shown = core.renderMessage({ senderType: "customer", messageText: PHOTO_PLACEHOLDER, createdTime: new Date() }, (await media.loadMediaByMessage({ messageIds: [sensitive.messageId] })).get(sensitive.messageId), "burst");
      check("the bot is told only that it was one", shown.text === "[ფოტო: პირადი დოკუმენტი ან გადახდის მონაცემები; დეტალები არ იკითხება]", shown.text);

      anthropicReply = () => anthropicJson('{"category":"product","description":"შეწყვეტილი', { stop_reason: "max_tokens" });
      const cut = await photoRun("cut-off");
      check("an answer cut off mid-JSON → retried, then failed/model_failed", cut.row?.status === "failed" && cut.row.reason === "model_failed" && cut.delta.anthropic === 2 && Number(cut.row.costUsd) === 0.008, `${cut.row?.status}/${cut.row?.reason} calls ${cut.delta.anthropic}`);

      anthropicReply = () => json({ type: "error", error: { type: "invalid_request_error", message: "image exceeds 5 MB maximum" } }, 400, { "request-id": "req_fake" });
      const invalid = await photoRun("invalid");
      check("a 400 will fail the same way again → failed/model_failed after one call", invalid.row?.status === "failed" && invalid.row.reason === "model_failed" && invalid.delta.anthropic === 1 && invalid.row.attempts === 1, `${invalid.row?.status}/${invalid.row?.reason} calls ${invalid.delta.anthropic}`);

      let overloaded = 0;
      anthropicReply = () => (++overloaded === 1 ? json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529, { "request-id": "req_fake" }) : anthropicJson({ category: "product", description: "კამერა.", visibleText: [], brandOrModelRead: null, sensitive: false }));
      const retried = await photoRun("overloaded");
      check("a 529 is worth a second try → done on attempt 2, the photo downloaded once", retried.row?.status === "done" && retried.row.attempts === 2 && retried.delta.anthropic === 2 && retried.delta.cdn === 1, `${retried.row?.status}/${retried.row?.reason} attempts ${retried.row?.attempts}`);

      process.env.BOT_LLM_PROVIDER = "openrouter";
      openRouterReply = () => openRouterJson({ category: "screenshot", description: "აპის ეკრანი შეცდომით.", visibleText: ["Device offline"], brandOrModelRead: null, sensitive: false }, { cost: 0.0011 });
      const fallback = await photoRun("openrouter-photo");
      delete process.env.BOT_LLM_PROVIDER;
      const request = calls.openRouter.at(-1)!;
      const part = ((request.messages as { content: unknown }[])[1]!.content as { type: string; image_url?: { url: string } }[]).find((p) => p.type === "image_url");
      check("with the bot rolled back to OpenRouter the photo goes to Gemini there", fallback.row?.status === "done" && fallback.row.text === "აპის ეკრანი შეცდომით." && fallback.delta.anthropic === 0 && fallback.delta.openRouter === 1 && !!part?.image_url?.url.startsWith("data:image/jpeg;base64,") && Number(fallback.row.costUsd) === 0.0011, `${fallback.row?.status}/${fallback.row?.reason}`);

      openRouterReply = () => json({ error: { message: "Provider returned error", code: 400, metadata: { provider_name: "Google", raw: "Unsupported audio format: m4a" } } }, 400);
      const voiceId = mid("bad-format");
      const before = mark();
      await media.captureFromWebhook({ event: event(voiceId, [{ type: "audio", url: voiceFile("bad-format") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      const badFormat = await rowOf(voiceId);
      check("the endpoint refusing the audio format → failed/model_failed with the provider's reason, one call", badFormat?.status === "failed" && badFormat.reason === "model_failed" && since(before).openRouter === 1 && /Unsupported audio format/.test(badFormat.errorMessage ?? ""), `${badFormat?.status}/${badFormat?.reason} ${badFormat?.errorMessage}`);

      process.env.BOT_MEDIA_AUDIO_PART = "adts";
      process.env.BOT_MEDIA_VOICE_PROVIDER = "google-ai-studio";
      openRouterReply = () => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] });
      const adtsId = mid("adts");
      await media.captureFromWebhook({ event: event(adtsId, [{ type: "audio", url: voiceFile("adts") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      process.env.BOT_MEDIA_AUDIO_PART = "input_audio:m4a";
      delete process.env.BOT_MEDIA_VOICE_PROVIDER;
      const adtsRequest = calls.openRouter.at(-1)!;
      const adtsPart = ((adtsRequest.messages as { content: unknown }[])[1]!.content as { type: string; input_audio?: { data: string; format: string } }[]).find((p) => p.type === "input_audio")?.input_audio;
      const adtsBytes = adtsPart ? Buffer.from(adtsPart.data, "base64") : Buffer.alloc(0);
      check("BOT_MEDIA_AUDIO_PART=adts sends the clip rewrapped as raw AAC, to the pinned provider only", (await rowOf(adtsId))?.status === "done" && adtsPart?.format === "aac" && adtsBytes[0] === 0xff && adtsBytes[1] === 0xf1 && adtsBytes.length === 639 && JSON.stringify(adtsRequest.provider) === JSON.stringify({ only: ["google-ai-studio"], allow_fallbacks: false }), `${adtsPart?.format} ${adtsBytes.length} ${JSON.stringify(adtsRequest.provider)}`);

      process.env.BOT_MEDIA_AUDIO_PART = "mp3-please";
      const typoId = mid("typo");
      const beforeTypo = mark();
      await media.captureFromWebhook({ event: event(typoId, [{ type: "audio", url: voiceFile("typo") }]), conversationId, senderType: "customer" });
      await media.whenMediaIdle();
      process.env.BOT_MEDIA_AUDIO_PART = "input_audio:m4a";
      check("a mistyped BOT_MEDIA_AUDIO_PART fails the row instead of silently sending the default", brief(await rowsOf(typoId)) === "failed/model_failed" && since(beforeTypo).openRouter === 0, brief(await rowsOf(typoId)));
    }

    section("Two at a time");
    {
      const conversationId = await chat("parallel");
      const hold = held(() => openRouterJson({ transcript: "გამარჯობა", speech: "clear", language: "ka", uncertain: [] }));
      openRouterReply = hold.reply;
      calls.maxInFlight = 0;
      const ids = [mid("p1"), mid("p2"), mid("p3"), mid("p4")];
      for (const [i, id] of ids.entries()) await media.captureFromWebhook({ event: event(id, [{ type: "audio", url: voiceFile(`parallel-${i}`) }]), conversationId, senderType: "customer" });
      await hold.started;
      await sleep(300);
      const midway = await prisma.messageMedia.findMany({ where: { messageId: { in: ids } } });
      check("four voice notes at once: two are being understood, two wait their turn unstarted", calls.inFlight === 2 && midway.filter((row) => row.startedAt !== null).length === 2 && midway.every((row) => row.status === "pending"), `in flight ${calls.inFlight}, started ${midway.filter((row) => row.startedAt !== null).length}`);
      hold.release();
      await media.whenMediaIdle();
      const finished = await prisma.messageMedia.findMany({ where: { messageId: { in: ids } } });
      check("all four finish, never more than two model calls in flight", finished.every((row) => row.status === "done") && calls.maxInFlight === 2, `max in flight ${calls.maxInFlight}, ${brief(finished)}`);
    }

    section("Readers that never throw");
    {
      const conversationId = conversationIds[0]!;
      const delegate = prisma.messageMedia as unknown as Record<string, unknown>;
      const originals = { findMany: delegate.findMany, count: delegate.count, createMany: delegate.createMany, aggregate: delegate.aggregate };
      const broken = () => {
        throw new Error('relation "message_media" does not exist');
      };
      let threw = "";
      let results: { loaded: number; voice: number; captured: number; viaGraph: number; recovered: number } | null = null;
      const lost = mid("no-table-discover");
      let afterDiscovery: MediaView[] = [];
      const beforeLost = mark();
      try {
        Object.assign(delegate, { findMany: broken, count: broken, createMany: broken, aggregate: broken });
        const loaded = await media.loadMediaByMessage({ conversationId });
        const byIds = await media.loadMediaByMessage({ messageIds: ["x"] });
        const voice = await media.loadVoiceContext(conversationId, new Date(0));
        const captured = await media.captureFromWebhook({ event: event(mid("no-table"), [{ type: "audio", url: voiceFile("no-table") }]), conversationId, senderType: "customer" });
        const viaGraph = await media.captureFromGraph({ conversationId, pageId: PAGE, messages: [graphVoice(mid("no-table-graph"), "psid", voiceFile("no-table-graph"))] });
        await media.advanceMedia(conversationId, { kick: ["x"], expire: ["y"], discover: [] });
        const recovered = await media.recoverStaleMedia();
        results = { loaded: loaded.size + byIds.size, voice: voice.voiceTexts.length + voice.writtenText.length, captured: captured.created, viaGraph: viaGraph.created, recovered };
        // The claim would ask for this message's discovery again on every look, forever.
        await media.discoverMedia(conversationId, [lost]);
        afterDiscovery = (await media.loadMediaByMessage({ messageIds: [lost] })).get(lost) ?? [];
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      } finally {
        Object.assign(delegate, originals);
      }
      check("with the table missing nothing throws: every reader is empty and every writer writes nothing", threw === "" && results !== null && Object.values(results).every((value) => value === 0), threw || JSON.stringify(results));
      check("the failure is logged once per kind, not once per call", logged.filter((line) => line.includes("reading message_media failed")).length === 1, String(logged.filter((line) => line.includes("failed, the bot carries on")).length));
      check(
        "a discovery that cannot be recorded is remembered, so the burst that asked stops waiting",
        afterDiscovery.length === 1 && afterDiscovery[0]!.status === "failed" && afterDiscovery[0]!.reason === "discovery_failed" && core.mediaGate(afterDiscovery, new Date()).state === "ready" && since(beforeLost).settled.includes(conversationId),
        JSON.stringify(afterDiscovery),
      );

      // Reads work, writes do not: a give-up and a job's claim cannot be stored.
      const stuck = await prisma.messageMedia.create({
        data: { messageId: mid("unwritable"), conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("unwritable"), source: "webhook", attempts: 2, startedAt: new Date(Date.now() - 600_000), createdAt: new Date(Date.now() - 600_000) },
      });
      const unclaimable = await prisma.messageMedia.create({
        data: { messageId: mid("unclaimable"), conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("unclaimable"), source: "webhook" },
      });
      const updateMany = delegate.updateMany;
      let seen: MediaView[] = [];
      try {
        delegate.updateMany = broken;
        const gate = core.mediaGate((await media.loadMediaByMessage({ messageIds: [stuck.messageId] })).get(stuck.messageId) ?? [], new Date());
        if (gate.state === "wait") await media.advanceMedia(conversationId, { kick: gate.kick, expire: gate.expire, discover: [] });
        media.kickUnderstanding(unclaimable.messageId);
        await media.whenMediaIdle();
        seen = [...(await media.loadMediaByMessage({ messageIds: [stuck.messageId, unclaimable.messageId] })).values()].flat();
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      } finally {
        delegate.updateMany = updateMany;
      }
      const inTable = await prisma.messageMedia.findMany({ where: { id: { in: [stuck.id, unclaimable.id] } } });
      check(
        "a give-up or a claim the database refuses is remembered too: the gate sees both rows as over",
        threw === "" && seen.length === 2 && seen.every((row) => row.status === "failed" && row.reason === "stale") && core.mediaGate(seen, new Date()).state === "ready" && inTable.every((row) => row.status === "pending"),
        threw || JSON.stringify(seen.map((row) => `${row.status}/${row.reason}`)),
      );
      await prisma.messageMedia.updateMany({ where: { id: { in: [stuck.id, unclaimable.id] } }, data: { status: "failed", reason: "stale", sourceUrl: null } });
      const settledInTable = [...(await media.loadMediaByMessage({ messageIds: [stuck.messageId] })).values()].flat();
      check("once the table has the row's final state, the table is what is read", settledInTable.length === 1 && settledInTable[0]!.id === stuck.id && settledInTable[0]!.status === "failed");
    }

    section("A job that hangs past its deadline");
    {
      const conversationId = await chat("hung-job");
      const messageId = mid("hung-job");
      // Ignores the abort signal: the one thing the job's own limits cannot end.
      let answer!: (response: Response) => void;
      openRouterReply = () => new Promise<Response>((resolve) => (answer = resolve));
      await media.captureFromWebhook({ event: event(messageId, [{ type: "audio", url: voiceFile("hung-job") }]), conversationId, senderType: "customer" });
      await sleep(WAIT_MS + 300);
      const stuck = (await media.loadMediaByMessage({ messageIds: [messageId] })).get(messageId) ?? [];
      const gate = core.mediaGate(stuck, new Date());
      check("past the deadline with a try left, the gate asks for a kick", gate.state === "wait" && gate.kick.join() === messageId && stuck[0]?.status === "pending", JSON.stringify(gate));
      const before = mark();
      if (gate.state === "wait") await media.advanceMedia(conversationId, { kick: gate.kick, expire: gate.expire, discover: [] });
      const givenUp = await rowOf(messageId);
      check("its job is still registered, so it is given up instead: failed/stale, and the burst is told", givenUp?.status === "failed" && givenUp.reason === "stale" && since(before).settled.includes(conversationId), `${givenUp?.status}/${givenUp?.reason}`);
      answer(openRouterJson({ transcript: "გვიანი პასუხი", speech: "clear", language: "ka", uncertain: [] }));
      await media.whenMediaIdle();
      const late = await rowOf(messageId);
      check("the answer that arrives afterwards changes nothing", late?.status === "failed" && late.reason === "stale" && late.text === null && logged.some((line) => line.includes("result dropped")), `${late?.status}/${late?.reason} ${late?.text}`);
    }

    section("No signed URL anywhere");
    {
      const rows = await prisma.messageMedia.findMany({ where: { conversationId: { startsWith: tag } } });
      const terminal = rows.filter((row) => row.status !== "pending");
      check(`all ${rows.length} rows are settled`, terminal.length === rows.length, brief(rows.filter((row) => row.status === "pending")));
      check("no settled row keeps its URL", terminal.every((row) => row.sourceUrl === null));
      check("no row's text, details or error holds a URL signature", !JSON.stringify(rows).includes(SIGNATURE));
      check(`none of the ${logged.length} log lines holds one either`, logged.length > 20 && !logged.some((line) => line.includes(SIGNATURE) || line.includes("fake-page-token") || line.includes("fake-openrouter-key") || line.includes("fake-anthropic-key")), logged.find((line) => line.includes(SIGNATURE))?.slice(0, 200) ?? "");
      check("no transcript or description was logged", !logged.some((line) => line.includes("555 12 34 56") || line.includes("ბერიძე") || line.includes("თეთრი გარე კამერა")));
    }

    section("Three voice notes in a row: the second lands while the first is being answered");
    {
      // The sequence of 6 Nov. V1 is claimed and its turn starts; V2 lands during it; the bot's reply R
      // is written; the queue then drains what is left. Two voice notes store the same placeholder text,
      // so the drain used to read V2 as "the same button tapped again" and skip it.
      const sequence = async (name: string, v2Media: boolean) => {
        const conversationId = await chat(name);
        const v1 = mid(`${name}-v1`);
        const v2 = mid(`${name}-v2`);
        const reply = mid(`${name}-reply`);
        await storeMessage(conversationId, v1, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 60_000));
        await prisma.messageMedia.create({ data: { messageId: v1, conversationId, position: 0, kind: "audio", senderType: "customer", status: "done", text: "პირველი ხმოვანი", details: { speech: "clear", language: "ka", uncertain: [], seconds: 3 }, source: "webhook" } });
        await prisma.botReplyAttempt.create({ data: { channel: "messenger", conversationId, replyingToMessageId: v1, status: "sent", sentMessageId: reply, createdAt: new Date(Date.now() - 50_000) } });
        await storeMessage(conversationId, v2, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 45_000));
        if (v2Media) {
          await prisma.messageMedia.create({ data: { messageId: v2, conversationId, position: 0, kind: "audio", senderType: "customer", status: "done", text: "მეორე ხმოვანი", details: { speech: "clear", language: "ka", uncertain: [], seconds: 3 }, source: "webhook" } });
        }
        await storeMessage(conversationId, reply, "page_bot", "პასუხი პირველზე", new Date(Date.now() - 40_000), { sentByBot: true });
        return { conversationId, v2, outcome: await claim(conversationId) };
      };
      const withMedia = await sequence("repeat-media", true);
      check(
        "the second voice note is claimed and answered, with its own transcript",
        withMedia.outcome.kind === "claimed" && withMedia.outcome.burst.messageIds.join() === withMedia.v2 && withMedia.outcome.burst.spoken === "მეორე ხმოვანი" && !(await attemptsOf(withMedia.conversationId)).some((attempt) => attempt.status === "skipped_repeat"),
        JSON.stringify(withMedia.outcome),
      );
      const plain = await sequence("repeat-plain", false);
      const plainAttempts = await attemptsOf(plain.conversationId);
      check(
        "the control: the same two messages with no media row for the second are a repeat tap, skipped as they always were",
        plain.outcome.kind === "none" && plainAttempts.find((attempt) => attempt.replyingToMessageId === plain.v2)?.status === "skipped_repeat",
        JSON.stringify({ outcome: plain.outcome.kind, attempts: plainAttempts.map((a) => a.status) }),
      );
    }

    section("The character cap counts what the model will read");
    {
      const conversationId = await chat("cap");
      const long = "ა".repeat(1_400);
      const ids: string[] = [];
      for (const secondsAgo of [30, 20, 10]) {
        const messageId = mid(`cap-${secondsAgo}`);
        ids.push(messageId);
        await storeMessage(conversationId, messageId, "customer", "", new Date(Date.now() - secondsAgo * 1_000));
        await prisma.messageMedia.create({ data: { messageId, conversationId, position: 0, kind: "audio", senderType: "customer", status: "done", text: long, details: { speech: "clear", language: "ka", uncertain: [], seconds: 120 }, source: "webhook" } });
      }
      const outcome = await claim(conversationId);
      check(
        "three transcripts of 1,400 characters are 4,000 characters once rendered: the burst is the newest two, and under the cap",
        outcome.kind === "claimed" && outcome.burst.messageIds.join() === `${ids[1]},${ids[2]}` && outcome.burst.text.length <= queue.MAX_BURST_CHARS && outcome.burst.voice?.length === 2,
        outcome.kind === "claimed" ? `${outcome.burst.messageIds.length} messages, ${outcome.burst.text.length} chars` : outcome.kind,
      );
    }

    section("scheduleBurstReply carries out what a media wait needs, and the settled handler looks again");
    {
      check("the queue registered a settled handler when it loaded", typeof queueHandler === "function");
      const conversationId = await chat("advance");
      const messageId = mid("advance");
      await storeMessage(conversationId, messageId, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
      // A row a dead process left behind: never started, ten seconds old, and no job for it in this process.
      await prisma.messageMedia.create({ data: { messageId, conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", sourceUrl: voiceFile("advance"), source: "webhook", createdAt: new Date(Date.now() - 10_000) } });
      openRouterReply = () => openRouterJson({ transcript: "მოგვიანებით დაგირეკავთ", speech: "clear", language: "ka", uncertain: [] });
      const before = mark();
      await queue.scheduleBurstReply(conversationId, skip);
      const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      check("it did not claim: a wait, with a timer armed and no attempt row", timers?.has(conversationId) === true && (await attemptsOf(conversationId)).length === 0, `timer ${timers?.has(conversationId)}`);
      const started = Date.now();
      while (Date.now() - started < 8_000 && (await rowOf(messageId))?.status === "pending") await sleep(25);
      await media.whenMediaIdle();
      const after = await rowOf(messageId);
      check(
        "and the job it needed was started, detached: the row is understood without anyone else kicking it",
        after?.status === "done" && after.text === "მოგვიანებით დაგირეკავთ" && since(before).openRouter === 1,
        `${after?.status}/${after?.reason} ${JSON.stringify(since(before))}`,
      );
      check("its end told the settled handler", since(before).settled.includes(conversationId));
      if (timers?.has(conversationId)) {
        clearTimeout(timers.get(conversationId));
        timers.delete(conversationId);
      }

      // The queue's own handler, called as a finished job calls it: the conversation is looked at again, at once.
      const client = prisma as unknown as { $transaction: (...args: unknown[]) => Promise<unknown> };
      const realTransaction = client.$transaction;
      let transactions = 0;
      client.$transaction = function (this: unknown, ...args: unknown[]) {
        transactions += 1;
        return realTransaction.apply(this, args);
      };
      try {
        queueHandler?.(conversationId);
        await sleep(400);
      } finally {
        client.$transaction = realTransaction;
      }
      check("the queue's handler makes a claim of the conversation right away (and, with the global switch off, nothing more)", transactions >= 1 && (await attemptsOf(conversationId)).length === 0, `${transactions} claim transactions`);
    }

    section("A wait that has gone on too long ends");
    {
      const conversationId = await chat("overdue");
      const messageId = mid("overdue");
      await storeMessage(conversationId, messageId, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
      // Being understood right now, as far as the rows can tell: a job that never answers and never ends.
      await prisma.messageMedia.create({ data: { messageId, conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", attempts: 1, startedAt: new Date(), source: "webhook" } });
      const clocks = (globalThis as unknown as { __tnluMediaWaitSince?: Map<string, number> }).__tnluMediaWaitSince;
      await queue.scheduleBurstReply(conversationId, skip);
      check("a claim that waits on media starts the hold clock", typeof clocks?.get(conversationId) === "number" && (await queue.loadBurstMedia(conversationId))?.overdue === false, String(clocks?.get(conversationId)));
      const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      if (timers?.has(conversationId)) {
        clearTimeout(timers.get(conversationId));
        timers.delete(conversationId);
      }
      const stillWaiting = await claim(conversationId);
      check("while the clock is young the burst waits for its media", stillWaiting.kind === "wait" && (await attemptsOf(conversationId)).length === 0, JSON.stringify(stillWaiting));
      // The plan's budget (25 s with BOT_MEDIA_HOLD_MAX_MS unset), not twice two row deadlines. The relations, not the literal
      // alone: BOT_MEDIA_WAIT_MS is 3 s in this script and 30 s in the app, and the hold is tighter than either way.
      check(
        "the hold ends by the plan's budget: 25 s by default, never longer than ten minutes",
        queue.MEDIA_HOLD_MAX_MS === 25_000 && queue.MEDIA_HOLD_MAX_MS <= 10 * 60_000 && queue.MEDIA_HOLD_MAX_MS < 2 * core.MAX_ATTEMPTS * 30_000,
        String(queue.MEDIA_HOLD_MAX_MS),
      );
      clocks?.set(conversationId, Date.now() - queue.MEDIA_HOLD_MAX_MS + 1_000);
      const justShort = await claim(conversationId);
      check(
        "one second short of the limit the burst is still held",
        (await queue.loadBurstMedia(conversationId))?.overdue === false && justShort.kind === "wait" && (await attemptsOf(conversationId)).length === 0,
        JSON.stringify(justShort),
      );
      clocks?.set(conversationId, Date.now() - queue.MEDIA_HOLD_MAX_MS - 1_000);
      const late = await queue.loadBurstMedia(conversationId);
      const overdue = await claim(conversationId);
      check(
        "past the limit it is answered with what is known: today's placeholder, not silence",
        late?.overdue === true && overdue.kind === "claimed" && overdue.burst.text === VOICE_PLACEHOLDER && overdue.burst.spoken === "",
        JSON.stringify(overdue),
      );
      // The attempt ends; the next look finds nothing to answer, and the clock stops.
      await prisma.botReplyAttempt.updateMany({ where: { conversationId }, data: { status: "sent" } });
      await queue.scheduleBurstReply(conversationId, skip);
      check("once the burst is answered or left, the clock is gone", clocks?.has(conversationId) === false, String(clocks?.get(conversationId)));
      await prisma.messageMedia.updateMany({ where: { conversationId }, data: { status: "failed", reason: "stale" } });
    }

    section("What the owner answered while a photo was being understood is not forgotten");
    {
      const conversationId = await chat("owner-wait");
      const typedAnswer = "მიღებულია, ხვალ მოგიტანთ";
      const committed = mid("owner-wait-commit");
      await storeMessage(conversationId, committed, "customer", "ვიყიდი ერთს, ნომერი 555 77 88 99, თბილისი", new Date(Date.now() - 60_000));
      await storeMessage(conversationId, mid("owner-wait-answer"), "page_human", typedAnswer, new Date(Date.now() - 40_000));
      const voiceId = mid("owner-wait-voice");
      await storeMessage(conversationId, voiceId, "customer", "", new Date(Date.now() - 20_000));
      await prisma.messageMedia.create({ data: { messageId: voiceId, conversationId, position: 0, kind: "audio", senderType: "customer", status: "pending", attempts: 1, startedAt: new Date(), source: "webhook" } });
      classifierVerdict = { committed: true, sku: `${tag}-cam`, quantity: 1, customerName: null, customerPhone: "555 77 88 99", deliveryAddress: "თბილისი", evidenceQuote: "ვიყიდი ერთს", confidence: 0.99 };
      const classifierBefore = classifierTranscripts.length;
      await queue.scheduleBurstReply(conversationId, skip);
      // Long enough for a net that was going to run to have read the chat and booked it.
      await sleep(1_000);
      const attempts = await attemptsOf(conversationId);
      const order = (await ordersOf(conversationId))[0];
      // R2-SILENT-RACE-1. This check used to expect the net to book the committed message at once, from the transcript it had when the
      // owner answered. The voice note after his answer is the customer writing again: the turn that answers it, once it is understood,
      // reads the whole thread and books (and its own net is the backstop), so a net that books now would write from a reading that turn is
      // about to replace. What is still true, and checked here: the owner's answer is recorded and not forgotten.
      check(
        "the burst waits for the voice note, what the owner already answered is recorded, and the net does not book from a reading that predates the voice note",
        attempts.length === 1 && attempts[0]!.replyingToMessageId === committed && attempts[0]!.status === "owner_answered" && classifierTranscripts.length === classifierBefore && order === undefined,
        JSON.stringify({ attempts: attempts.map((a) => a.status), classifier: classifierTranscripts.length - classifierBefore, phone: order?.customerPhone }),
      );
      classifierVerdict = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
      const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      if (timers?.has(conversationId)) {
        clearTimeout(timers.get(conversationId));
        timers.delete(conversationId);
      }
      await prisma.messageMedia.updateMany({ where: { conversationId }, data: { status: "failed", reason: "stale" } });
    }

    section("What the owner answers while a voice note is still being transcribed is read with its transcript");
    {
      // The customer wrote, then sent a voice note that says what they want; the owner answered 2 s after the note, before it
      // was transcribed. The claim stamps both messages as the owner's at once, and the sale safety net reads them once:
      // before, it read "[voice message]", found no commitment, and nothing ever looked at those rows again.
      const conversationId = await chat("owner-voice-answer");
      // Short: the clip is a quarter of a second, and a transcript with more words than fit in it is refused.
      const transcript = "ვიყიდი ერთს, გიორგი ბერიძე, ვაკე";
      const ownerLine = "გასაგებია, მისამართი?";
      const hold = held(() => openRouterJson({ transcript, speech: "clear", language: "ka", uncertain: [] }));
      openRouterReply = hold.reply;
      const first = mid("ova-text");
      const voiceId = mid("ova-voice");
      await storeMessage(conversationId, first, "customer", "გამარჯობა, კამერა მაინტერესებს", new Date(Date.now() - 34_000));
      await media.captureFromWebhook({ event: event(voiceId, [{ type: "audio", url: voiceFile("ova") }]), conversationId, senderType: "customer" });
      await storeMessage(conversationId, voiceId, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 2_300));
      await hold.started;
      await storeMessage(conversationId, mid("ova-owner"), "page_human", ownerLine, new Date(Date.now() - 300));
      classifierVerdict = { committed: true, sku: `${tag}-cam`, quantity: 1, customerName: "გიორგი ბერიძე", customerPhone: null, deliveryAddress: "თბილისი, ვაკე, ჭავჭავაძის 5", evidenceQuote: "ვიყიდი ერთს", confidence: 0.99 };
      const classifierBefore = classifierTranscripts.length;
      await queue.scheduleBurstReply(conversationId, skip);
      await sleep(400);
      const stamped = (await attemptsOf(conversationId)).map((attempt) => attempt.status).join();
      check(
        "the owner's line answered both messages at once, and the net waits: it has not read '[voice message]'",
        stamped === "owner_answered,owner_answered" && classifierTranscripts.length === classifierBefore && (await ordersOf(conversationId)).length === 0,
        JSON.stringify({ stamped, classifier: classifierTranscripts.length - classifierBefore }),
      );
      hold.release();
      await media.whenMediaIdle();
      const started = Date.now();
      while (Date.now() - started < 8_000 && !((await ordersOf(conversationId))[0]?.notes ?? "").includes("Owner answered in the chat")) await sleep(25);
      const readOnce = classifierTranscripts.slice(classifierBefore);
      const order = (await ordersOf(conversationId))[0];
      check(
        "once the transcript lands the net runs, once, and reads it as the customer's words",
        readOnce.length === 1 && readOnce[0]!.includes("CUSTOMER: გამარჯობა, კამერა მაინტერესებს\n(voice message, auto-transcribed) ვიყიდი ერთს, გიორგი ბერიძე, ვაკე") && !readOnce[0]!.includes("[voice message]"),
        readOnce[0],
      );
      check(
        "and the order the customer dictated is booked, with the owner's words on it",
        order?.status === "pending" && (order.notes ?? "").includes(`Owner answered in the chat: «${ownerLine}»`),
        JSON.stringify(order && { status: order.status, notes: order.notes }),
      );
      classifierVerdict = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
      const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      if (timers?.has(conversationId)) {
        clearTimeout(timers.get(conversationId));
        timers.delete(conversationId);
      }
    }

    section("A whole turn with a voice note, as the model is shown it");
    {
      const reply = await import("../src/lib/bot/reply");
      const priorProvider = process.env.BOT_LLM_PROVIDER;
      // Without an Anthropic route the bot's model is OpenRouter's, which this script's network serves.
      process.env.BOT_LLM_PROVIDER = "openrouter";
      const heardRow = (messageId: string, conversationId: string, text: string, senderType = "customer") =>
        prisma.messageMedia.create({ data: { messageId, conversationId, position: 0, kind: "audio", senderType, status: "done", text, details: { speech: "clear", language: "ka", uncertain: [], seconds: 4 }, source: "webhook" } });
      const claimedBurst = async (conversationId: string) => {
        const outcome = await claim(conversationId);
        if (outcome.kind !== "claimed") throw new Error(`expected a claimed burst, got ${outcome.kind}`);
        return outcome.burst;
      };
      const lastUser = (request: (typeof botRequests)[number] | undefined) => String([...(request?.messages ?? [])].reverse().find((message) => message.role === "user")?.content ?? "");
      try {
        // ── an English voice note, with earlier voice notes (the customer's and the owner's) in the thread ──
        const english = await chat("turn");
        const h1 = mid("turn-h1");
        const h1Reply = mid("turn-h1-reply");
        await storeMessage(english, h1, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 300_000));
        await heardRow(h1, english, "გამარჯობა, მაინტერესებს მზის კამერა");
        await prisma.botReplyAttempt.create({ data: { channel: "messenger", conversationId: english, replyingToMessageId: h1, status: "sent", sentMessageId: h1Reply, createdAt: new Date(Date.now() - 295_000) } });
        await storeMessage(english, h1Reply, "page_bot", "გამარჯობა! რა გაინტერესებთ?", new Date(Date.now() - 290_000), { sentByBot: true });
        const ownerVoice = mid("turn-owner-voice");
        await storeMessage(english, ownerVoice, "page_human", "", new Date(Date.now() - 250_000));
        await heardRow(ownerVoice, english, "კარგი, ხვალ მოგიტანთ", "page_human");
        const current = mid("turn-current");
        await storeMessage(english, current, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
        await heardRow(current, english, "Hello, how much is the camera?");
        const burst = await claimedBurst(english);
        botScript = [{ text: "The camera is 120 GEL and in stock. Shall I order one for you?" }];
        const requestsBefore = botRequests.length;
        const sentBefore = sentMessages.length;
        const answered = await reply.replyToMessage(english, burst);
        const request = botRequests[requestsBefore];
        const system = String(request?.messages[0]?.content ?? "");
        const history = (request?.messages ?? []).slice(1, -1);
        check(
          "the reply is sent, in English: the language is read from what was said, not from the Georgian note around it",
          answered && sentMessages.length === sentBefore + 1 && sentMessages.at(-1)!.text === "The camera is 120 GEL and in stock. Shall I order one for you?" && system.includes("The customer wrote in English, so reply in English."),
          JSON.stringify({ answered, sent: sentMessages.length - sentBefore }),
        );
        check(
          "the model is told what the notes are, and is shown the voice note as a note: the transcript inside, never loose",
          system.includes("PHOTOS AND VOICE MESSAGES:") && lastUser(request) === burst.text && lastUser(request).includes("«Hello, how much is the camera?»"),
          lastUser(request),
        );
        check(
          "the thread before it reads the same way: the customer's earlier voice note, and the owner's inside the owner's tag",
          history.some((message) => message.role === "user" && String(message.content).includes("«გამარჯობა, მაინტერესებს მზის კამერა»")) &&
            history.some((message) => message.role === "assistant" && String(message.content).includes('<owner when="') && String(message.content).includes("«კარგი, ხვალ მოგიტანთ»</owner>")),
          JSON.stringify(history.map((message) => message.content)),
        );
        const sentAttempt = (await attemptsOf(english)).find((attempt) => attempt.replyingToMessageId === current);
        check("the attempt ends sent, and the bot's own reply is stored as its own", sentAttempt?.status === "sent" && (await prisma.message.findUnique({ where: { messageId: sentMessages.at(-1)!.mid } }))?.senderType === "page_bot", sentAttempt?.status);

        // ── a number heard in a voice note: read back first, saved after ──
        const phoneChat = await chat("turn-phone");
        const spoken = "მინდა კამერა, ჩემი ნომერია 555 12 34 56, თბილისი, ტესტის ქუჩა 1";
        const voiceMessage = mid("turn-phone-voice");
        await storeMessage(phoneChat, voiceMessage, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
        await heardRow(voiceMessage, phoneChat, spoken);
        const orderCall = { name: "record_order", args: { items: [{ sku: `${tag}-cam`, quantity: 1 }], customerName: "ნინო", customerPhone: "555 12 34 56", deliveryAddress: "თბილისი, ტესტის ქუჩა 1", customerQuote: "მინდა კამერა" } };
        const readBack = "ნომერი 555 12 34 56 და მისამართი თბილისი, ტესტის ქუჩა 1 სწორია? 😊";
        // The classifier agrees the customer committed: the safety net would book it if the gate let it.
        classifierVerdict = { committed: true, sku: `${tag}-cam`, quantity: 1, customerName: "ნინო", customerPhone: "555 12 34 56", deliveryAddress: "თბილისი, ტესტის ქუჩა 1", evidenceQuote: "მინდა კამერა", confidence: 0.99 };
        classifierTranscripts.length = 0;
        botScript = [{ toolCalls: [orderCall] }, { text: readBack }];
        const firstBurst = await claimedBurst(phoneChat);
        const firstStart = botRequests.length;
        await reply.replyToMessage(phoneChat, firstBurst);
        const toolMessage = botRequests[firstStart + 1]?.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(String(message.content)) as { ok?: boolean; needsConfirmation?: boolean }).at(-1);
        check(
          "the model tries to book at once: the tool says to read the number back, and nothing is saved",
          toolMessage?.ok === false && toolMessage.needsConfirmation === true && (await ordersOf(phoneChat)).length === 0,
          JSON.stringify(toolMessage),
        );
        check(
          "and its read-back, written in this very turn, does not make the number confirmed: the safety net, run after the reply is stored, books nothing either",
          sentMessages.at(-1)!.text === readBack && classifierTranscripts.length === 1 && (await ordersOf(phoneChat)).length === 0,
          `${classifierTranscripts.length} classifier calls, ${(await ordersOf(phoneChat)).length} orders`,
        );
        check(
          "the safety net was shown the voice note as machine-written words, never the note's own wrapper",
          classifierTranscripts[0]?.includes("(voice message, auto-transcribed) მინდა კამერა, ჩემი ნომერია") === true && !classifierTranscripts[0]!.includes("[ხმოვანი შეტყობინება"),
          classifierTranscripts[0],
        );

        // The customer answers in writing, a moment after the bot's message. A new turn reads the chat again.
        const yes = mid("turn-phone-yes");
        const readBackAt = (await prisma.message.findUnique({ where: { messageId: sentMessages.at(-1)!.mid } }))!.createdTime;
        await storeMessage(phoneChat, yes, "customer", "კი, სწორია", new Date(readBackAt.getTime() + 50));
        await sleep(5_300);
        botScript = [{ toolCalls: [orderCall] }, { text: "შეკვეთა მიღებულია ✅ ხვალ მოგიტანთ." }];
        const secondBurst = await claimedBurst(phoneChat);
        await reply.replyToMessage(phoneChat, secondBurst);
        const order = (await ordersOf(phoneChat))[0];
        check(
          "after the customer has answered, the same call books it: with the number, and the customer's words marked as spoken",
          secondBurst.messageIds.join() === yes && order?.customerPhone === "555 12 34 56" && order.evidenceQuote === `${tools.VOICE_QUOTE_MARK} მინდა კამერა` && sentMessages.at(-1)!.text === "შეკვეთა მიღებულია ✅ ხვალ მოგიტანთ.",
          JSON.stringify({ burst: secondBurst.messageIds, phone: order?.customerPhone, quote: order?.evidenceQuote }),
        );
      } finally {
        classifierVerdict = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
        botScript = [];
        if (priorProvider === undefined) delete process.env.BOT_LLM_PROVIDER;
        else process.env.BOT_LLM_PROVIDER = priorProvider;
      }
    }

    section("The path production takes: read the thread, then claim, then answer");
    {
      // A customer's message that the webhook never captured the photo of: it is a typed caption, stored
      // with no media row. The thread read that sits in front of every claim is what finds the photo
      // (review item 14), and the claim after it must know of what the read just captured.
      const priorProvider = process.env.BOT_LLM_PROVIDER;
      process.env.BOT_LLM_PROVIDER = "openrouter";
      const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
      try {
        const conversationId = await chat("prod");
        const psid = psidOf(conversationId);
        const messageId = mid("prod-caption");
        const caption = "ეს მოდელი გაქვთ?";
        const at = new Date(Date.now() - 20_000);
        await storeMessage(conversationId, messageId, "customer", caption, at);
        threads.set(conversationId, [graphPhoto(messageId, psid, [photoFile("prod-photo", smallPhoto)], at, caption)]);
        const description = "თეთრი გარე კამერა.";
        const hold = held(() => openRouterJson({ category: "product", description, visibleText: [], brandOrModelRead: null, sensitive: false }));
        openRouterReply = hold.reply;
        const answer = "ეს მოდელი გვაქვს, 120 ₾-ია. გნებავთ შეკვეთა?";
        botScript = [{ text: answer }];
        const readsBefore = calls.threadReads.length;
        const sentBefore = sentMessages.length;

        await queue.scheduleBurstReply(conversationId, skip);
        // The read and its capture are detached: wait for the model to be asked, or fail instead of hanging.
        const asked = await Promise.race([hold.started.then(() => true), sleep(8_000).then(() => false)]);
        const photoRow = await rowOf(messageId);
        const read = calls.threadReads.slice(readsBefore).find((entry) => entry.conversationId === conversationId);
        check(
          "the thread read before the claim asks for the attachments, and what it finds becomes a media row before anything is claimed",
          asked && read?.fields === core.THREAD_MEDIA_FIELDS && photoRow?.kind === "image" && photoRow.source === "graph" && photoRow.status === "pending",
          JSON.stringify({ fields: read?.fields, row: photoRow ? `${photoRow.kind}/${photoRow.source}/${photoRow.status}` : null }),
        );
        check(
          "the claim made after that read knows of it: the burst waits for the photo, and no attempt row is written while the model describes it",
          (await attemptsOf(conversationId)).length === 0 && sentMessages.length === sentBefore,
          JSON.stringify((await attemptsOf(conversationId)).map((attempt) => attempt.status)),
        );
        check("the message row the sync stored is not touched by it", (await prisma.message.findUnique({ where: { messageId } }))?.messageText === caption);

        hold.release();
        await media.whenMediaIdle();
        check("the photo is described", (await rowOf(messageId))?.status === "done" && (await rowOf(messageId))?.text === description, brief(await rowsOf(messageId)));
        // The queue's own handler would look at the conversation now, without the verification seam;
        // this script asks the same question with it.
        if (timers?.has(conversationId)) {
          clearTimeout(timers.get(conversationId));
          timers.delete(conversationId);
        }
        const requestsBefore = botRequests.length;
        await queue.scheduleBurstReply(conversationId, skip);
        const started = Date.now();
        while (Date.now() - started < 10_000 && (await attemptsOf(conversationId))[0]?.status !== "sent") await sleep(25);
        const attempt = (await attemptsOf(conversationId))[0];
        const request = botRequests[requestsBefore];
        const userMessage = String([...(request?.messages ?? [])].reverse().find((message) => message.role === "user")?.content ?? "");
        check(
          "then the burst is claimed with the photo in view: the caption, and the description in a note after it, reach the model, and the answer is sent",
          attempt?.status === "sent" &&
            userMessage === `${caption}\n[ფოტო; ავტომატური აღწერა, არა მომხმარებლის სიტყვები]: «${description}»` &&
            String(request?.messages[0]?.content ?? "").includes("PHOTOS AND VOICE MESSAGES:") &&
            sentMessages.at(-1)?.text === answer,
          JSON.stringify({ status: attempt?.status, userMessage, sent: sentMessages.at(-1)?.text }),
        );
      } finally {
        botScript = [];
        if (priorProvider === undefined) delete process.env.BOT_LLM_PROVIDER;
        else process.env.BOT_LLM_PROVIDER = priorProvider;
      }
    }

    section("A burst that is not waiting for anything is as it always was");
    {
      // BOT_MEDIA off: nothing is loaded, so the claim is the one from before photos and voice notes were understood.
      process.env.BOT_MEDIA = "0";
      try {
        const conversationId = await chat("off-claim");
        const first = mid("off-text");
        const second = mid("off-voice");
        await storeMessage(conversationId, first, "customer", "ფასი?", new Date(Date.now() - 30_000));
        await storeMessage(conversationId, second, "customer", VOICE_PLACEHOLDER, new Date(Date.now() - 20_000));
        await prisma.messageMedia.create({ data: { messageId: second, conversationId, position: 0, kind: "audio", senderType: "customer", status: "done", text: "ეს არ უნდა ჩანდეს", source: "webhook" } });
        const blank = mid("off-blank");
        const loaded = await queue.loadBurstMedia(conversationId);
        check("nothing is read at all: not an empty answer, no answer", loaded === null);
        const outcome = await queue.claimReadyBurst(conversationId, { ...skip, media: loaded });
        check(
          "the claim takes both messages with their stored texts, byte for byte, and none of the fields only a rendered burst has",
          outcome.kind === "claimed" &&
            outcome.burst.text === queue.combineBurstText([{ messageId: first, senderType: "customer", messageText: "ფასი?", createdTime: new Date() }, { messageId: second, senderType: "customer", messageText: VOICE_PLACEHOLDER, createdTime: new Date() }]) &&
            outcome.burst.spoken === undefined &&
            outcome.burst.typed === undefined &&
            outcome.burst.voice === undefined &&
            outcome.burst.hasImage === undefined &&
            outcome.burst.mediaNotes === undefined &&
            outcome.burst.commitmentText === undefined,
          JSON.stringify(outcome),
        );
        const blankChat = await chat("off-blank");
        await storeMessage(blankChat, blank, "customer", "", new Date(Date.now() - 20_000));
        const beforeBlank = mark();
        const blankOutcome = await queue.claimReadyBurst(blankChat, { ...skip, media: await queue.loadBurstMedia(blankChat) });
        check("a blank message is not looked up in Graph and nothing waits for it: the claim is none", blankOutcome.kind === "none" && since(beforeBlank).threadReads === 0 && since(beforeBlank).graphOther === 0, JSON.stringify(blankOutcome));
      } finally {
        process.env.BOT_MEDIA = "1";
      }
    }
  } finally {
    media.setMediaSettledHandler(() => {});
    await media.whenMediaIdle().catch(() => {});
    // Let a claim or a safety-net pass that is still on its way finish before the rows go.
    await sleep(500);
    const orders = await prisma.order.findMany({ where: { conversationId: { startsWith: tag } }, select: { id: true } });
    await prisma.order.deleteMany({ where: { id: { in: orders.map((order) => order.id) } } });
    await prisma.pageEcho.deleteMany({ where: { messageId: { startsWith: tag } } });
    await prisma.messageMedia.deleteMany({ where: { conversationId: { startsWith: tag } } });
    await prisma.botReplyAttempt.deleteMany({ where: { conversationId: { startsWith: tag } } });
    await prisma.message.deleteMany({ where: { conversationId: { startsWith: tag } } });
    await prisma.conversation.deleteMany({ where: { conversationId: { startsWith: tag } } });
    if (cameraId) {
      await prisma.stockMovement.deleteMany({ where: { productId: cameraId } });
      await prisma.product.deleteMany({ where: { id: cameraId } });
    }
    const left =
      (await prisma.messageMedia.count({ where: { conversationId: { startsWith: tag } } })) +
      (await prisma.botReplyAttempt.count({ where: { conversationId: { startsWith: tag } } })) +
      (await prisma.message.count({ where: { conversationId: { startsWith: tag } } })) +
      (await prisma.order.count({ where: { conversationId: { startsWith: tag } } })) +
      (await prisma.pageEcho.count({ where: { messageId: { startsWith: tag } } })) +
      (await prisma.product.count({ where: { sku: { startsWith: tag } } }));
    check("every fixture of this run is gone", left === 0, `${left} rows left`);
    await prisma.$disconnect();
  }

  process.stdout.write(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    // A deliberately abandoned Graph read may still hold a timer; nothing else is pending.
    process.exit(process.exitCode ?? 0);
  });
