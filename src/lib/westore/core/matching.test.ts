import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareWestoreIds,
  duplicateCandidates,
  hasMarker,
  markerFor,
  markerLinkPairs,
  markersIn,
  readbackCandidates,
  searchDateFrom,
  searchWindowStart,
  suggestLinkPairs,
  type OrderRowLike,
} from "./matching";

// Synthetic phones in the fixtures' fake 555 range.
const PHONE = "555000001";
const OTHER_PHONE = "555000002";
const NO_CLAIMS: ReadonlySet<string> = new Set();

// The TNLU order: #151, booked 2026-10-29 21:00 UTC = 2026-10-30 01:00 Tbilisi.
const ORDER_AT = new Date("2026-10-29T21:00:00Z");
const ORDER = { orderNumber: 151, phone: "+995 555 00 00 01", codGel: 250, createdAt: ORDER_AT };

function row(id: string, over: Partial<OrderRowLike> = {}): OrderRowLike {
  return {
    westoreOrderId: id,
    createdAt: new Date("2026-10-29T21:08:00Z"),
    statusId: 1,
    phoneDigits: PHONE,
    codGel: 250,
    ...over,
  };
}

const comments = (entries: Record<string, string | null>) => new Map(Object.entries(entries));

test("markerFor writes the marker every send puts first in the comment", () => {
  assert.equal(markerFor(151), "TNLU #151");
});

test("hasMarker: #151 is not #1510, and #15 is not #151", () => {
  assert.equal(hasMarker("TNLU #151", 151), true);
  assert.equal(hasMarker("TNLU #151 · ადგილი: ხულო", 151), true);
  assert.equal(hasMarker("TNLU #1510", 151), false);
  assert.equal(hasMarker("TNLU #151", 15), false);
  assert.equal(hasMarker("TNLU #151", 1510), false);
  assert.equal(hasMarker("TNLU #15 · TNLU #151", 15), true);
});

test("hasMarker tolerates how a person or the cabinet may re-type it, and empty comments", () => {
  assert.equal(hasMarker("tnlu#151", 151), true);
  assert.equal(hasMarker("TNLU # 151", 151), true);
  assert.equal(hasMarker("TNLU #151.", 151), true);
  assert.equal(hasMarker("#151", 151), false);
  assert.equal(hasMarker(null, 151), false);
  assert.equal(hasMarker("", 151), false);
});

test("markersIn lists every TNLU number a comment names, once each", () => {
  assert.deepEqual(markersIn("TNLU #15 · TNLU #151 · TNLU #15"), [15, 151]);
  assert.deepEqual(markersIn("კომენტარი არ არის მითითებული."), []);
  assert.deepEqual(markersIn(undefined), []);
});

test("the search window starts at Tbilisi midnight of the day before", () => {
  // 00:30 Tbilisi on Oct 30 -> window from Oct 29 00:00 Tbilisi (= Oct 28 20:00 UTC).
  assert.equal(searchWindowStart(new Date("2026-10-29T20:30:00Z")).toISOString(), "2026-10-28T20:00:00.000Z");
  assert.equal(searchDateFrom(new Date("2026-10-29T20:30:00Z")), "2026-10-29");
  // 23:59 Tbilisi on Oct 29 -> window from Oct 28 00:00 Tbilisi.
  assert.equal(searchWindowStart(new Date("2026-10-29T19:59:59Z")).toISOString(), "2026-10-27T20:00:00.000Z");
  assert.equal(searchDateFrom(new Date("2026-10-29T19:59:59Z")), "2026-10-28");
  // Exactly Tbilisi midnight belongs to the new day.
  assert.equal(searchDateFrom(new Date("2026-10-29T20:00:00Z")), "2026-10-29");
});

test("compareWestoreIds orders numerically: 9999 before 18224", () => {
  assert.ok(compareWestoreIds("9999", "18224") < 0);
  assert.ok(compareWestoreIds("18224", "18230") < 0);
  assert.equal(compareWestoreIds("18224", "18224"), 0);
  assert.deepEqual(["18230", "9999", "18224"].sort(compareWestoreIds), ["9999", "18224", "18230"]);
});

