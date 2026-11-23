import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFIRM_WITHIN_MS,
  ledgerNote,
  phonesOf,
  planFollow,
  probableMatches,
  signatureOf,
  type FollowInput,
  type FollowProduct,
  type PendingOrderInput,
} from "./stockFollow";

const NOW = new Date("2026-11-06T18:00:00Z");
const DAY = 86_400_000;

const product = (id: string, kind = "item", stockQty = 0, extra: Partial<FollowProduct> = {}): FollowProduct => ({
  id,
  sku: id,
  kind,
  archived: false,
  stockQty,
  ...extra,
});

/** The production shape: a camera at Westore, a card riding inside its box, a kit of both. */
function world(over: Partial<FollowInput> = {}): FollowInput {
  return {
    links: { cam: { mode: "product", number: "W1" }, card: { mode: "inside", hostProductId: "cam" } },
    products: new Map([
      ["cam", product("cam", "item", 2)],
      ["card", product("card", "item", 2)],
      ["kit", product("kit", "bundle", 0)],
    ]),
    bundleContents: new Map([["kit", [{ productId: "cam", quantity: 1 }, { productId: "card", quantity: 1 }]]]),
    pending: [],
    liveShipments: [],
    cabinetRows: [],
    shelf: new Map([["W1", 2]]),
    previous: null,
    now: NOW,
    ...over,
  };
}

let seq = 0;
function order(lines: PendingOrderInput["lines"], over: Partial<PendingOrderInput> = {}): PendingOrderInput {
  seq += 1;
  return { id: `o${seq}`, orderNumber: 100 + seq, createdAt: new Date(NOW.getTime() - DAY), phone: `55500000${seq}`, notes: null, lines, ...over };
}
const kitLine = { productId: "kit", quantity: 1, bundleContents: null };
const camLine = (quantity = 1) => ({ productId: "cam", quantity, bundleContents: null });
const cardLine = (quantity = 1) => ({ productId: "card", quantity, bundleContents: null });

const item = (plan: ReturnType<typeof planFollow>, sku: string) => {
  const found = plan.items.find((i) => i.sku === sku);
  assert.ok(found, `no plan for ${sku}`);
  return found;
};

test("with nothing pending, free stock is the shelf", () => {
  const plan = planFollow(world());
  assert.equal(plan.outcome, "plan");
  assert.equal(item(plan, "cam").target, 2);
  assert.equal(item(plan, "cam").status, "unchanged");
  assert.equal(item(plan, "card").target, 2);
  assert.equal(item(plan, "card").delta, 0);
});

test("a pending order that is not at Westore is held back from the shelf", () => {
  const plan = planFollow(world({ pending: [order([camLine()])], products: new Map([["cam", product("cam", "item", 2)], ["card", product("card", "item", 2)]]) }));
  const cam = item(plan, "cam");
  assert.equal(cam.reserved, 1);
  assert.equal(cam.target, 1);
  assert.equal(cam.status, "ok");
  assert.equal(cam.delta, -1);
});

test("a kit order counts as its parts: one camera and one card", () => {
  const plan = planFollow(world({ pending: [order([kitLine])] }));
  assert.equal(item(plan, "cam").target, 1);
  assert.equal(item(plan, "card").target, 1);
});

test("a line keeps the contents it was booked with, not today's", () => {
  const snapshot = [{ productId: "cam", quantity: 1 }];
  const plan = planFollow(world({ pending: [order([{ productId: "kit", quantity: 1, bundleContents: snapshot }])] }));
  assert.equal(item(plan, "cam").target, 1);
  // The card still rides in the camera's box, so it leaves with it: one fewer either way.
  assert.equal(item(plan, "card").target, 1);
});

test("an order Westore already has is not subtracted twice", () => {
  const sent = order([kitLine]);
  const plan = planFollow(world({ pending: [sent], liveShipments: [{ orderId: sent.id, state: "sent", westoreStatusId: 4 }] }));
  assert.equal(item(plan, "cam").target, 2);
  assert.equal(item(plan, "card").target, 2);
  assert.deepEqual(plan.atWestore, [sent.orderNumber]);
});

test("a delivered-at-Westore or returning parcel is still Westore's, but a cancelled or returned one is not", () => {
  const delivered = order([camLine()]);
  const returning = order([camLine()]);
  const cancelled = order([camLine()]);
  const returned = order([camLine()]);
  const plan = planFollow(
    world({
      shelf: new Map([["W1", 5]]),
      pending: [delivered, returning, cancelled, returned],
      liveShipments: [
        { orderId: delivered.id, state: "sent", westoreStatusId: 6 },
        { orderId: returning.id, state: "sent", westoreStatusId: 8 },
        { orderId: cancelled.id, state: "sent", westoreStatusId: 3 },
        { orderId: returned.id, state: "sent", westoreStatusId: 5 },
      ],
    }),
  );
  assert.equal(item(plan, "cam").reserved, 2);
  assert.equal(item(plan, "cam").target, 3);
});

