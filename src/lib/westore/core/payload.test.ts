import { test } from "node:test";
import assert from "node:assert/strict";
import type { BundleContents } from "@/lib/sales/bundles";
import type { CitySuggestion } from "./cities";
import {
  COMMENT_MAX_CHARS,
  buildSendPlan,
  composeComment,
  confirmTokenFor,
  readProductLink,
  sameCartLines,
  submitFieldsFor,
  type LineForSend,
  type SendPlanInput,
} from "./payload";

// Importing payload.ts pulls lib/sales/bundles.ts, whose Prisma imports are type-only: this file
// running with no database is the proof that the reuse stays pure.

const SOLAR = "p-solar";
const CARD = "p-card";
const WIFI = "p-wifi";
const KIT = "p-kit";
const SOLAR_NUMBER = "2026102411543800";
const WIFI_NUMBER = "2026102411543999";

const PRODUCTS = {
  [SOLAR]: { name: "Solar 4G camera", sku: "solar-4g" },
  [CARD]: { name: "64GB card", sku: "sd-64gb" },
  [WIFI]: { name: "WiFi indoor camera", sku: "wifi-indoor" },
  [KIT]: { name: "Solar kit", sku: "solar-4g-sd64-kit" },
};
const LINKS = {
  [SOLAR]: { mode: "product", number: SOLAR_NUMBER, weightKg: 0.8 },
  [CARD]: { mode: "inside", hostProductId: SOLAR },
  [WIFI]: { mode: "product", number: WIFI_NUMBER, weightKg: null },
};
const CABINET = [
  { cabinetId: "2611", number: SOLAR_NUMBER, name: "HD Outdoor & Solar Smart Security Camera", qty: 8 },
  { cabinetId: "2612", number: WIFI_NUMBER, name: "WiFi camera", qty: 2 },
];
const KIT_CONTENTS = [
  { productId: SOLAR, quantity: 1 },
  { productId: CARD, quantity: 1 },
];
const CURRENT: BundleContents = new Map([[KIT, KIT_CONTENTS]]);

const EXACT_BATUMI: CitySuggestion = {
  cityId: "9",
  confidence: "exact",
  matchedText: "ბათუმი",
  candidates: ["9"],
  locality: null,
  approximate: false,
};
const NONE_KHULO: CitySuggestion = {
  cityId: null,
  confidence: "none",
  matchedText: null,
  candidates: [],
  locality: "ხულო",
  approximate: true,
};

const kitLine = (quantity = 1, bundleContents: unknown = KIT_CONTENTS): LineForSend => ({ productId: KIT, quantity, kind: "bundle", bundleContents });
const itemLine = (productId: string, quantity = 1): LineForSend => ({ productId, quantity, kind: "item", bundleContents: null });

function input(over: Partial<SendPlanInput> = {}): SendPlanInput {
  return {
    order: {
      id: "0b6c1d2e-0000-4000-8000-000000000151",
      orderNumber: 151,
      status: "pending",
      customerName: "ტესტ მომხმარებელი",
      customerPhone: "+995 555 00 00 01",
      deliveryAddress: "ბათუმი, ტესტის ქ. 1",
      totalGel: 250,
    },
    lines: [kitLine()],
    bundleContents: CURRENT,
    products: PRODUCTS,
    links: LINKS,
    cabinetProducts: CABINET,
    debtBlocked: false,
    suggestion: EXACT_BATUMI,
    participantName: "Messenger Name",
    ...over,
  };
}

const codes = (issues: { code: string }[]) => issues.map((i) => i.code).sort();

test("a camera kit ships as one camera box; the card rides inside it", () => {
  const plan = buildSendPlan(input());
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.units, [{ number: SOLAR_NUMBER, qty: 1, cabinetId: "2611" }]);
  assert.deepEqual(
    plan.items.map((i) => [i.productId, i.mode, i.qty, i.cabinetId, i.westoreQty]),
    [
      [SOLAR, "product", 1, "2611", 8],
      [CARD, "inside", 1, null, null],
    ],
  );
  assert.equal(plan.comment, "TNLU #151");
  assert.equal(plan.codGel, 250);
  assert.equal(plan.form.phone, "555000001");
  assert.equal(plan.form.cityId, "9");
  assert.equal(plan.form.shippingType, "1");
  assert.equal(plan.form.codGel, "250.00");
});

test("an old offer line without a snapshot uses today's contents", () => {
  const plan = buildSendPlan(input({ lines: [kitLine(1, null)] }));
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.units, [{ number: SOLAR_NUMBER, qty: 1, cabinetId: "2611" }]);
});

