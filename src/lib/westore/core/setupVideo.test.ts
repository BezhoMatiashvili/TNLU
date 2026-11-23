import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FRESH_DELIVERY_MS,
  GIVE_UP_AFTER_MS,
  MAX_ATTEMPTS,
  QUIET_BEFORE_SEND_MS,
  SENDING_STALE_MS,
  SETUP_VIDEO_LABEL,
  SETUP_VIDEO_TEXT,
  classifySendError,
  deliveryOf,
  hasSetupVideoCamera,
  isExpired,
  isFreshDelivery,
  isVideoLabel,
  pageSentVideo,
  readSetupVideoRecord,
  retryDue,
  setupVideoKey,
  shownState,
  threadSettled,
  type SetupVideoRecord,
} from "./setupVideo";

const NOW = new Date("2026-10-31T15:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const SOLAR = "942d1ef8-solar";
const WIFI = "cb81c5b7-wifi";
const CARD = "a71e0956-card";
const KIT = "6619ab6e-kit";
const cameras = new Set([SOLAR, WIFI]);

const record = (over: Partial<SetupVideoRecord> = {}): SetupVideoRecord => ({
  orderId: "527ee2a3-order",
  orderNumber: 151,
  state: "waiting",
  reason: "outside_window",
  trigger: "westore",
  deliveredAt: ago(30 * HOUR).toISOString(),
  conversationId: "t_1400894615424285",
  attempts: 1,
  lastAttemptAt: ago(2 * HOUR).toISOString(),
  waitingSince: ago(2 * HOUR).toISOString(),
  videoMid: null,
  textMid: null,
  error: null,
  createdAt: ago(2 * HOUR).toISOString(),
  updatedAt: ago(2 * HOUR).toISOString(),
  ...over,
});

test("a camera counts on its own and inside a kit's booked parts; a card alone doesn't", () => {
  assert.equal(hasSetupVideoCamera([{ productId: SOLAR, bundleContents: null }], cameras), true);
  // #151's real line: the solar kit, its parts copied at booking time.
  const kit = { productId: KIT, bundleContents: [{ quantity: 1, productId: SOLAR }, { quantity: 1, productId: CARD }] };
  assert.equal(hasSetupVideoCamera([kit], cameras), true);
  assert.equal(hasSetupVideoCamera([{ productId: CARD, bundleContents: null }], cameras), false);
  assert.equal(hasSetupVideoCamera([{ productId: KIT, bundleContents: [{ productId: CARD }] }], cameras), false);
  assert.equal(hasSetupVideoCamera([{ productId: KIT, bundleContents: "garbage" }], cameras), false);
  assert.equal(hasSetupVideoCamera([], cameras), false);
});

test("Westore's status 6 delivers a pending order (sync-apply off) and a delivered one, never a closed one", () => {
  const shipment = { westoreStatusId: 6, state: "sent", westoreStatusAt: ago(28 * HOUR) };
  assert.deepEqual(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment }, NOW), { trigger: "westore", at: ago(28 * HOUR) });
  assert.equal(deliveryOf({ orderStatus: "delivered", orderDeliveredAt: ago(HOUR), shipment }, NOW)?.trigger, "westore");
  assert.equal(deliveryOf({ orderStatus: "cancelled", orderDeliveredAt: null, shipment }, NOW), null);
  assert.equal(deliveryOf({ orderStatus: "lost", orderDeliveredAt: null, shipment }, NOW), null);
  // A closed shipment (returned, cancelled) or another status delivers nothing.
  assert.equal(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment: { ...shipment, state: "closed" } }, NOW), null);
  assert.equal(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment: { ...shipment, westoreStatusId: 4 } }, NOW), null);
  // No time on the status: the order's own delivery time, else now.
  assert.deepEqual(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment: { ...shipment, westoreStatusAt: null } }, NOW)?.at, NOW);
  // A clock ahead of ours never dates the delivery in the future.
  assert.deepEqual(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment: { ...shipment, westoreStatusAt: new Date(NOW.getTime() + HOUR) } }, NOW)?.at, NOW);
});