test("a send in flight, or one whose outcome is unknown, skips the whole pass", () => {
  for (const state of ["sending", "unknown"]) {
    const o = order([kitLine]);
    const plan = planFollow(world({ pending: [o], liveShipments: [{ orderId: o.id, state, westoreStatusId: null }] }));
    assert.equal(plan.outcome, "skipped");
    assert.equal(plan.reason, "send_in_flight");
    assert.equal(plan.items.length, 0);
  }
});

test("an order typed by hand at Westore and matched by phone is not subtracted again", () => {
  const o = order([kitLine], { phone: "599 12 34 56" });
  const row = { westoreOrderId: "18500", createdAt: new Date(NOW.getTime() - 3_600_000), statusId: 6, phoneDigits: "599123456" };
  const plan = planFollow(world({ pending: [o], cabinetRows: [row] }));
  assert.equal(item(plan, "cam").target, 2);
  assert.deepEqual(plan.probable, [{ orderNumber: o.orderNumber, westoreOrderId: "18500" }]);
});

test("the second phone saved in an order's notes counts for the match", () => {
  const o = order([kitLine], { phone: "599066325", notes: "Customer: მეორე ტელეფონი: 511 44 36 90" });
  const row = { westoreOrderId: "18561", createdAt: new Date(NOW.getTime() - 3_600_000), statusId: 4, phoneDigits: "511443690" };
  assert.deepEqual([...probableMatches([o], [row])], [[o.id, "18561"]]);
  assert.deepEqual([...phonesOf(o)].sort(), ["511443690", "599066325"]);
});

test("a phone match that is not unique both ways counts for nothing", () => {
  const a = order([kitLine], { phone: "599123456" });
  const b = order([kitLine], { phone: "599123456" });
  const row = { westoreOrderId: "18500", createdAt: NOW, statusId: 4, phoneDigits: "599123456" };
  assert.equal(probableMatches([a, b], [row]).size, 0);
  const second = { westoreOrderId: "18501", createdAt: NOW, statusId: 4, phoneDigits: "599123456" };
  assert.equal(probableMatches([a], [row, second]).size, 0);
});

test("a Westore order made long before, or for another phone, is no match", () => {
  const o = order([kitLine], { phone: "599123456", createdAt: new Date(NOW.getTime() - 9 * DAY) });
  const tooLate = { westoreOrderId: "1", createdAt: NOW, statusId: 6, phoneDigits: "599123456" };
  assert.equal(probableMatches([o], [tooLate]).size, 0);
  const fresh = order([kitLine], { phone: "599123456" });
  const elsewhere = { westoreOrderId: "2", createdAt: NOW, statusId: 6, phoneDigits: "577000111" };
  assert.equal(probableMatches([fresh], [elsewhere]).size, 0);
  const later = { westoreOrderId: "3", createdAt: new Date(NOW.getTime() + 3 * DAY), statusId: 6, phoneDigits: "599123456" };
  assert.equal(probableMatches([fresh], [later]).size, 1, "the order was booked up to a week before the Westore one");
});

test("a decrease is applied at once", () => {
  const plan = planFollow(world({ shelf: new Map([["W1", 1]]) }));
  assert.equal(item(plan, "cam").status, "ok");
  assert.equal(item(plan, "cam").applyTo, 1);
  assert.equal(item(plan, "card").applyTo, 1);
});

test("rounds an hour apart (the sync's slowest setting) still confirm an increase", () => {
  const at = new Date(NOW.getTime() - 61 * 60_000);
  const plan = planFollow(world({ shelf: new Map([["W1", 3]]), previous: { at, targets: { cam: 3, card: 3 } } }));
  assert.equal(item(plan, "cam").status, "ok");
  assert.equal(item(plan, "cam").applyTo, 3);
  assert.equal(item(plan, "card").applyTo, 3);
});