test("duplicate guard: our marker with the same phone is a 'marker' match, also once delivered (6)", () => {
  const found = duplicateCandidates(
    [row("18224", { statusId: 1 }), row("18225", { statusId: 6 })],
    ORDER,
    NO_CLAIMS,
    comments({ "18224": "TNLU #151", "18225": "TNLU #151 · ადგილი: ხულო" }),
  );
  assert.deepEqual(
    found.map((c) => [c.row.westoreOrderId, c.kind]),
    [
      ["18225", "marker"],
      ["18224", "marker"],
    ],
  );
  assert.deepEqual(found[0].markers, [151]);
});

test("duplicate guard: our marker on a cancelled (3) or returned (5) row never swallows a new send", () => {
  const found = duplicateCandidates(
    [row("18224", { statusId: 3 }), row("18225", { statusId: 5 })],
    ORDER,
    NO_CLAIMS,
    comments({ "18224": "TNLU #151", "18225": "TNLU #151" }),
  );
  assert.deepEqual(found, []);
});

test("duplicate guard: a comment naming this order and another is only a candidate, as for marker links", () => {
  const found = duplicateCandidates([row("18224")], ORDER, NO_CLAIMS, comments({ "18224": "TNLU #151 · TNLU #152" }));
  assert.deepEqual(
    found.map((c) => [c.row.westoreOrderId, c.kind, c.markers]),
    [["18224", "candidate", [151, 152]]],
  );
});

test("duplicate guard: our marker on another phone (a reused number?) is only a candidate", () => {
  const found = duplicateCandidates([row("18224", { phoneDigits: OTHER_PHONE })], ORDER, NO_CLAIMS, comments({ "18224": "TNLU #151" }));
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, "candidate");
  assert.equal(found[0].samePhone, false);
});

test("duplicate guard: another order's marker is never this order, #1510 included", () => {
  const found = duplicateCandidates(
    [row("18224"), row("18225")],
    ORDER,
    NO_CLAIMS,
    comments({ "18224": "TNLU #149", "18225": "TNLU #1510" }),
  );
  assert.deepEqual(found, []);
});

test("duplicate guard: same phone without a marker is a candidate the owner decides on", () => {
  const found = duplicateCandidates(
    [
      row("18224", { statusId: 1 }),
      row("18225", { statusId: 8 }),
      row("18226", { statusId: null }), // a label we don't know yet: still the owner's call
      row("18227", { statusId: 6 }), // a repeat customer's earlier delivery
      row("18228", { statusId: 3 }),
      row("18229", { statusId: 5 }),
    ],
    ORDER,
    NO_CLAIMS,
    comments({ "18224": null, "18225": "", "18226": "გთხოვთ დარეკოთ", "18227": null, "18228": null, "18229": null }),
  );
  assert.deepEqual(found.map((c) => c.row.westoreOrderId).sort(), ["18224", "18225", "18226"]);
  assert.ok(found.every((c) => c.kind === "candidate"));
});

test("duplicate guard: a row whose comment wasn't read stays a candidate (markers null)", () => {
  const found = duplicateCandidates([row("18224")], ORDER, NO_CLAIMS, new Map());
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, "candidate");
  assert.equal(found[0].markers, null);
});

test("duplicate guard: other phones, claimed ids and rows before the window are left out", () => {
  const found = duplicateCandidates(
    [
      row("18224", { phoneDigits: OTHER_PHONE }),
      row("18225"),
      row("18226", { createdAt: new Date("2026-10-28T19:59:00Z") }), // Oct 28 23:59 Tbilisi: before Oct 29 00:00
      row("18227", { createdAt: new Date("2026-10-28T20:00:00Z") }), // Oct 29 00:00 Tbilisi: inside
    ],
    ORDER,
    new Set(["18225"]),
    comments({ "18225": "TNLU #151" }),
  );
  assert.deepEqual(found.map((c) => c.row.westoreOrderId), ["18227"]);
});

