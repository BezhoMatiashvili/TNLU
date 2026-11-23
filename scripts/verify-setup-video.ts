import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Database-level proof of the setup video's guarantees (lib/westore/setupVideo.ts), on a database
 * you can throw away: the LOCAL one or a fresh container, passed as DATABASE_URL (no .env is
 * loaded, so no real Meta token is in this process). Meta is faked by replacing fetch before
 * anything loads, and any Graph call the fake doesn't know throws, so nothing reaches a customer.
 *
 *  1. A camera order marked delivered, chat inside the window: the video, then the text; both
 *     page_bot rows in the thread, the record "sent". A second pass sends nothing.
 *  2. Westore's status 6 on a pending order, window shut: "waiting". Nothing while the customer is
 *     silent, nothing while their new message is unanswered, then it goes.
 *  3. A chat where the Page already sent a video after the order: skipped, nothing sent.
 *  4. A second order in a chat that has the video: skipped.
 *  5. No video for a card-only order, a cancelled order, or a delivery older than 3 days.
 *  6. The Settings switch off: nothing at all.
 *
 * Fixtures are tagged "verify-sv:" and removed afterwards, with the attachment cache and the
 * switch restored as they were.
 *
 *   DATABASE_URL=postgresql://… npx tsx scripts/verify-setup-video.ts
 */

const PAGE = "verify-page-1";
const VERSION = "v99.0";
const tag = `verify-sv:${randomUUID().slice(0, 8)}`;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "  ✅" : "  ❌"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

// ─── fake Meta ──────────────────────────────────────────────────────────────────────────────

type Sent = { psid: string; kind: "video" | "text"; type: string };
const sent: Sent[] = [];
const shutWindows = new Set<string>();
/** conversationId → the Page's messages Graph returns for it. */
const chatMessages = new Map<string, unknown[]>();
let uploads = 0;
let mids = 0;

function graphJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "graph.facebook.com") throw new Error(`unexpected host ${url.hostname}`);
  const path = url.pathname.replace(`/${VERSION}/`, "");
  const method = init?.method ?? "GET";
  if (method === "GET" && path === PAGE) return graphJson({ id: PAGE, access_token: "fake-page-token" });
  if (method === "GET" && path.endsWith("/messages")) return graphJson({ data: chatMessages.get(path.slice(0, -"/messages".length)) ?? [] });
  if (method === "POST" && path === "me/message_attachments") {
    uploads += 1;
    return graphJson({ attachment_id: `att-${uploads}` });
  }
  if (method === "POST" && path === "me/messages") {
    const body = init?.body as URLSearchParams;
    const psid = (JSON.parse(body.get("recipient") ?? "{}") as { id?: string }).id ?? "";
    const message = JSON.parse(body.get("message") ?? "{}") as { attachment?: unknown };
    if (shutWindows.has(psid)) {
      return graphJson({ error: { message: "(#10) This message is sent outside of allowed window.", code: 10, error_subcode: 2018278 } }, 400);
    }
    sent.push({ psid, kind: message.attachment ? "video" : "text", type: body.get("messaging_type") ?? "" });
    mids += 1;
    return graphJson({ recipient_id: psid, message_id: `m_${tag}_${mids}` });
  }
  // Never echo the URL's query: it carries the token.
  throw new Error(`unexpected Graph call ${method} /${path}`);
}