test("an order marked delivered by hand counts, with its own delivery time", () => {
  assert.deepEqual(deliveryOf({ orderStatus: "delivered", orderDeliveredAt: ago(3 * HOUR), shipment: null }, NOW), {
    trigger: "marked_delivered",
    at: ago(3 * HOUR),
  });
  assert.equal(deliveryOf({ orderStatus: "delivered", orderDeliveredAt: null, shipment: null }, NOW), null);
  assert.equal(deliveryOf({ orderStatus: "pending", orderDeliveredAt: null, shipment: null }, NOW), null);
});

test("only a delivery from the last 3 days is fresh", () => {
  assert.equal(isFreshDelivery(ago(FRESH_DELIVERY_MS), NOW), true);
  assert.equal(isFreshDelivery(ago(FRESH_DELIVERY_MS + 1), NOW), false);
  assert.equal(isFreshDelivery(NOW, NOW), true);
});

test("a page message may go in once the customer's newest message is answered, claimed, or 15 minutes old", () => {
  assert.equal(threadSettled({ newestCustomerAt: null, newestCustomerClaimed: false, newestPageAt: null }, NOW), true);
  // Just written, nobody has answered: the bot's burst must not be cut off by the video.
  assert.equal(threadSettled({ newestCustomerAt: ago(MIN), newestCustomerClaimed: false, newestPageAt: ago(HOUR) }, NOW), false);
  assert.equal(threadSettled({ newestCustomerAt: ago(MIN), newestCustomerClaimed: true, newestPageAt: ago(HOUR) }, NOW), true);
  assert.equal(threadSettled({ newestCustomerAt: ago(2 * MIN), newestCustomerClaimed: false, newestPageAt: ago(MIN) }, NOW), true);
  assert.equal(threadSettled({ newestCustomerAt: ago(QUIET_BEFORE_SEND_MS), newestCustomerClaimed: false, newestPageAt: null }, NOW), true);
  assert.equal(threadSettled({ newestCustomerAt: ago(QUIET_BEFORE_SEND_MS - 1), newestCustomerClaimed: false, newestPageAt: null }, NOW), false);
});

test("a waiting video is retried only after the customer wrote since Meta said no, and only so many times", () => {
  const waiting = record();
  assert.equal(retryDue(waiting, ago(3 * HOUR)), false, "older than the refusal: the window is still shut");
  assert.equal(retryDue(waiting, ago(2 * HOUR)), false, "the same moment is not after it");
  assert.equal(retryDue(waiting, ago(HOUR)), true);
  assert.equal(retryDue(waiting, null), false);
  assert.equal(retryDue({ ...waiting, attempts: MAX_ATTEMPTS }, ago(HOUR)), false);
  assert.equal(retryDue({ ...waiting, state: "sent" }, ago(HOUR)), false);
  assert.equal(retryDue({ ...waiting, state: "failed" }, ago(HOUR)), false);
  assert.equal(retryDue({ ...waiting, waitingSince: null }, ago(HOUR)), true);
});

test("a waiting video expires two weeks after the delivery", () => {
  assert.equal(isExpired(record({ deliveredAt: ago(GIVE_UP_AFTER_MS + 1).toISOString() }), NOW), true);
  assert.equal(isExpired(record({ deliveredAt: ago(GIVE_UP_AFTER_MS - HOUR).toISOString() }), NOW), false);
  assert.equal(isExpired(record({ state: "sent", deliveredAt: ago(GIVE_UP_AFTER_MS + 1).toISOString() }), NOW), false);
});