test("duplicate guard order: marker first, then same COD, then newest", () => {
  const found = duplicateCandidates(
    [
      row("18230", { codGel: 130, createdAt: new Date("2026-10-30T08:00:00Z") }),
      row("18231", { codGel: 250, createdAt: new Date("2026-10-30T07:00:00Z") }),
      row("18232", { codGel: 250, createdAt: new Date("2026-10-30T09:00:00Z") }),
      row("18224", { codGel: 130 }),
    ],
    ORDER,
    NO_CLAIMS,
    comments({ "18224": "TNLU #151" }),
  );
  assert.deepEqual(found.map((c) => c.row.westoreOrderId), ["18224", "18232", "18231", "18230"]);
  assert.deepEqual(found.map((c) => c.sameCod), [false, true, true, false]);
});

test("read-back: every unclaimed row in the window, any phone or status but 3/5; phone and COD only rank", () => {
  const sendStartedAt = new Date("2026-10-30T10:00:00Z");
  const rows = [
    row("18240", { phoneDigits: OTHER_PHONE, codGel: 99, createdAt: new Date("2026-10-30T10:01:00Z") }),
    row("18241", { phoneDigits: null, codGel: 250, statusId: null, createdAt: new Date("2026-10-30T10:02:00Z") }), // unknown status: kept
    row("18242", { createdAt: new Date("2026-10-30T06:00:00Z") }), // hours "before" the send: still read
    row("18243", { codGel: 0, statusId: 6, createdAt: new Date("2026-10-30T10:03:00Z") }),
    row("18244", { createdAt: new Date("2026-10-28T19:00:00Z") }), // before the window
    row("18245", { createdAt: new Date("2026-10-30T10:04:00Z") }), // claimed by another shipment
    row("18246", { statusId: 3, createdAt: new Date("2026-10-30T10:05:00Z") }), // cancelled
    row("18247", { statusId: 5, createdAt: new Date("2026-10-30T10:06:00Z") }), // returned
  ];
  const ids = readbackCandidates(rows, { phone: PHONE, sendStartedAt, codGel: 250 }, new Set(["18245"])).map(
    (r) => r.westoreOrderId,
  );
  assert.deepEqual(ids, ["18242", "18243", "18241", "18240"]);
});

test("read-back without a COD to compare ranks by phone, then newest", () => {
  const ids = readbackCandidates(
    [
      row("18250", { phoneDigits: OTHER_PHONE, createdAt: new Date("2026-10-30T10:05:00Z") }),
      row("18251", { createdAt: new Date("2026-10-30T10:01:00Z") }),
      row("18252", { createdAt: new Date("2026-10-30T10:02:00Z") }),
    ],
    { phone: PHONE, sendStartedAt: new Date("2026-10-30T10:00:00Z") },
    NO_CLAIMS,
  ).map((r) => r.westoreOrderId);
  assert.deepEqual(ids, ["18252", "18251", "18250"]);
});

const PENDING = [
  { id: "order-151", orderNumber: 151, phone: PHONE, totalGel: 250, createdAt: ORDER_AT },
  { id: "order-149", orderNumber: 149, phone: OTHER_PHONE, totalGel: 250, createdAt: ORDER_AT },
];

test("marker links: the comment names one pending order and the phone agrees", () => {
  const pairs = markerLinkPairs(
    [row("18224"), row("18225", { phoneDigits: OTHER_PHONE, statusId: 6 })],
    comments({ "18224": "TNLU #151", "18225": "TNLU #149 · ადგილი: ლისი" }),
    PENDING,
    NO_CLAIMS,
  );
  assert.deepEqual(pairs, [
    { westoreOrderId: "18224", orderId: "order-151", orderNumber: 151 },
    { westoreOrderId: "18225", orderId: "order-149", orderNumber: 149 },
  ]);
});