test("a line's own snapshot wins over today's contents", () => {
  const plan = buildSendPlan(input({ lines: [kitLine(1, [{ productId: WIFI, quantity: 1 }])] }));
  assert.deepEqual(plan.units, [{ number: WIFI_NUMBER, qty: 1, cabinetId: "2612" }]);
  assert.deepEqual(plan.items.map((i) => i.productId), [WIFI]);
});

test("an offer with neither a snapshot nor contents is a blocker, never an empty parcel", () => {
  const plan = buildSendPlan(input({ lines: [kitLine(1, null)], bundleContents: new Map([[KIT, []]]) }));
  assert.deepEqual(codes(plan.blockers), ["nothing_to_ship", "offer_contents_missing"]);
  assert.deepEqual(plan.units, []);
});

test("two kits are two camera boxes with a card in each", () => {
  const plan = buildSendPlan(input({ lines: [kitLine(2)], order: { ...input().order, totalGel: 500 } }));
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.units, [{ number: SOLAR_NUMBER, qty: 2, cabinetId: "2611" }]);
});

test("a card with no camera box to ride in is blocked", () => {
  const alone = buildSendPlan(input({ lines: [itemLine(CARD)], order: { ...input().order, totalGel: 30 } }));
  assert.deepEqual(codes(alone.blockers), ["inside_without_host", "nothing_to_ship"]);
  const extra = buildSendPlan(input({ lines: [kitLine(), itemLine(CARD)], order: { ...input().order, totalGel: 280 } }));
  assert.deepEqual(codes(extra.blockers), ["inside_without_host"]);
});

test("a host that itself rides inside another box can't carry anything", () => {
  const links = { ...LINKS, [SOLAR]: { mode: "inside", hostProductId: WIFI } };
  const plan = buildSendPlan(input({ links, lines: [kitLine(), itemLine(WIFI)], order: { ...input().order, totalGel: 400 } }));
  assert.ok(codes(plan.blockers).includes("inside_without_host"));
});

test("an unlinked item is blocked; links saved before modes existed still read as products", () => {
  const unlinked = buildSendPlan(input({ links: { [CARD]: LINKS[CARD] } }));
  assert.deepEqual(codes(unlinked.blockers), ["unlinked_item"]);
  assert.equal(unlinked.items.find((i) => i.productId === SOLAR)?.mode, "unlinked");

  const legacy = buildSendPlan(input({ links: { ...LINKS, [SOLAR]: { number: SOLAR_NUMBER, weightKg: 0.8 } } }));
  assert.deepEqual(legacy.blockers, []);
  assert.deepEqual(readProductLink({ number: " 123 ", weightKg: 1 }), { mode: "product", number: "123", weightKg: 1 });
  assert.equal(readProductLink({ mode: "inside" }), null);
  assert.equal(readProductLink(null), null);
});

test("Westore's add-order page decides: product missing, or too few on the shelf", () => {
  const missing = buildSendPlan(input({ cabinetProducts: [CABINET[1]] }));
  assert.deepEqual(codes(missing.blockers), ["westore_missing_product"]);
  const short = buildSendPlan(input({ cabinetProducts: [{ ...CABINET[0], qty: 0 }] }));
  assert.deepEqual(codes(short.blockers), ["westore_stock"]);
});

test("without the add-order page nothing is checked against it, and the preview says so", () => {
  const plan = buildSendPlan(input({ cabinetProducts: null }));
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(codes(plan.warnings), ["westore_unchecked"]);
  assert.deepEqual(plan.units, [{ number: SOLAR_NUMBER, qty: 1, cabinetId: null }]);
});

test("debt-blocked account and a non-pending order are blockers", () => {
  assert.deepEqual(codes(buildSendPlan(input({ debtBlocked: true })).blockers), ["debt_blocked"]);
  assert.deepEqual(codes(buildSendPlan(input({ order: { ...input().order, status: "delivered" } })).blockers), ["not_pending"]);
});

test("name: the order's, else Messenger's with a warning, else a blocker", () => {
  const fromMessenger = buildSendPlan(input({ order: { ...input().order, customerName: "  " } }));
  assert.equal(fromMessenger.form.fullname, "Messenger Name");
  assert.deepEqual(codes(fromMessenger.warnings), ["name_from_messenger"]);
  // The panel sends the prefilled name back; the warning must survive the round trip.
  const again = buildSendPlan(input({ order: { ...input().order, customerName: null }, form: { fullname: "Messenger Name" } }));
  assert.deepEqual(codes(again.warnings), ["name_from_messenger"]);
  const nobody = buildSendPlan(input({ order: { ...input().order, customerName: null }, participantName: null }));
  assert.deepEqual(codes(nobody.blockers), ["no_name"]);
});