// ─── fixtures ───────────────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must point at a database you can throw away");
  process.env.META_SYSTEM_USER_TOKEN = "fake-system-token";
  process.env.META_GRAPH_API_VERSION = VERSION;
  globalThis.fetch = fakeFetch as typeof fetch;
  const dir = await mkdtemp(join(tmpdir(), "verify-sv-"));
  const videoPath = join(dir, "setup.mp4");
  await writeFile(videoPath, Buffer.alloc(4096, 1));
  process.env.SETUP_VIDEO_PATH = videoPath;

  const { prisma } = await import("../src/lib/db");
  const { runSetupVideoPass, readSetupVideoView } = await import("../src/lib/westore/setupVideo");
  const { SETUP_VIDEO_LABEL, SETUP_VIDEO_TEXT, setupVideoKey, readSetupVideoRecord } = await import("../src/lib/westore/core/setupVideo");
  const { SETUP_VIDEO_ENABLED_KEY } = await import("../src/lib/westore/toggles");

  const HOUR = 3_600_000;
  const now = () => new Date();
  const ago = (ms: number) => new Date(Date.now() - ms);

  const keep = new Map<string, unknown>();
  for (const key of ["setup_video_attachment", SETUP_VIDEO_ENABLED_KEY]) {
    const row = await prisma.appSetting.findUnique({ where: { key } });
    keep.set(key, row ? row.value : undefined);
  }
  await prisma.appSetting.deleteMany({ where: { key: { in: ["setup_video_attachment", SETUP_VIDEO_ENABLED_KEY] } } });

  const createdProducts: string[] = [];
  async function product(sku: string, kind = "item") {
    const found = await prisma.product.findUnique({ where: { sku } });
    if (found) return found.id;
    const row = await prisma.product.create({ data: { sku, name: `${tag} ${sku}`, salePriceGel: 1, kind } });
    createdProducts.push(row.id);
    return row.id;
  }
  const camera = await product("solar-4g");
  const card = await product("sd-64gb");
  const kit = await product(`${tag}-kit`, "bundle");

  const orderIds: string[] = [];
  const conversationIds: string[] = [];
  async function chat(name: string, customerAt: Date) {
    const conversationId = `${tag}:${name}`;
    const psid = `${tag}-psid-${name}`;
    await prisma.conversation.create({
      data: { conversationId, pageId: PAGE, platform: "facebook", participantPsid: psid, updatedTime: customerAt, rawJson: {} },
    });
    conversationIds.push(conversationId);
    await customerSays(conversationId, customerAt);
    return { conversationId, psid };
  }
  async function customerSays(conversationId: string, at: Date) {
    await prisma.message.create({
      data: { messageId: `${tag}-m-${randomUUID()}`, conversationId, senderType: "customer", messageText: "გამარჯობა", createdTime: at, rawJson: {} },
    });
  }
  async function order(opts: {
    conversationId: string;
    status: string;
    deliveredAt?: Date | null;
    productId?: string;
    bundleContents?: unknown;
    createdAt?: Date;
  }) {
    const row = await prisma.order.create({
      data: {
        conversationId: opts.conversationId,
        source: "verify",
        status: opts.status,
        deliveredAt: opts.deliveredAt ?? null,
        createdAt: opts.createdAt ?? ago(30 * HOUR),
        totalGel: 250,
        items: {
          create: {
            productId: opts.productId ?? kit,
            quantity: 1,
            unitPriceGel: 250,
            // `in`, not ??: a card-only line passes null on purpose.
            bundleContents: ("bundleContents" in opts ? opts.bundleContents : [{ productId: camera, quantity: 1 }, { productId: card, quantity: 1 }]) as never,
          },
        },
      },
    });
    orderIds.push(row.id);
    return row;
  }
  const recordOf = async (orderId: string) =>
    readSetupVideoRecord((await prisma.appSetting.findUnique({ where: { key: setupVideoKey(orderId) } }))?.value);
  const sentTo = (psid: string, kind: "video" | "text") => sent.filter((s) => s.psid === psid && s.kind === kind).length;

  try {
    // ── 1. marked delivered, window open ──
    console.log("1. marked delivered, window open");
    const open = await chat("open", ago(2 * HOUR));
    const o1 = await order({ conversationId: open.conversationId, status: "delivered", deliveredAt: ago(HOUR) });
    // ── 2. Westore status 6, window shut ──
    const shut = await chat("shut", ago(40 * HOUR));
    shutWindows.add(shut.psid);
    const o2 = await order({ conversationId: shut.conversationId, status: "pending" });
    await prisma.westoreShipment.create({
      data: {
        orderId: o2.id,
        orderNumber: o2.orderNumber,
        activeOrderId: o2.id,
        state: "sent",
        source: "manual-link",
        westoreOrderId: `${tag}-w2`,
        westoreStatusId: 6,
        westoreStatus: "დასრულებული",
        westoreStatusAt: ago(2 * HOUR),
        phone: "555000000",
        codGel: 250,
        actor: "verify",
      },
    });
    // ── 3. the Page already sent a video after the order ──
    const hand = await chat("hand", ago(3 * HOUR));
    const o3 = await order({ conversationId: hand.conversationId, status: "delivered", deliveredAt: ago(HOUR), createdAt: ago(48 * HOUR) });
    chatMessages.set(hand.conversationId, [
      { from: { id: PAGE }, created_time: ago(5 * HOUR).toISOString(), attachments: { data: [{ mime_type: "video/mp4", video_data: {} }] } },
    ]);
    // ── 5. no video for these ──
    const none = await chat("none", ago(2 * HOUR));
    const oCard = await order({ conversationId: none.conversationId, status: "delivered", deliveredAt: ago(HOUR), productId: card, bundleContents: null });
    const cancelledChat = await chat("cancelled", ago(2 * HOUR));
    const oCancelled = await order({ conversationId: cancelledChat.conversationId, status: "cancelled" });
    await prisma.westoreShipment.create({
      data: {
        orderId: oCancelled.id,
        orderNumber: oCancelled.orderNumber,
        state: "sent",
        source: "manual-link",
        westoreOrderId: `${tag}-w5`,
        westoreStatusId: 6,
        westoreStatus: "დასრულებული",
        westoreStatusAt: ago(HOUR),
        phone: "555000001",
        codGel: 250,
        actor: "verify",
      },
    });
    const oldChat = await chat("old", ago(2 * HOUR));
    const oOld = await order({ conversationId: oldChat.conversationId, status: "delivered", deliveredAt: ago(80 * HOUR) });

    const first = await runSetupVideoPass(now());
    const r1 = await recordOf(o1.id);
    check("open chat: record sent", r1?.state === "sent" && r1.reason === null, JSON.stringify(r1));
    check("open chat: one video and one text, both UPDATE", sentTo(open.psid, "video") === 1 && sentTo(open.psid, "text") === 1 && sent.every((s) => s.type === "UPDATE"));
    const thread = await prisma.message.findMany({ where: { conversationId: open.conversationId, senderType: "page_bot" }, orderBy: { createdTime: "asc" } });
    check(
      "open chat: the label and the text are page_bot rows in the thread",
      thread.length === 2 && thread[0].messageText === SETUP_VIDEO_LABEL && thread[1].messageText === SETUP_VIDEO_TEXT,
      JSON.stringify(thread.map((t) => t.messageText)),
    );
    check("the video went up once", uploads === 1, `uploads=${uploads}`);
    const r2 = await recordOf(o2.id);
    check("shut window: waiting, outside_window", r2?.state === "waiting" && r2.reason === "outside_window", JSON.stringify(r2));
    check("shut window: nothing reached the customer", sentTo(shut.psid, "video") === 0 && sentTo(shut.psid, "text") === 0);
    const r3 = await recordOf(o3.id);
    check("sent by hand: skipped, nothing sent", r3?.state === "skipped" && r3.reason === "sent_by_hand" && sentTo(hand.psid, "video") === 0, JSON.stringify(r3));
    check("card-only, cancelled and old deliveries: no record", !(await recordOf(oCard.id)) && !(await recordOf(oCancelled.id)) && !(await recordOf(oOld.id)));
    check("first pass counts", first.sent === 1 && first.waiting === 1 && first.skipped === 1 && first.problem === null, JSON.stringify(first));

    console.log("2. repeats and the shut window reopening");
    const before = sent.length;
    await runSetupVideoPass(now());
    check("a second pass sends nothing", sent.length === before, `sent ${sent.length - before} more`);
    shutWindows.delete(shut.psid);
    await runSetupVideoPass(now());
    check("waiting: nothing while the customer is silent", sentTo(shut.psid, "video") === 0);
    // After Meta's refusal: only a message since then reopens the window.
    await customerSays(shut.conversationId, now());
    const held = await runSetupVideoPass(now());
    check("waiting: held while the customer's new message is unanswered", sentTo(shut.psid, "video") === 0 && held.later === 1, JSON.stringify(held));
    await prisma.message.create({
      data: { messageId: `${tag}-m-${randomUUID()}`, conversationId: shut.conversationId, senderType: "page_bot", messageText: "reply", createdTime: now(), rawJson: {} },
    });
    await runSetupVideoPass(now());
    const r2b = await recordOf(o2.id);
    check("waiting: sent once the bot has answered", r2b?.state === "sent" && r2b.attempts === 2 && sentTo(shut.psid, "video") === 1, JSON.stringify(r2b));

    console.log("4. one video per chat");
    const o4 = await order({ conversationId: open.conversationId, status: "delivered", deliveredAt: ago(HOUR) });
    await runSetupVideoPass(now());
    const r4 = await recordOf(o4.id);
    check("a second order in a served chat is skipped", r4?.state === "skipped" && r4.reason === "already_sent_to_chat" && sentTo(open.psid, "video") === 1, JSON.stringify(r4));

    console.log("6. the switch");
    await prisma.appSetting.create({ data: { key: SETUP_VIDEO_ENABLED_KEY, value: { enabled: false, changedAt: now().toISOString(), changedBy: "verify" } } });
    const offChat = await chat("off", ago(2 * HOUR));
    const oOff = await order({ conversationId: offChat.conversationId, status: "delivered", deliveredAt: ago(HOUR) });
    const off = await runSetupVideoPass(now());
    check("switched off: no record, nothing sent", !(await recordOf(oOff.id)) && sentTo(offChat.psid, "video") === 0 && off.sent === 0);

    const view = await readSetupVideoView(50);
    check("Settings view lists the fixtures and sees the file", view.fileReady && view.rows.filter((r) => orderIds.includes(r.orderId)).length === 4, JSON.stringify(view.rows.length));
  } finally {
    await prisma.appSetting.deleteMany({ where: { key: { in: orderIds.map(setupVideoKey) } } });
    await prisma.westoreShipment.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.message.deleteMany({ where: { conversationId: { in: conversationIds } } });
    await prisma.conversation.deleteMany({ where: { conversationId: { in: conversationIds } } });
    if (createdProducts.length) await prisma.product.deleteMany({ where: { id: { in: createdProducts } } });
    for (const [key, value] of keep) {
      await prisma.appSetting.deleteMany({ where: { key } });
      if (value !== undefined) await prisma.appSetting.create({ data: { key, value: value as never } });
    }
    await prisma.$disconnect();
    await rm(dir, { recursive: true, force: true });
  }
  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