test("marker links refuse anything less than certain", () => {
  const cases: [string, OrderRowLike[], Record<string, string | null>, ReadonlySet<string>][] = [
    ["other phone", [row("18224", { phoneDigits: OTHER_PHONE })], { "18224": "TNLU #151" }, NO_CLAIMS],
    ["cancelled at Westore", [row("18224", { statusId: 3 })], { "18224": "TNLU #151" }, NO_CLAIMS],
    ["returned at Westore", [row("18224", { statusId: 5 })], { "18224": "TNLU #151" }, NO_CLAIMS],
    ["two markers", [row("18224")], { "18224": "TNLU #151 · TNLU #149" }, NO_CLAIMS],
    ["not a pending order", [row("18224")], { "18224": "TNLU #150" }, NO_CLAIMS],
    ["#1510 is not #151", [row("18224")], { "18224": "TNLU #1510" }, NO_CLAIMS],
    ["comment unread", [row("18224")], {}, NO_CLAIMS],
    ["already claimed", [row("18224")], { "18224": "TNLU #151" }, new Set(["18224"])],
    ["two cabinet orders name one sale", [row("18224"), row("18225")], { "18224": "TNLU #151", "18225": "TNLU #151" }, NO_CLAIMS],
  ];
  for (const [name, rows, notes, claimed] of cases) {
    assert.deepEqual(markerLinkPairs(rows, comments(notes), PENDING, claimed), [], name);
  }
});

test("suggestions: one hand-made cabinet order matching one pending order by phone + COD", () => {
  const pairs = suggestLinkPairs(
    [row("18224", { createdAt: new Date("2026-10-30T09:00:00Z") })],
    PENDING,
    NO_CLAIMS,
  );
  assert.deepEqual(pairs, [{ westoreOrderId: "18224", orderId: "order-151" }]);
});

test("suggestions must be unique both ways", () => {
  const twin = { id: "order-152", orderNumber: 152, phone: PHONE, totalGel: 250, createdAt: ORDER_AT };
  assert.deepEqual(suggestLinkPairs([row("18224")], [...PENDING, twin], NO_CLAIMS), [], "two orders fit one row");
  assert.deepEqual(suggestLinkPairs([row("18224"), row("18225")], PENDING, NO_CLAIMS), [], "two rows fit one order");
});

test("suggestions skip rows that aren't live, carry a marker, are claimed, or don't fit", () => {
  const cases: [string, OrderRowLike, ReadonlySet<string>, Record<string, string | null>][] = [
    ["delivered (6)", row("18224", { statusId: 6 }), NO_CLAIMS, {}],
    ["cancelled (3)", row("18224", { statusId: 3 }), NO_CLAIMS, {}],
    ["returned (5)", row("18224", { statusId: 5 }), NO_CLAIMS, {}],
    ["unknown status", row("18224", { statusId: null }), NO_CLAIMS, {}],
    ["carries a marker", row("18224"), NO_CLAIMS, { "18224": "TNLU #151" }],
    ["claimed", row("18224"), new Set(["18224"]), {}],
    ["COD differs by a tetri", row("18224", { codGel: 249.99 }), NO_CLAIMS, {}],
    ["masked phone", row("18224", { phoneDigits: "555***001" }), NO_CLAIMS, {}],
    ["made more than a week after the order", row("18224", { createdAt: new Date("2026-11-05T21:01:00Z") }), NO_CLAIMS, {}],
    ["made more than a day before the order", row("18224", { createdAt: new Date("2026-10-28T20:59:00Z") }), NO_CLAIMS, {}],
  ];
  for (const [name, r, claimed, notes] of cases) {
    assert.deepEqual(suggestLinkPairs([r], PENDING.slice(0, 1), claimed, comments(notes)), [], name);
  }
});

test("suggestions: every live status counts (1, 2, 4, 7, 8)", () => {
  for (const statusId of [1, 2, 4, 7, 8]) {
    assert.equal(suggestLinkPairs([row("18224", { statusId })], PENDING, NO_CLAIMS).length, 1, `status ${statusId}`);
  }
});