test("phones: normalized when valid, blocked when not; the second phone is optional", () => {
  assert.deepEqual(codes(buildSendPlan(input({ order: { ...input().order, customerPhone: "12345" } })).blockers), ["bad_phone"]);
  assert.deepEqual(codes(buildSendPlan(input({ order: { ...input().order, customerPhone: null } })).blockers), ["bad_phone"]);
  assert.deepEqual(codes(buildSendPlan(input({ form: { phone2: "555-00-00-0" } })).blockers), ["bad_phone2"]);
  const two = buildSendPlan(input({ form: { phone: "555 00 00 03", phone2: "+995555000002" } }));
  assert.deepEqual(two.blockers, []);
  assert.equal(two.form.phone, "555000003");
  assert.equal(two.form.phone2, "555000002");
});

test("address: required, except for warehouse pickup in Tbilisi", () => {
  const noAddress = { ...input().order, deliveryAddress: null };
  assert.deepEqual(codes(buildSendPlan(input({ order: noAddress })).blockers), ["no_address"]);
  const pickup = buildSendPlan(input({ order: noAddress, form: { cityId: "25", shippingType: "4" } }));
  assert.deepEqual(pickup.blockers, []);
});

test("city: none until picked; a picked stand-in city puts the place in the comment", () => {
  const unpicked = buildSendPlan(input({ suggestion: NONE_KHULO }));
  assert.deepEqual(codes(unpicked.blockers), ["no_city"]);
  assert.equal(unpicked.comment, "TNLU #151", "no locality before a city is picked");

  const picked = buildSendPlan(input({ suggestion: NONE_KHULO, form: { cityId: "9", comment: "დარეკეთ ჩასვლამდე" } }));
  assert.deepEqual(picked.blockers, []);
  assert.deepEqual(codes(picked.warnings), ["city_approximate"]);
  assert.equal(picked.comment, "TNLU #151 · ადგილი: ხულო · დარეკეთ ჩასვლამდე");
});

test("the place behind a stand-in city can be corrected or dropped by the owner", () => {
  const corrected = buildSendPlan(input({ suggestion: NONE_KHULO, form: { cityId: "9", locality: "დიოკნისი" } }));
  assert.equal(corrected.comment, "TNLU #151 · ადგილი: დიოკნისი");
  assert.equal(corrected.form.locality, "დიოკნისი");
  const dropped = buildSendPlan(input({ suggestion: NONE_KHULO, form: { cityId: "9", locality: "" } }));
  assert.equal(dropped.comment, "TNLU #151");
  assert.equal(dropped.form.locality, null);
  assert.deepEqual(dropped.warnings, []);
});

test("city: an id Westore doesn't list is refused when the list is known", () => {
  const plan = buildSendPlan(input({ cities: [{ id: "25", name: "თბილისი" }], form: { cityId: "9" } }));
  assert.deepEqual(codes(plan.blockers), ["no_city"]);
});

test("delivery type: Express, Same day and Pickup only in Tbilisi", () => {
  assert.deepEqual(codes(buildSendPlan(input({ form: { shippingType: "2" } })).blockers), ["shipping_not_allowed"]);
  assert.deepEqual(buildSendPlan(input({ form: { cityId: "25", shippingType: "2" } })).blockers, []);
  const bogus = buildSendPlan(input({ form: { shippingType: "9" as "1" } }));
  assert.deepEqual(codes(bogus.blockers), ["shipping_not_allowed"]);
});

test("cash on delivery: the total by default; a changed amount warns; nonsense or 0 blocks", () => {
  const changed = buildSendPlan(input({ form: { codGel: "260" } }));
  assert.equal(changed.codGel, 260);
  assert.deepEqual(codes(changed.warnings), ["cod_differs"]);
  assert.equal(buildSendPlan(input({ form: { codGel: "250,00" } })).warnings.length, 0);
  assert.equal(buildSendPlan(input({ form: { codGel: "250,50" } })).codGel, 250.5);
  for (const typed of ["abc", "0", "-5", "1,299", ""]) {
    const plan = buildSendPlan(input({ form: { codGel: typed } }));
    assert.deepEqual(codes(plan.blockers), ["cod_invalid"], typed);
    assert.equal(plan.codGel, null, typed);
  }
});

test("cash off: the courier collects 0, whatever was typed, and the preview warns", () => {
  const plan = buildSendPlan(input({ form: { cashEnabled: false, codGel: "250" } }));
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.codGel, 0);
  assert.deepEqual(codes(plan.warnings), ["cod_differs"]);
  assert.equal(submitFieldsFor(plan).amount, "0.00");
  assert.equal(submitFieldsFor(plan).cash_enabled, "0");
});

