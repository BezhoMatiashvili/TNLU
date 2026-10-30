import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cardView,
  cityReasonKa,
  decisionReady,
  draftFromForm,
  duplicateChoice,
  formFromDraft,
  gelKa,
  kaAgo,
  kaDateTime,
  linkTarget,
  maskPhone,
  sameDraft,
  westoreBadge,
  type BadgeShipment,
  type SendFormLike,
  type SuggestionLike,
} from "./westore-ui";

const shipment = (patch: Partial<BadgeShipment> = {}): BadgeShipment => ({
  state: "sent",
  westoreStatusId: null,
  westoreStatus: null,
  attention: null,
  ...patch,
});
const pending = { status: "pending", detailsComplete: true };

test("badge: attention wins over every state", () => {
  for (const state of ["sending", "unknown", "sent", "delivered", "closed", "failed"]) {
    assert.deepEqual(westoreBadge(shipment({ state, attention: "customer_cancel_request" }), pending), {
      label: "Westore · ყურადღება",
      variant: "critical",
    });
  }
});

test("badge: a never-sent order nags only while pending with every detail", () => {
  assert.deepEqual(westoreBadge(null, pending), { label: "Westore · გასაგზავნი", variant: "neutral" });
  assert.equal(westoreBadge(null, { status: "pending", detailsComplete: false }), null);
  assert.equal(westoreBadge(null, { status: "delivered", detailsComplete: true }), null);
  // An unlinked shipment is no hand-over at all.
  assert.deepEqual(westoreBadge(shipment({ state: "unlinked" }), pending), { label: "Westore · გასაგზავნი", variant: "neutral" });
});

test("badge: Westore's own status label and colour once it has the parcel", () => {
  assert.deepEqual(westoreBadge(shipment({ westoreStatusId: 1, westoreStatus: "ახალი" }), pending), {
    label: "Westore · ახალი",
    variant: "accent",
  });
  assert.deepEqual(westoreBadge(shipment({ state: "delivered", westoreStatusId: 6 }), { ...pending, status: "delivered" }), {
    label: "Westore · დასრულებული",
    variant: "success",
  });
  assert.deepEqual(westoreBadge(shipment({ state: "sent", westoreStatusId: 8 }), pending), {
    label: "Westore · მობრუნების მოლოდინში",
    variant: "warning",
  });
  // A label the status map doesn't know is shown as Westore printed it, never guessed.
  assert.deepEqual(westoreBadge(shipment({ westoreStatusId: 42, westoreStatus: "ახალი სტატუსი" }), pending), {
    label: "Westore · ახალი სტატუსი",
    variant: "accent",
  });
  assert.deepEqual(westoreBadge(shipment(), pending), { label: "Westore · Westore-შია", variant: "accent" });
});

test("badge: sending, checking, and a failure only while the order can still go", () => {
  assert.equal(westoreBadge(shipment({ state: "sending" }), pending)?.label, "Westore · იგზავნება");
  assert.deepEqual(westoreBadge(shipment({ state: "unknown" }), pending), { label: "Westore · მოწმდება", variant: "warning" });
  assert.deepEqual(westoreBadge(shipment({ state: "failed" }), pending), { label: "Westore · ვერ გაიგზავნა", variant: "critical" });
  assert.equal(westoreBadge(shipment({ state: "failed" }), { status: "cancelled", detailsComplete: true }), null);
});

test("card view per shipment state and order status", () => {
  const view = (orderStatus: string, shipmentState: string | null, connected = true) => cardView({ orderStatus, connected, shipmentState });
  assert.equal(view("pending", null), "not_sent");
  assert.equal(view("pending", null, false), "not_connected");
  assert.equal(view("pending", "unlinked"), "not_sent");
  assert.equal(view("delivered", null), "hidden");
  assert.equal(view("cancelled", "unlinked"), "hidden");
  assert.equal(view("pending", "failed"), "failed");
  assert.equal(view("pending", "failed", false), "not_connected");
  assert.equal(view("cancelled", "failed"), "failed_closed");
  // A live or finished hand-over shows whatever the order's status or the connection.
  for (const state of ["sending", "unknown", "sent", "delivered"]) {
    assert.equal(view("pending", state, false), state);
    assert.equal(view("delivered", state), state);
  }
  // Westore closed it (cancelled/returned) but the order is pending here: it may go again.
  assert.equal(view("pending", "closed"), "closed_resend");
  assert.equal(view("pending", "closed", false), "closed");
  assert.equal(view("cancelled", "closed"), "closed");
});