test("Meta's answers: outside the window and the app gate wait; other codes fail; no answer is unknown", () => {
  assert.deepEqual(classifySendError({ code: 10, subcode: 2018278 }), { state: "waiting", reason: "outside_window" });
  assert.deepEqual(classifySendError({ code: 10 }), { state: "waiting", reason: "gated" });
  assert.deepEqual(classifySendError({ code: 551 }), { state: "failed", reason: "meta_error" });
  assert.deepEqual(classifySendError({ code: 100 }), { state: "failed", reason: "meta_error" });
  assert.deepEqual(classifySendError({}), { state: "unknown", reason: "network" });
  assert.deepEqual(classifySendError(null), { state: "unknown", reason: "network" });
});

test("a send that never finished shows as unknown after 10 minutes, never as still sending", () => {
  const sending = { state: "sending" as const, lastAttemptAt: ago(MIN).toISOString(), updatedAt: ago(MIN).toISOString() };
  assert.equal(shownState(sending, NOW), "sending");
  assert.equal(shownState({ ...sending, lastAttemptAt: ago(SENDING_STALE_MS).toISOString() }, NOW), "unknown");
  assert.equal(shownState({ ...sending, state: "sent" }, NOW), "sent");
});

test("records round-trip; unreadable ones are null, never a state that sends", () => {
  const r = record();
  assert.deepEqual(readSetupVideoRecord(JSON.parse(JSON.stringify(r))), r);
  assert.equal(readSetupVideoRecord(null), null);
  assert.equal(readSetupVideoRecord({ ...r, state: "resend" }), null);
  assert.equal(readSetupVideoRecord({ ...r, orderId: "" }), null);
  assert.equal(readSetupVideoRecord({ ...r, deliveredAt: "yesterday" }), null);
  assert.equal(readSetupVideoRecord({ ...r, orderNumber: "151" }), null);
  // Lenient where it is harmless.
  assert.equal(readSetupVideoRecord({ ...r, reason: "something new" })?.reason, null);
  assert.equal(readSetupVideoRecord({ ...r, attempts: -3 })?.attempts, 0);
  assert.equal(setupVideoKey(r.orderId), "setup_video:527ee2a3-order");
});

test("a video the Page sent after the order counts as sent by hand; customer videos, photos and older ones don't", () => {
  const PAGE = "104913285172189";
  const booked = ago(3 * 24 * HOUR);
  const video = { data: [{ mime_type: "video/mp4", video_data: { url: "https://…" } }] };
  // #149's chat: "You sent a video." at 10:21 today.
  assert.equal(pageSentVideo([{ from: { id: PAGE }, created_time: ago(5 * HOUR).toISOString(), attachments: video }], PAGE, booked), true);
  // Only video_data, no mime_type, still counts.
  assert.equal(pageSentVideo([{ from: { id: PAGE }, created_time: ago(HOUR).toISOString(), attachments: { data: [{ video_data: {} }] } }], PAGE, booked), true);
  assert.equal(pageSentVideo([{ from: { id: "29097416866520607" }, created_time: ago(HOUR).toISOString(), attachments: video }], PAGE, booked), false);
  assert.equal(pageSentVideo([{ from: { id: PAGE }, created_time: ago(HOUR).toISOString(), attachments: { data: [{ mime_type: "image/jpeg" }] } }], PAGE, booked), false);
  // A demo video sent before the booking is a sales video, not the setup one.
  assert.equal(pageSentVideo([{ from: { id: PAGE }, created_time: ago(4 * 24 * HOUR).toISOString(), attachments: video }], PAGE, booked), false);
  assert.equal(pageSentVideo([{ from: { id: PAGE }, created_time: ago(HOUR).toISOString() }], PAGE, booked), false);
  assert.equal(pageSentVideo([], PAGE, booked), false);
});

test("the thread label is recognised (and so kept out of the bot's history); the customer text is not", () => {
  assert.equal(isVideoLabel(SETUP_VIDEO_LABEL), true);
  assert.equal(isVideoLabel(SETUP_VIDEO_TEXT), false);
  assert.equal(isVideoLabel(null), false);
  assert.ok(SETUP_VIDEO_TEXT.length < 2000);
});