test("an increase waits until an earlier run, recent enough, computed the same target", () => {
  const w = (previous: FollowInput["previous"]) => item(planFollow(world({ shelf: new Map([["W1", 3]]), previous })), "cam");
  assert.equal(w(null).status, "await_confirmation");
  assert.equal(w(null).delta, 0);
  const at = new Date(NOW.getTime() - 10 * 60_000);
  assert.equal(w({ at, targets: { cam: 3 } }).status, "ok");
  assert.equal(w({ at, targets: { cam: 3 } }).applyTo, 3);
  assert.equal(w({ at, targets: { cam: 2 } }).status, "await_confirmation", "the earlier run did not see it yet");
  assert.equal(w({ at, targets: { cam: 9 } }).applyTo, 3, "never beyond what this run computed");
  const stale = new Date(NOW.getTime() - CONFIRM_WITHIN_MS - 1000);
  assert.equal(w({ at: stale, targets: { cam: 3 } }).status, "await_confirmation");
});

test("a partly confirmed increase goes up as far as both runs agree", () => {
  const at = new Date(NOW.getTime() - 10 * 60_000);
  const plan = planFollow(world({ shelf: new Map([["W1", 5]]), previous: { at, targets: { cam: 3 } } }));
  assert.equal(item(plan, "cam").applyTo, 3);
  assert.equal(item(plan, "cam").delta, 1);
});

test("the card follows its camera's box: every camera leaving takes its card, a loose card takes one more", () => {
  const kit = order([kitLine]);
  const looseCard = order([cardLine()]);
  const cameraOnly = order([camLine()]);
  const plan = planFollow(world({ shelf: new Map([["W1", 5]]), pending: [kit, looseCard, cameraOnly] }));
  assert.equal(item(plan, "cam").target, 3, "kit + camera-only leave");
  assert.equal(item(plan, "card").target, 2, "kit, camera-only and the loose card each take a card");
});

test("a camera ordered with two cards takes only the one in its box plus one loose", () => {
  const o = order([camLine(1), cardLine(2)]);
  const plan = planFollow(world({ shelf: new Map([["W1", 4]]), pending: [o] }));
  assert.equal(item(plan, "cam").target, 3);
  assert.equal(item(plan, "card").target, 2);
});

test("a product Westore's shelf page does not list is left alone, never read as zero", () => {
  const plan = planFollow(world({ shelf: new Map() }));
  assert.equal(item(plan, "cam").status, "skipped");
  assert.equal(item(plan, "cam").reason, "no_shelf_row");
  assert.equal(item(plan, "card").status, "skipped");
  assert.equal(item(plan, "card").reason, "host_unavailable");
});

test("archived products and offers are never followed", () => {
  const products = new Map([
    ["cam", product("cam", "item", 2, { archived: true })],
    ["card", product("card", "item", 2)],
    ["kit", product("kit", "bundle", 0)],
  ]);
  const plan = planFollow(world({ products, links: { cam: { mode: "product", number: "W1" }, card: { mode: "inside", hostProductId: "cam" }, kit: { mode: "product", number: "W9" } } }));
  assert.equal(item(plan, "cam").reason, "not_followable");
  assert.equal(item(plan, "kit").reason, "not_followable");
  assert.equal(item(plan, "card").reason, "host_unavailable");
});

test("an offer whose contents are unknown skips the pass: its units can't be counted", () => {
  const plan = planFollow(world({ pending: [order([kitLine])], bundleContents: new Map() }));
  assert.equal(plan.outcome, "skipped");
  assert.equal(plan.reason, "offer_contents_missing");
});

test("more promised than the shelf holds is a negative number, as the rest of the app reads it", () => {
  const plan = planFollow(world({ shelf: new Map([["W1", 1]]), pending: [order([kitLine]), order([kitLine])] }));
  assert.equal(item(plan, "cam").target, -1);
  assert.equal(item(plan, "cam").applyTo, -1);
});

test("an increase is never taken from a missing earlier target of another product", () => {
  const at = new Date(NOW.getTime() - 60_000);
  const plan = planFollow(world({ shelf: new Map([["W1", 4]]), previous: { at, targets: { card: 4 } } }));
  assert.equal(item(plan, "cam").status, "await_confirmation");
  assert.equal(item(plan, "card").status, "ok");
});

test("the signature does not depend on the order the shipments are listed in", () => {
  const a = { orderId: "a", state: "sent", westoreStatusId: 4 };
  const b = { orderId: "b", state: "sent", westoreStatusId: null };
  assert.equal(signatureOf([a, b]), signatureOf([b, a]));
  assert.notEqual(signatureOf([a, b]), signatureOf([a]));
  assert.notEqual(signatureOf([a]), signatureOf([{ ...a, westoreStatusId: 6 }]));
});

test("the ledger note says what Westore holds, what is promised and the result", () => {
  assert.equal(
    ledgerNote({ shelf: 3, reserved: 1, current: 1, applyTo: 2 }),
    "Westore-თან დასინქრონება: თაროზე 3, გაუგზავნელ შეკვეთებში 1 → თავისუფალი 2 (იყო 1)",
  );
});