const form = (patch: Partial<SendFormLike> = {}): SendFormLike => ({
  cityId: "25",
  shippingType: "1",
  fullname: "ნინო ტესტი",
  phone: "555000001",
  phone2: "",
  address: "თბილისი, ვაკე",
  codGel: "250.00",
  cashEnabled: true,
  comment: "",
  locality: null,
  rememberCityAlias: false,
  ...patch,
});

test("draft: the suggested place stands in only while no city is chosen", () => {
  assert.equal(draftFromForm(form({ cityId: null, locality: null }), "ხულო").locality, "ხულო");
  assert.equal(draftFromForm(form({ cityId: "9", locality: "ხულო" }), "ხულო").locality, "ხულო");
  // The owner emptied it with a city set: it stays empty.
  assert.equal(draftFromForm(form({ cityId: "9", locality: null }), "ხულო").locality, "");
  assert.equal(draftFromForm(form({ cityId: null }), null).cityId, "");
});

test("draft: the form sent back is explicit, with no city as null", () => {
  const sent = formFromDraft(draftFromForm(form({ cityId: null }), "ხულო"));
  assert.equal(sent.cityId, null);
  assert.equal(sent.locality, "ხულო");
  assert.equal(sent.codGel, "250.00");
  assert.equal(sent.cashEnabled, true);
});

test("sameDraft follows the server's normalization", () => {
  const base = draftFromForm(form(), null);
  assert.ok(sameDraft(base, { ...base, address: "  თბილისი,   ვაკე " }));
  assert.ok(sameDraft(base, { ...base, phone: "+995 555 00 00 01" }));
  assert.ok(sameDraft(base, { ...base, codGel: "250" }));
  assert.ok(sameDraft(base, { ...base, codGel: "250,00" }));
  assert.ok(sameDraft(base, { ...base, rememberCityAlias: true }), "remembering a place is not sent to Westore");
  assert.ok(!sameDraft(base, { ...base, codGel: "260" }));
  assert.ok(!sameDraft(base, { ...base, cityId: "9" }));
  assert.ok(!sameDraft(base, { ...base, shippingType: "4" }));
  assert.ok(!sameDraft(base, { ...base, comment: "დარეკეთ ჯერ" }));
  assert.ok(!sameDraft(base, { ...base, cashEnabled: false }));
  assert.ok(!sameDraft(base, { ...base, locality: "ხულო" }));
  // With cash off the amount isn't sent; without a city the place isn't either.
  const off = { ...base, cashEnabled: false };
  assert.ok(sameDraft(off, { ...off, codGel: "999" }));
  const noCity = { ...base, cityId: "" };
  assert.ok(sameDraft(noCity, { ...noCity, locality: "სხვა" }));
});

test("duplicates: one marker links by itself; several markers or look-alikes need the owner", () => {
  assert.deepEqual(duplicateChoice([]), { kind: "none" });
  assert.deepEqual(
    duplicateChoice([
      { westoreOrderId: "18224", kind: "marker" },
      { westoreOrderId: "18230", kind: "candidate" },
    ]),
    { kind: "auto_link", westoreOrderId: "18224" },
  );
  assert.deepEqual(
    duplicateChoice([
      { westoreOrderId: "1", kind: "marker" },
      { westoreOrderId: "2", kind: "marker" },
    ]),
    { kind: "choose", options: ["1", "2"], allowSendAnyway: false },
  );
  assert.deepEqual(duplicateChoice([{ westoreOrderId: "7", kind: "candidate" }]), {
    kind: "choose",
    options: ["7"],
    allowSendAnyway: true,
  });
});