test("comment: marker first and whole, other markers dropped, capped at 200 characters", () => {
  assert.equal(composeComment(151, null, ""), "TNLU #151");
  assert.equal(composeComment(151, null, "TNLU #151 დარეკეთ"), "TNLU #151 · დარეკეთ");
  assert.equal(composeComment(151, null, "იგივე რაც TNLU #149"), "TNLU #151 · იგივე რაც");
  assert.equal(composeComment(151, " ხულო ", "  \n "), "TNLU #151 · ადგილი: ხულო");
  const long = composeComment(151, "ხულო", "ძალიან გრძელი შენიშვნა ".repeat(20));
  assert.ok(long.startsWith("TNLU #151 · ადგილი: ხულო · "));
  assert.ok(Array.from(long).length <= COMMENT_MAX_CHARS);
  const emoji = composeComment(151, null, "😀".repeat(300));
  assert.equal(Array.from(emoji).length, COMMENT_MAX_CHARS);
  assert.ok(!/[\uD800-\uDBFF]$/.test(emoji), "no half emoji at the cut");
});

test("confirm token: same preview, same token; anything that would be sent changes it", () => {
  const at = "2026-10-30T09:00:00.000Z";
  const base = buildSendPlan(input());
  const token = confirmTokenFor("order-151", at, base);
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(confirmTokenFor("order-151", at, buildSendPlan(input())), token);
  assert.equal(confirmTokenFor("order-151", at, buildSendPlan(input({ form: { codGel: "250" } }))), token, "250 = 250.00");

  assert.notEqual(confirmTokenFor("order-151", "2026-10-30T09:00:01.000Z", base), token, "order edited");
  assert.notEqual(confirmTokenFor("order-151", at, buildSendPlan(input({ form: { address: "ბათუმი, სხვა ქ. 2" } }))), token);
  assert.notEqual(confirmTokenFor("order-151", at, buildSendPlan(input({ lines: [kitLine(2)] }))), token);
  assert.notEqual(confirmTokenFor("order-151", at, buildSendPlan(input({ form: { comment: "დარეკეთ" } }))), token);
  assert.notEqual(confirmTokenFor("order-151", at, buildSendPlan(input({ form: { cashEnabled: false } }))), token);
});

test("confirm token: stock counts and warnings don't change it", () => {
  const at = "2026-10-30T09:00:00.000Z";
  const token = confirmTokenFor("order-151", at, buildSendPlan(input()));
  assert.equal(confirmTokenFor("order-151", at, buildSendPlan(input({ cabinetProducts: [{ ...CABINET[0], qty: 3 }, CABINET[1]] }))), token);
  assert.equal(confirmTokenFor("order-151", at, buildSendPlan(input({ participantName: "Someone else" }))), token);
});

test("submit fields name every field the cabinet form posts; a blocked plan is never turned into fields", () => {
  const plan = buildSendPlan(input({ form: { comment: "დარეკეთ" } }));
  assert.deepEqual(submitFieldsFor(plan), {
    pickup_partner: "",
    cash_enabled: "1",
    amount: "250.00",
    fullname: "ტესტ მომხმარებელი",
    pickup_order_number: "",
    city: "9",
    phone: "555000001",
    address: "ბათუმი, ტესტის ქ. 1",
    phone2: "",
    shipping_type: "1",
    comment: "TNLU #151 · დარეკეთ",
  });
  assert.throws(() => submitFieldsFor(buildSendPlan(input({ debtBlocked: true }))), /blockers/);
});

test("sameCartLines: exactly our products and counts, in any order", () => {
  const ours = [
    { cabinetId: "2611", qty: 1 },
    { cabinetId: "2612", qty: 2 },
  ];
  assert.equal(sameCartLines(ours, [...ours].reverse()), true);
  assert.equal(sameCartLines(ours, [{ cabinetId: "2611", qty: 1 }, { cabinetId: "2612", qty: 1 }, { cabinetId: "2612", qty: 1 }]), true);
  assert.equal(sameCartLines(ours, [{ cabinetId: "2611", qty: 1 }]), false, "a line missing");
  assert.equal(sameCartLines(ours, [...ours, { cabinetId: "2700", qty: 1 }]), false, "someone else's line");
  assert.equal(sameCartLines(ours, [{ cabinetId: "2611", qty: 2 }, { cabinetId: "2612", qty: 2 }]), false, "another count");
  assert.equal(sameCartLines([], []), true);
  assert.equal(sameCartLines(ours, []), false);
});