test("duplicates: a decision is ready only when it answers the choice", () => {
  const lookAlike = duplicateChoice([{ westoreOrderId: "7", kind: "candidate" }]);
  assert.equal(decisionReady(lookAlike, null), false);
  assert.equal(decisionReady(lookAlike, "send_anyway"), true);
  assert.equal(decisionReady(lookAlike, "link:7"), true);
  assert.equal(decisionReady(lookAlike, "link:8"), false);
  const markers = duplicateChoice([
    { westoreOrderId: "1", kind: "marker" },
    { westoreOrderId: "2", kind: "marker" },
  ]);
  assert.equal(decisionReady(markers, "send_anyway"), false, "our own marker twice is never 'send anyway'");
  assert.equal(decisionReady(markers, "link:2"), true);
  assert.equal(decisionReady({ kind: "none" }, null), true);
  assert.equal(linkTarget(markers, "link:2"), "2");
  assert.equal(linkTarget(lookAlike, "send_anyway"), null);
  assert.equal(linkTarget({ kind: "auto_link", westoreOrderId: "18224" }, null), "18224");
});

test("city reason chip", () => {
  const names: Record<string, string> = { "25": "თბილისი", "9": "ბათუმი" };
  const nameOf = (id: string) => names[id] ?? null;
  const s = (patch: Partial<SuggestionLike>): SuggestionLike => ({
    cityId: "25",
    confidence: "exact",
    matchedText: "თბილისში",
    locality: null,
    approximate: false,
    ...patch,
  });
  assert.deepEqual(cityReasonKa(s({}), "25", nameOf), { text: "მისამართიდან: „თბილისში“", tone: "ok" });
  assert.equal(cityReasonKa(s({ confidence: "district", matchedText: "ნუცუბიძე" }), "25", nameOf)?.text, "უბანი „ნუცუბიძე“ → თბილისი");
  assert.equal(
    cityReasonKa(s({ cityId: "9", confidence: "alias", matchedText: "ხულო", approximate: true }), "9", nameOf)?.text,
    "დამახსოვრებული: „ხულო“ → ბათუმი (უახლოესი ქალაქი)",
  );
  assert.equal(cityReasonKa(s({}), "9", nameOf)?.text, "თქვენ აირჩიეთ (მისამართით იქნებოდა თბილისი).");
  assert.equal(cityReasonKa(s({ cityId: null, confidence: "none", matchedText: null, locality: "ხულო" }), "", nameOf)?.tone, "warn");
  assert.match(cityReasonKa(s({ cityId: null, confidence: "ambiguous" }), "", nameOf)?.text ?? "", /რამდენიმე ქალაქი/);
});

test("Tbilisi time, ages and money", () => {
  // 10:05 UTC is 14:05 in Tbilisi; 21:30 UTC on the 30th is already the 31st there.
  assert.equal(kaDateTime("2026-10-30T10:05:00Z"), "30 ოქტ, 14:05");
  assert.equal(kaDateTime("2026-10-30T21:30:00Z"), "31 ოქტ, 01:30");
  assert.equal(kaDateTime(null), "—");
  assert.equal(kaDateTime("not a date"), "—");
  const now = Date.parse("2026-10-30T12:00:00Z");
  assert.equal(kaAgo("2026-10-30T11:59:40Z", now), "ახლახან");
  assert.equal(kaAgo("2026-10-30T11:55:00Z", now), "5 წუთის წინ");
  assert.equal(kaAgo("2026-10-30T09:00:00Z", now), "3 საათის წინ");
  assert.equal(kaAgo("2026-10-28T11:00:00Z", now), "2 დღის წინ");
  assert.equal(gelKa(250), "250 ₾");
  assert.equal(gelKa(250.5), "250.5 ₾");
  assert.equal(gelKa(null), "—");
  assert.equal(maskPhone("555123456"), "…3456");
  assert.equal(maskPhone(""), null);
});

// The panel's confirm posts the preview's own `form` back (plus "remember the place"), on the
// promise that the server rebuilds the same plan and so the same token; were that false, every
// send would bounce "changed" forever. Checked through the route's own parser, over JSON.
test("confirm: the preview's form, posted back, gives the preview's token", async () => {
  const { buildSendPlan, confirmTokenFor } = await import("@/lib/westore/core/payload");
  const { parseFormInput } = await import("@/lib/westore/send");
  const { suggestWestoreCity } = await import("@/lib/westore/core/cities");
  const cities = [
    { id: "25", name: "თბილისი", nameEn: "Tbilisi" },
    { id: "9", name: "ბათუმი", nameEn: "Batumi" },
  ];
  const updatedAt = "2026-10-30T10:00:00.000Z";
  const order = (patch: Record<string, unknown>) => ({
    id: "order-1",
    orderNumber: 151,
    status: "pending",
    customerName: "ნინო ტესტი",
    customerPhone: "555000001",
    deliveryAddress: "თბილისი, ვაკე",
    totalGel: 250,
    ...patch,
  });
  // Mirrors send.ts buildPreview: the city is suggested from the form's address when it has one.
  const plan = (o: ReturnType<typeof order>, aliases: Record<string, { cityId: string; approximate: boolean }>, form?: Record<string, unknown>) => {
    const parsed = form ? parseFormInput(JSON.parse(JSON.stringify(form)), false) : {};
    const address = parsed.address !== undefined ? parsed.address : o.deliveryAddress;
    return buildSendPlan({
      order: o,
      lines: [{ productId: "cam", quantity: 1, kind: "item", bundleContents: null }],
      bundleContents: new Map(),
      products: { cam: { name: "Solar 4G", sku: "solar-4g" } },
      links: { cam: { mode: "product", number: "2026102411543800", weightKg: null } },
      cabinetProducts: null,
      debtBlocked: null,
      suggestion: suggestWestoreCity(address, cities, aliases),
      cities: cities.map(({ id, name }) => ({ id, name })),
      form: parsed,
      participantName: "Nino Messenger",
    });
  };
  const cases: [string, ReturnType<typeof order>, Record<string, { cityId: string; approximate: boolean }>][] = [
    ["name from Messenger", order({ customerName: null }), {}],
    ["phone typed with +995 and spaces", order({ customerPhone: "+995 555 00 00 01" }), {}],
    ["address with doubled spaces", order({ deliveryAddress: "თბილისი,   ვაკე,  ჭავჭავაძის   12" }), {}],
    ["a taught place stands in for the city", order({ deliveryAddress: "ხულო, ცენტრი" }), { ხულო: { cityId: "9", approximate: true } }],
    ["cash on, total 250", order({ totalGel: 250 }), {}],
  ];
  for (const [label, o, aliases] of cases) {
    const preview = plan(o, aliases);
    assert.equal(preview.blockers.length, 0, `${label}: ${JSON.stringify(preview.blockers)}`);
    const confirmed = plan(o, aliases, { ...preview.form, rememberCityAlias: true });
    assert.equal(confirmTokenFor(o.id, updatedAt, confirmed), confirmTokenFor(o.id, updatedAt, preview), label);
  }
  // The control: a form the owner did change is a different token (the server answers "changed").
  const [, base, none] = cases[0];
  const seen = plan(base, none);
  assert.equal(seen.form.fullname, "Nino Messenger");
  const edited = plan(base, none, { ...seen.form, address: "თბილისი, საბურთალო" });
  assert.notEqual(confirmTokenFor(base.id, updatedAt, edited), confirmTokenFor(base.id, updatedAt, seen));
  // And the place really is in the comment.
  const khulo = plan(cases[3][1], cases[3][2]);
  assert.equal(khulo.form.locality, "ხულო");
  assert.match(khulo.comment, /^TNLU #151 · ადგილი: ხულო/);
});
