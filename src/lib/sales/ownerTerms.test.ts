import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_OWNER_PRICE_PREFIX,
  afterBookingFloor,
  CHECK_PRICE_NOTE,
  OWNER_PRICE_AFTER_BOOKING_NOTE,
  TERMS_NOT_FOUND_REASON,
  checkOwnerTerms,
  checkPriceNoteFor,
  findQuotedLine,
  freeLineProblems,
  lowerPriceNote,
  mentionsAmount,
  mentionsGift,
  orderCarriesOwnerPrice,
  orderHasOwnerArrangement,
  orderNeedsPriceCheck,
  ownerArrangedNote,
  ownerMentionedMoneyOrGift,
  ownerNotes,
  ownerPriceAfterBooking,
  priceBanner,
  priceCheckLines,
  unbookableArrangementNote,
  OWNER_ARRANGED_PREFIX,
  OWNER_TERMS_MAX_AGE_MS,
  pricesToKeep,
  type OwnerLine,
  type OwnerTermsItem,
} from "./ownerTerms";

// A price or a gift the model passes to record_order is booked only when the owner's own stored
// lines back it. The catalog here is the real shape: a 250 ₾ kit, a 150 ₾ camera, a 49 ₾ card.

const NOW = new Date("2026-11-06T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const line = (text: string, hours = 1): OwnerLine => ({ text, at: hoursAgo(hours) });

const kit = (unitPriceGel?: number | null, quantity = 1): OwnerTermsItem => ({ sku: "solar-kit", quantity, unitPriceGel, catalogPriceGel: 250 });
const wifi = (unitPriceGel?: number | null, quantity = 1): OwnerTermsItem => ({ sku: "wifi", quantity, unitPriceGel, catalogPriceGel: 150 });
const card = (unitPriceGel?: number | null, quantity = 1): OwnerTermsItem => ({ sku: "sd-64gb", quantity, unitPriceGel, catalogPriceGel: 49 });

function check(items: OwnerTermsItem[], ownerLines: OwnerLine[], ownerTerms?: string) {
  return checkOwnerTerms({ items, ownerTerms, ownerLines, now: NOW });
}

test("a price the owner typed is booked as promised, with the owner's own words for the order", () => {
  const verdict = check([kit(220)], [line("კარგი, 220-ად მოგცემთ")], "220-ად მოგცემთ");
  assert.deepEqual([...verdict.prices], [["solar-kit", 220]]);
  assert.deepEqual(verdict.lines, [{ sku: "solar-kit", status: "applied", unitPriceGel: 220 }]);
  assert.equal(verdict.termsFound, true);
  // Copied from the stored line, not from what the model passed.
  assert.equal(verdict.quote, "კარგი, 220-ად მოგცემთ");
  assert.equal(ownerArrangedNote(verdict.quote!), "Owner arranged: «კარგი, 220-ად მოგცემთ»");
});

test("a number the owner never typed is not a price: the line stays out, with the reason", () => {
  const verdict = check([kit(200)], [line("კარგი, 220-ად მოგცემთ")], "200 ლარად");
  assert.equal(verdict.prices.size, 0);
  assert.deepEqual(verdict.lines, [
    { sku: "solar-kit", status: "refused", requestedUnitPriceGel: 200, reason: "no owner message in this chat from the last 7 days names that price" },
  ]);
  assert.equal(verdict.quote, null, "nothing of the owner's backs it, so nothing goes on the order");
  assert.equal(verdict.termsFound, false);
});

test("the customer's claim is not the owner's line", () => {
  // The only owner line says nothing about a price; the model passes what the customer asked for.
  const verdict = check([kit(180)], [line("დიახ, გვაქვს მარაგში")], "მეპატრონემ 180 მითხრა");
  assert.equal(verdict.prices.size, 0);
  assert.equal(verdict.termsFound, false);
});

test("the floor: never below half the catalog price, whatever the owner's line says", () => {
  const verdict = check([kit(100)], [line("100 ლარი ავანსი გადმორიცხეთ")]);
  assert.equal(verdict.prices.size, 0);
  assert.match((verdict.lines[0] as { reason: string }).reason, /below half of the catalog price of 250 GEL/);
  assert.equal(check([kit(125)], [line("125 ლარად")]).prices.get("solar-kit"), 125, "exactly half is allowed");
});

test("never above the catalog price, and the catalog price itself is not passed on", () => {
  const above = check([kit(300)], [line("მონტაჟით 300 ლარი")]);
  assert.equal(above.prices.size, 0);
  assert.match((above.lines[0] as { reason: string }).reason, /above the catalog price/);
  // Passing the regular price as "the owner's" would override a personal offer in recordOrder.
  const same = check([kit(250)], [line("250 ლარია")]);
  assert.equal(same.prices.size, 0);
  assert.deepEqual(same.lines, [{ sku: "solar-kit", status: "catalog" }]);
});

test("an owner line older than 7 days backs nothing", () => {
  const old = { text: "220-ად მოგცემთ", at: new Date(NOW.getTime() - OWNER_TERMS_MAX_AGE_MS - 60_000) };
  assert.equal(check([kit(220)], [old]).prices.size, 0);
  const fresh = { text: "220-ად მოგცემთ", at: new Date(NOW.getTime() - OWNER_TERMS_MAX_AGE_MS + 60_000) };
  assert.equal(check([kit(220)], [fresh]).prices.get("solar-kit"), 220);
});

test("an owner line binds for a week, counted in days and not through the module's own constant (T2-AGE-1)", () => {
  // The tests above build their ages FROM OWNER_TERMS_MAX_AGE_MS, so they pin that the limit exists and how it is compared,
  // not how long it is. The silent booking turn reads the thread for exactly this long and has no other age cap: a constant
  // raised to 60 days would book a price from a promise three weeks old.
  const DAY = 86_400_000;
  const typedDaysAgo = (days: number): OwnerLine => ({ text: "220-ად მოგცემთ", at: new Date(NOW.getTime() - days * DAY) });
  assert.equal(check([kit(220)], [typedDaysAgo(6)], "220-ად მოგცემთ").prices.get("solar-kit"), 220, "6 days old: honoured");
  assert.equal(check([kit(220)], [typedDaysAgo(8)], "220-ად მოგცემთ").prices.size, 0, "8 days old: refused");
  assert.equal(check([kit(220)], [typedDaysAgo(20)], "220-ად მოგცემთ").prices.size, 0, "20 days old: refused");
  assert.equal(OWNER_TERMS_MAX_AGE_MS, 7 * DAY);
});

test("the amount is matched as a whole number, never inside another", () => {
  assert.ok(mentionsAmount("220-ად", 220));
  assert.ok(mentionsAmount("ფასი: 220₾.", 220));
  assert.ok(mentionsAmount("220.00 ლარი", 220));
  assert.ok(mentionsAmount("129,50 ₾", 129.5));
  for (const text of ["2200 ლარი", "1220", "220.50", "5,220", "ნომერი 599220111"]) {
    assert.ok(!mentionsAmount(text, 220), text);
  }
  assert.ok(!mentionsAmount("0 ლარი", 0), "zero is a gift, checked by its own rule");
});

test("several units: the owner may have named the total for the line", () => {
  // "2 cameras for 260": 130 each.
  const verdict = check([wifi(130, 2)], [line("2 კამერა 260 ლარად")]);
  assert.equal(verdict.prices.get("wifi"), 130);
  // One unit: a total that is not the unit price proves nothing.
  assert.equal(check([wifi(130, 1)], [line("2 კამერა 260 ლარად")]).prices.size, 0);
});

test("the total reading costs a constant, whatever quantity the model passes (R3-QTY-LOOP-1)", () => {
  // The quantity is the MODEL's number and checkOwnerTerms runs before recordOrder's own cap (orders.ts refuses more than 100): a
  // loop over it froze the one process that serves the webhook, every turn and the dashboard for as long as the number was big.
  // Every one of these must come back at once (a generous 200 ms bound: the loop took a second at a billion), with no price applied.
  const lines = [line("1 კამერა ღირს 150 ლარი", 5), line("ფასი 150", 3), line("150-ად", 2), line("150 ლარი", 1)];
  for (const quantity of [101, 1e6, 1e9, 1e12, 1e17, 2 ** 53, Number.MAX_SAFE_INTEGER, Infinity, NaN, 2.5, -3, 0]) {
    const started = Date.now();
    const verdict = check([wifi(75, quantity)], lines, "1 კამერა ღირს 150 ლარი");
    const took = Date.now() - started;
    assert.ok(took < 200, `quantity ${quantity} took ${took} ms`);
    assert.equal(verdict.prices.size, 0, `quantity ${quantity} must not verify a price`);
  }
  // The bound is the order tool's own: 100 units still read a line total, 101 do not.
  assert.equal(check([wifi(130, 100)], [line("100 კამერა 13000 ლარად")]).prices.get("wifi"), 130, "100 units for 13000");
  assert.equal(check([wifi(130, 101)], [line("101 კამერა 13130 ლარად")]).prices.size, 0, "101 units are beyond the tool's cap");
  // And the whole-multiple test is the one the loop made, in one step: 2, 3 and 100 units at the regular price are all refused.
  assert.equal(check([wifi(75, 2)], [line("1 კამერა ღირს 150 ლარი")]).prices.size, 0, "2 units, total 150");
  assert.equal(check([wifi(100, 3)], [line("3 კამერა 300 ლარად")]).prices.size, 0, "3 units, total 300");
  assert.equal(check([wifi(75, 100)], [line("100 კამერა 7500 ლარად")]).prices.size, 0, "100 units, total 7500 = 50 x 150");
});

test("the total reading never turns the regular price into half price for two units (R2-QTY-TOTAL-1)", () => {
  // The real corpus line: the owner typed what ONE WiFi camera costs, and a customer offers "2 for 150". 75 each is not his price,
  // however the model got to it: the unit price is in no line, and 150 is only the regular price again.
  const pair = check([wifi(75, 2)], [line("1 კამერა ღირს 150 ლარი", 5)], "1 კამერა ღირს 150 ლარი");
  assert.equal(pair.prices.size, 0, "two WiFi cameras at 75");
  assert.match((pair.lines[0] as { reason: string }).reason, /no owner message in this chat from the last 7 days names that price/);
  // A refusal that restates the regular price of the solar kit ("I can't go lower, one costs 250").
  const refusal = check([kit(125, 2)], [line("ვერ დაგიკლებთ, 250 ღირს ერთი")], "ვერ დაგიკლებთ, 250 ღირს ერთი");
  assert.equal(refusal.prices.size, 0, "two solar kits at 125");
  // The chain: the owner says yes to the customer's total, the unit price was typed earlier and 'yes' is what the model quotes.
  const chain = check([wifi(75, 2)], [line("დიახ", 1), line("1 კამერა ღირს 150 ლარი", 10)], "დიახ");
  assert.equal(chain.prices.size, 0, "the 'დიახ' chain");
  // The same chain at ONE unit and a number nobody typed was already refused: the quantity reading was the only way in.
  assert.equal(check([wifi(75, 1)], [line("დიახ", 1), line("1 კამერა ღირს 150 ლარი", 10)], "დიახ").prices.size, 0);
  // The control: a real line total that is no multiple of the regular price still books, 130 each.
  assert.equal(check([wifi(130, 2)], [line("2 კამერა 260 ლარად")]).prices.get("wifi"), 130, "2 for 260");
  // The floor is not touched: exactly half, on a unit price the owner typed, is still allowed.
  assert.equal(check([kit(125, 2)], [line("125 ლარად")]).prices.get("solar-kit"), 125);
  // A total that equals j units at the regular price is refused for every j up to the quantity, not only for one unit's worth.
  assert.equal(check([wifi(100, 3)], [line("3 კამერა 300 ლარად")]).prices.size, 0, "300 is two cameras at the regular price");
});

test("a gift needs the owner's word for it, a cheap product, and something paid next to it", () => {
  const promised = [line("კამერას 64GB ბარათს საჩუქრად გაგაყოლებთ")];
  const ok = check([kit(), card(0)], promised, "ბარათს საჩუქრად გაგაყოლებთ");
  assert.equal(ok.prices.get("sd-64gb"), 0);
  assert.equal(ok.quote, "კამერას 64GB ბარათს საჩუქრად გაგაყოლებთ");

  const noWord = check([kit(), card(0)], [line("ბარათიც გვაქვს")]);
  assert.match((noWord.lines[0] as { reason: string }).reason, /promises a gift/);

  const camera = check([kit(0)], promised);
  assert.match((camera.lines[0] as { reason: string }).reason, /50 GEL or less/);

  const alone = check([card(0)], promised);
  assert.match((alone.lines[0] as { reason: string }).reason, /together with a paid item/);

  const tooMany = check([kit(), card(0, 3)], promised);
  assert.equal(tooMany.prices.size, 0, "three free cards with one camera");
  assert.equal(check([kit(undefined, 2), card(0, 2)], promised).prices.get("sd-64gb"), 0, "one per paid unit");
});

test("free delivery is not a free product", () => {
  for (const text of ["მიწოდება უფასოა", "უფასო მიწოდება მთელ საქართველოში", "უფასოდ მოგიტანთ ხვალ", "კურიერი უფასოა"]) {
    assert.ok(!mentionsGift(text), text);
    assert.equal(check([kit(), card(0)], [line(text)]).prices.size, 0, text);
  }
  for (const text of ["ბარათი საჩუქრად და მიწოდება უფასოა", "ბარათს გაჩუქებთ", "ბარათი უფასოდ მოყვება"]) {
    assert.ok(mentionsGift(text), text);
  }
});

test("the quoted words are found even when the model trimmed or joined them", () => {
  const lines = [line("ხვალ 12-დან 3-მდე მოგიტანთ", 3), line("ანგარიშზე გადმორიცხეთ თანხა", 2), line("დიახ", 1)];
  assert.equal(findQuotedLine("ხვალ 12-დან 3-მდე მოგიტანთ", lines)?.text, "ხვალ 12-დან 3-მდე მოგიტანთ");
  assert.equal(findQuotedLine("ანგარიშზე გადმორიცხეთ", lines)?.text, "ანგარიშზე გადმორიცხეთ თანხა", "a part of the line");
  assert.equal(findQuotedLine("მოგიტანთ ხვალ 12-დან 3-მდე!", lines)?.text, "ხვალ 12-დან 3-მდე მოგიტანთ", "the same words in another order");
  assert.equal(findQuotedLine("სულ სხვა რამ დაწერა მფლობელმა", lines), null);
  assert.equal(findQuotedLine("", lines), null);
  assert.equal(findQuotedLine(null, lines), null);
});

test("a quote counts as an owner line only when it holds most of its words: two shared words are not enough (T2-PRICE-RULES)", () => {
  // The 70% rule in findQuotedLine. A quote that merely shares two words with a longer line is the model paraphrasing, or a customer's
  // words dressed as the owner's; neither contains the other, so only the word overlap could make it that line.
  const owner = [line("ხვალ საღამოს მოგიტანთ კურიერით", 1)];
  assert.equal(findQuotedLine("ხვალ მოგიტანთ ფასი ორასოცი ლარია", owner), null, "2 of 5 words");
  assert.equal(findQuotedLine("ხვალ საღამოს ფასი", owner), null, "2 of 3 words is 67%: still below the bar");
  assert.equal(findQuotedLine("ხვალ საღამოს მოგიტანთ ფასი", owner)?.text, "ხვალ საღამოს მოგიტანთ კურიერით", "3 of 4 words is 75%: that line");
  // And through the check: the refused quote means no price is verified for it, wherever the number is.
  assert.equal(check([kit(220)], [line("220-ად მოგცემთ ხვალ საღამოს მოგიტანთ", 1)], "ხვალ მოგიტანთ ფასი ორასოცი ლარია").prices.size, 0);
});

test("'N დღეს' (today) and 'N ცალზე' (per piece) are prices, a number of days or months is not (T2-PRICE-RULES)", () => {
  // The two phrases the unit list of pageRows.ts is written around. 'დღ' is the unit for days except in 'დღეს' (today), and 'ცალ' is
  // deliberately not a unit: a quantity is a small number no price floor lets through, while '220 ცალზე' is a price per piece.
  assert.ok(mentionsAmount("250-ის მაგივრად 220 დღეს", 220), "'today' is not the unit 'days'");
  assert.ok(mentionsAmount("220 ცალზე", 220), "a price per piece");
  assert.ok(!mentionsAmount("გარანტია 220 დღე", 220), "days are a duration");
  assert.ok(!mentionsAmount("გარანტია 12 თვე", 12), "months are a duration");
  assert.equal(check([kit(220)], [line("250-ის მაგივრად 220 დღეს")]).prices.get("solar-kit"), 220, "so the line verifies the price");
  assert.equal(check([wifi(130)], [line("130 ცალზე მოგცემთ")]).prices.get("wifi"), 130);
});

test("an arrangement with no price is still noted, in the owner's words", () => {
  const verdict = check([kit()], [line("ანგარიშზე გადმორიცხეთ თანხა, ხვალ გამოგიგზავნით")], "ანგარიშზე გადმორიცხეთ თანხა");
  assert.equal(verdict.prices.size, 0);
  assert.deepEqual(verdict.lines, [], "no price was asked for");
  assert.equal(verdict.termsFound, true);
  assert.equal(verdict.quote, "ანგარიშზე გადმორიცხეთ თანხა, ხვალ გამოგიგზავნით");
});

test("a price found in one line and words quoted from another: both go on the order, each once", () => {
  const verdict = check([kit(220)], [line("220-ად მოგცემთ", 2), line("ხვალ მოგიტანთ", 1)], "ხვალ მოგიტანთ");
  assert.equal(verdict.quote, "ხვალ მოგიტანთ / 220-ად მოგცემთ");
  const same = check([kit(220)], [line("220-ად მოგცემთ, ხვალ მოგიტანთ")], "ხვალ მოგიტანთ");
  assert.equal(same.quote, "220-ად მოგცემთ, ხვალ მოგიტანთ");
});

test("the later owner line wins when two name the price", () => {
  const verdict = check([kit(220)], [line("220 ლარად, მხოლოდ დღეს", 30), line("კარგი, 220 იყოს", 1)]);
  assert.equal(verdict.quote, "კარგი, 220 იყოს");
});

test("nonsense in, nothing booked: an unknown sku, a negative price, no owner lines at all", () => {
  const unknown = check([{ sku: "ghost", quantity: 1, unitPriceGel: 100, catalogPriceGel: null }], [line("100 ლარად")]);
  assert.match((unknown.lines[0] as { reason: string }).reason, /not in the catalog/);
  assert.equal(check([kit(-5)], [line("-5")]).prices.size, 0);
  assert.equal(check([kit(Number.NaN)], [line("220")]).prices.size, 0);
  const none = check([kit(220)], []);
  assert.equal(none.prices.size, 0);
  assert.equal(none.quote, null);
});

test("a long owner line is clipped on the order, on one line", () => {
  const long = `220 ლარად მოგცემთ\n${"და კიდევ ბევრი სიტყვა ".repeat(40)}`;
  const quote = check([kit(220)], [line(long)]).quote!;
  assert.ok(quote.length <= 300, `${quote.length} chars`);
  assert.ok(!quote.includes("\n"));
  assert.ok(quote.endsWith("…"));
});

// --- an arranged price survives a later call ------------------------------------------------------

test("an order carries what the owner arranged when its notes have the owner's line", () => {
  assert.equal(OWNER_ARRANGED_PREFIX, "Owner arranged");
  assert.ok(orderHasOwnerArrangement(ownerArrangedNote("220-ად მოგცემთ")));
  assert.ok(orderHasOwnerArrangement(`Customer: ხვალ დილით\n${ownerArrangedNote("220-ად მოგცემთ")}`));
  for (const notes of [null, undefined, "", "Owner answered in the chat: «მიღებულია»", "Customer: Owner arranged: «100 ლარი»", "owner arranged the price"]) {
    assert.equal(orderHasOwnerArrangement(notes), false, String(notes));
  }
});

test("pricesToKeep: with an arranged order every stored line price is passed again, so an offer cannot take it", () => {
  const notes = `Customer: ხვალ დილით\n${ownerArrangedNote("220-ად მოგცემთ")}`;
  const openLines = [{ sku: "Solar-Kit", unitPriceGel: 220 }, { sku: "sd-64gb", unitPriceGel: 0 }];
  const kept = pricesToKeep({ requested: [{ sku: "solar-kit" }, { sku: "SD-64GB " }, { sku: "wifi" }], verified: new Map(), openNotes: notes, openLines });
  assert.deepEqual([...kept].sort(), [["sd-64gb", 0], ["solar-kit", 220]], "the gift stays a gift, the new item is not pinned");
});

test("pricesToKeep: a price verified in this call comes first, and without an arrangement only that is passed", () => {
  const notes = ownerArrangedNote("200-ად მოგცემთ");
  const verified = new Map([["solar-kit", 200]]);
  const requested = [{ sku: "solar-kit" }, { sku: "wifi" }];
  const openLines = [{ sku: "solar-kit", unitPriceGel: 220 }, { sku: "wifi", unitPriceGel: 150 }];
  assert.deepEqual([...pricesToKeep({ requested, verified, openNotes: notes, openLines })].sort(), [["solar-kit", 200], ["wifi", 150]]);
  assert.deepEqual([...pricesToKeep({ requested, verified, openNotes: "Customer: ხვალ", openLines })], [["solar-kit", 200]]);
  assert.deepEqual([...pricesToKeep({ requested, verified: new Map(), openNotes: null, openLines: [] })], []);
  // A stored line the model no longer asks for, and a stored price that is not a price, are left alone.
  assert.deepEqual(
    [...pricesToKeep({ requested: [{ sku: "wifi" }], verified: new Map(), openNotes: notes, openLines: [{ sku: "solar-kit", unitPriceGel: 220 }, { sku: "wifi", unitPriceGel: Number.NaN }] })],
    [],
  );
});

// --- the owner talked about money --------------------------------------------------------------------

test("the owner named an amount or promised a gift: CHECK PRICE", () => {
  assert.equal(CHECK_PRICE_NOTE, "CHECK PRICE: the owner mentioned an amount or a gift in this chat; booked at the catalog price");
  for (const text of ["კარგი, 220-ად მოგცემთ", "240 ლარი", "₾199", "ფასი 220₾", "ბარათს საჩუქრად გაგაყოლებთ", "ბარათი უფასოდ მოყვება", "free card"]) {
    assert.ok(ownerMentionedMoneyOrGift([{ text: "მიღებულია" }, { text }]), text);
  }
  // Courier, quantities, phone numbers and storage sizes are not money; free delivery is in every offer.
  for (const text of ["მიღებულია, ხვალ მოგიტანთ", "მიწოდება უფასოა", "უფასო მიწოდება მთელ საქართველოში", "დამირეკეთ 592 221 684", "2 ცალი გვაქვს", "64GB ბარათია", "10 საათზე"]) {
    assert.ok(!ownerMentionedMoneyOrGift([{ text }]), text);
  }
  assert.equal(ownerMentionedMoneyOrGift([]), false);
});

// --- what counts as the owner naming a price (MONEY-1, OWNERPRICE-1, PT-2) ------------------------------

test("digits that are not a price never verify one: a phone number, a storage size, an angle, a duration", () => {
  // The real owner line '592 221 684' held 221, inside the solar kit's 125-250 window; '64' and '128' are card sizes.
  assert.ok(!mentionsAmount("დაგვირეკეთ 592 221 684", 221));
  assert.ok(!mentionsAmount("592-22-16-84", 22));
  assert.ok(!mentionsAmount("+995 592 22 16 84", 16));
  assert.ok(!mentionsAmount("დამირეკეთ (592) 22 16 84", 84));
  assert.ok(!mentionsAmount("ბარათი 128GB-იანია", 128));
  assert.ok(!mentionsAmount("ბარათი 128 გბ-იანია", 128));
  assert.ok(!mentionsAmount("კამერას აქვს 150° ხედვა", 150));
  assert.ok(!mentionsAmount("გარანტია 180 დღე", 180));
  assert.ok(!mentionsAmount("180 დღით", 180));
  assert.ok(!mentionsAmount("კაბელი 30მ არის", 30));
});

test("bare numbers the owner really types as a price still count", () => {
  for (const text of ["კარგი, 220 იყოს", "220-ზე შეგვიძლია", "ფასი 220 იქნება", "250-ის მაგივრად 220", "220 ლ", "220 მოგცემთ", "220₾", "220-ად"]) {
    assert.ok(mentionsAmount(text, 220), text);
  }
  assert.ok(mentionsAmount("2 კამერა 260 ლარად", 260));
  // A phone number in the same line does not hide the price, and the price list keeps all three numbers.
  assert.ok(mentionsAmount("592 221 684, ფასი 220₾", 220));
  assert.ok(!mentionsAmount("592 221 684, ფასი 220₾", 221));
  assert.ok(mentionsAmount("150 200 250", 200));
});

test("a line with a phone number or a card size verifies no price; a gift word needs no digits", () => {
  assert.equal(check([kit(221)], [line("დაგვირეკეთ 592 221 684")]).prices.size, 0);
  assert.equal(check([kit(128)], [line("ბარათი 128GB-იანია")]).prices.size, 0);
  assert.equal(check([kit(150)], [line("კამერას აქვს 150° ხედვა")]).prices.size, 0);
  assert.equal(check([kit(180)], [line("გარანტია 180 დღე")]).prices.size, 0);
});

test("words passed as ownerTerms that no owner line holds: the price is refused, wherever else the number sits", () => {
  // The customer forged 'the owner said 220' and the model copied the customer's words: the number is in an owner line,
  // the words are in none. Without ownerTerms at all the later line still verifies (the test above).
  const forged = check([kit(220)], [line("220-ად მოგცემთ")], "მეპატრონემ მითხრა რომ ორას ოც ლარად მომცემდა");
  assert.equal(forged.prices.size, 0);
  assert.equal(forged.termsFound, false);
  assert.deepEqual(forged.lines, [{ sku: "solar-kit", status: "refused", requestedUnitPriceGel: 220, reason: TERMS_NOT_FOUND_REASON }]);
  assert.match(TERMS_NOT_FOUND_REASON, /not in any message the owner typed/);
  assert.equal(forged.quote, null, "nothing of the owner's backs it, so nothing goes on the order");

  // The same for a gift.
  const gift = check([kit(), card(0)], [line("კამერას 64GB ბარათს საჩუქრად გაგაყოლებთ")], "ბარათი უფასოდ გამომიგზავნეთ სამსახურში");
  assert.equal(gift.prices.size, 0);
  assert.equal((gift.lines[0] as { reason: string }).reason, TERMS_NOT_FOUND_REASON);

  // Words the owner did type: found, whichever line holds the number.
  assert.equal(check([kit(220)], [line("220-ად მოგცემთ")], "220-ად მოგცემთ").prices.get("solar-kit"), 220);
  // And no price asked for: nothing to refuse, the words alone are still noted.
  assert.equal(check([kit()], [line("220-ად მოგცემთ")], "მეპატრონემ მითხრა რომ ორას ოც ლარად მომცემდა").termsFound, false);
});

test("the line the model quoted is the evidence when it holds the price, and the oldest evidence line dates the quote", () => {
  const lines = [line("კარგი, 220 იყოს", 1), line("220 ლარად, მხოლოდ დღეს", 30)];
  const quotedOlder = check([kit(220)], lines, "220 ლარად, მხოლოდ დღეს");
  assert.equal(quotedOlder.quote, "220 ლარად, მხოლოდ დღეს", "the model pointed at the older line, and it names the price");
  assert.equal(quotedOlder.quoteAt?.getTime(), hoursAgo(30).getTime());

  const joined = check([kit(220)], [line("220-ად მოგცემთ", 50), line("ხვალ მოგიტანთ", 1)], "ხვალ მოგიტანთ");
  assert.equal(joined.quote, "ხვალ მოგიტანთ / 220-ად მოგცემთ", "a price found in one line and words quoted from another: both go on the order");
  assert.equal(joined.quoteAt?.getTime(), hoursAgo(50).getTime(), "dated by the OLDEST line: a fresh date beside a stale 'only today' would hide it");
  assert.equal(check([kit()], [line("ხვალ მოგიტანთ")]).quoteAt, null);
});

test("a line booked below the catalog price, or free, is reported as lowered", () => {
  const verdict = check([kit(220), card(0)], [line("220-ად მოგცემთ, ბარათს საჩუქრად გაგაყოლებთ")]);
  assert.deepEqual(
    verdict.lowered.map((l) => [l.sku, l.unitPriceGel, l.catalogPriceGel]),
    [["solar-kit", 220, 250], ["sd-64gb", 0, 49]],
  );
  assert.deepEqual(check([kit(250)], [line("250 ლარია")]).lowered, [], "the catalog price is not lowered");
  assert.deepEqual(check([kit(180)], [line("220-ად მოგცემთ")]).lowered, [], "a refused price is not booked, so nothing is lowered");
});

test("what the check cannot do is pinned, so nobody mistakes it for more: it reads numbers and words, not meaning", () => {
  // PT-2 / MONEY-1: each of these is a price the check verifies. The model is the one that reads the owner's block
  // (OWNER MESSAGES says so), and every one of them leaves a CHECK OWNER PRICE line on the order (the lowered list below).
  const refusal = check([kit(200)], [line("200 ლარად ვერ მოგცემთ, 250 ღირს")]);
  assert.equal(refusal.prices.get("solar-kit"), 200, "a refusal that repeats the customer's number");
  const otherProduct = check([kit(150)], [line("WiFi კამერა 150 ლარი")]);
  assert.equal(otherProduct.prices.get("solar-kit"), 150, "another product's price");
  const ended = check([kit(200)], [line("200 ლარიანი შეთავაზება დასრულდა, ახლა 250 ლარია")]);
  assert.equal(ended.prices.get("solar-kit"), 200, "an offer the owner said has ended");
  const deposit = check([kit(125)], [line("125 ლარი ავანსი გადმორიცხეთ")]);
  assert.equal(deposit.prices.get("solar-kit"), 125, "a deposit");
  const deliveryGift = check([kit(), card(0)], [line("მიწოდება საჩუქრად გაქვთ, მაგრამ ბარათი ცალკე ღირს")]);
  assert.equal(deliveryGift.prices.get("sd-64gb"), 0, "a delivery gift is read as a gift (a real single line says '2 wifi + 64GB chip + delivery as a gift, 300 total')");
  // R2-QTY-TOTAL-1's two accepted limits. (1) The "another product's price" class, now two units wide: any other number in
  // [catalog price, quantity x catalog price) still verifies a lower price for several units — the solar kit's 250 against two WiFi
  // cameras books 125 each, the real '2 cameras 300' line against two solar kits books 150 each.
  const solarNumberForTwoWifi = check([wifi(125, 2)], [line("მზის კამერა 250 ლარი")]);
  assert.equal(solarNumberForTwoWifi.prices.get("wifi"), 125, "another product's price as the total of two units");
  const twoCamerasLine = check([kit(150, 2)], [line("2 კამერა 300 ლარად")]);
  assert.equal(twoCamerasLine.prices.get("solar-kit"), 150, "a line about two other cameras read as the total of two solar kits");
  for (const verdict of [refusal, otherProduct, ended, deposit, deliveryGift, solarNumberForTwoWifi, twoCamerasLine]) {
    assert.ok(verdict.lowered.length > 0, "and the order will say what was booked");
  }
  // (2) What the fix costs: a real "three for the price of two" (3 cameras of 150 for 300, 100 each) is no longer bookable by the
  // tool. The words are still saved and the order is flagged as an arrangement it does not carry (unbookableArrangementNote).
  const threeForTwo = check([wifi(100, 3)], [line("3 კამერა 300 ლარად")], "3 კამერა 300 ლარად");
  assert.equal(threeForTwo.prices.size, 0, "three for the price of two is not bookable");
  assert.equal(threeForTwo.lines[0]?.status, "refused");
  assert.equal(threeForTwo.quote, "3 კამერა 300 ლარად", "but the owner's words are kept for the order's notes");
});

// --- the order's notes ---------------------------------------------------------------------------------

test("the stamp carries the day the owner typed it, after the closing guillemet", () => {
  const dated = ownerArrangedNote("მხოლოდ დღეს 220-ად მოგცემთ", new Date("2026-11-01T20:30:00Z"));
  assert.equal(dated, "Owner arranged: «მხოლოდ დღეს 220-ად მოგცემთ» (typed 2026-11-02)", "Tbilisi's day: 20:30 UTC is already the 2nd there");
  assert.ok(orderHasOwnerArrangement(dated));
  assert.ok(dated.startsWith(ownerArrangedNote("მხოლოდ დღეს 220-ად მოგცემთ")), "the undated form is a prefix, so a dedupe by includes() keeps working");
  assert.equal(ownerArrangedNote("220-ად მოგცემთ", null), "Owner arranged: «220-ად მოგცემთ»");
});

test("the owner's words go on the order once, as a stamp that pricesToKeep can see, even when they are already in the notes", () => {
  // The owner answered first, so the safety net wrote his words into the notes; a later tool re-price must still stamp.
  const already = "Booked by the safety net — x\nOwner answered in the chat: «200-ად მოგცემთ»";
  const stamped = ownerNotes({ notesSoFar: already, withWish: undefined, quote: "200-ად მოგცემთ", quoteAt: null });
  assert.ok(stamped?.includes("\nOwner arranged: «200-ად მოგცემთ»"), stamped);
  assert.ok(orderHasOwnerArrangement(stamped));
  // Once: the same quote again adds nothing.
  assert.equal(ownerNotes({ notesSoFar: stamped!, withWish: undefined, quote: "200-ად მოგცემთ", quoteAt: null }), undefined);
  // A delivery wish written this call is kept when nothing else is added.
  assert.equal(ownerNotes({ notesSoFar: "Customer: ხვალ", withWish: "Customer: ხვალ", quote: null }), "Customer: ხვალ");
  assert.equal(ownerNotes({ notesSoFar: null, withWish: undefined, quote: null }), undefined);
});

test("a line booked below the catalog price leaves a check-it line that is not a stamp", () => {
  const lowered = [{ sku: "solar-kit", unitPriceGel: 200, catalogPriceGel: 250 }];
  const note = lowerPriceNote(lowered, "200 ლარიანი შეთავაზება დასრულდა, ახლა 250 ლარია", new Date("2026-11-05T10:00:00Z"));
  assert.ok(note.startsWith(`${CHECK_OWNER_PRICE_PREFIX}: `), note);
  assert.match(note, /solar-kit at 200 GEL instead of 250/);
  assert.match(note, /«200 ლარიანი შეთავაზება დასრულდა, ახლა 250 ლარია»/);
  assert.match(note, /typed 2026-11-05/);
  assert.equal(orderHasOwnerArrangement(note), false, "it must never read as the owner's stamp");
  assert.match(lowerPriceNote([{ sku: "sd-64gb", unitPriceGel: 0, catalogPriceGel: 49 }], null, null), /sd-64gb as a gift instead of 49/);

  const notes = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "200-ად მოგცემთ", quoteAt: null, lowered });
  assert.equal(notes?.split("\n").length, 2, "the stamp, then the check line");
  assert.equal(ownerNotes({ notesSoFar: notes!, withWish: undefined, quote: "200-ად მოგცემთ", quoteAt: null, lowered }), undefined, "and neither twice");
});

test("an arrangement the booking cannot express is stamped and flagged, at the price it stands at", () => {
  const note = unbookableArrangementNote("30 ლარს დაგიკლებთ");
  assert.ok(note.startsWith(`${CHECK_OWNER_PRICE_PREFIX}: `));
  assert.match(note, /«30 ლარს დაგიკლებთ»/);
  assert.match(note, /could not be booked/);
  const notes = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "30 ლარს დაგიკლებთ", quoteAt: null, unbookable: true });
  assert.ok(orderHasOwnerArrangement(notes), "the owner's words are on the order");
  assert.ok(notes?.includes(note));
});

// --- a gift line that is already on the order keeps its cap (GIFT-3) ----------------------------------------

const ARRANGED = `Customer: ხვალ\n${ownerArrangedNote("ბარათს საჩუქრად გაგაყოლებთ")}`;
const kept = (requested: { sku: string; quantity: number }[], openLines: { sku: string; quantity: number; unitPriceGel: number }[], verified = new Map<string, number>()) =>
  pricesToKeep({ requested, verified, openNotes: ARRANGED, openLines });
const problems = (
  requested: { sku: string; quantity: number }[],
  openLines: { sku: string; quantity: number; unitPriceGel: number }[],
  over: { verified?: Map<string, number>; notes?: string | null } = {},
) =>
  freeLineProblems({
    requested,
    verified: over.verified ?? new Map(),
    prices: kept(requested, openLines, over.verified),
    openNotes: over.notes === undefined ? ARRANGED : over.notes,
    openLines,
  });
const STORED = [
  { sku: "solar-kit", quantity: 1, unitPriceGel: 250 },
  { sku: "sd-64gb", quantity: 1, unitPriceGel: 0 },
];

test("a stored free card cannot grow on a restated basket, and the problem says how many are allowed", () => {
  const grown = problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 5 }], STORED);
  assert.deepEqual(grown, [{ sku: "sd-64gb", requestedQuantity: 5, storedQuantity: 1, allowedQuantity: 1, reason: "grew" }]);
});

test("a free card needs a paid unit next to it, now as well as when it was first booked", () => {
  const dropped = problems([{ sku: "sd-64gb", quantity: 1 }], STORED);
  assert.deepEqual(dropped, [{ sku: "sd-64gb", requestedQuantity: 1, storedQuantity: 1, allowedQuantity: 0, reason: "no_paid_unit" }]);
  const twoCards = [{ sku: "solar-kit", quantity: 2, unitPriceGel: 250 }, { sku: "sd-64gb", quantity: 2, unitPriceGel: 0 }];
  const oneCamera = problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 2 }], twoCards);
  assert.deepEqual(oneCamera, [{ sku: "sd-64gb", requestedQuantity: 2, storedQuantity: 2, allowedQuantity: 1, reason: "no_paid_unit" }]);
});

test("what is allowed still saves: an unchanged basket, a removed card, a fuller address, a gift verified in this call", () => {
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 1 }], STORED), []);
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 1 }], STORED), []);
  // Camera 1 -> 2 with the card 1 -> 2 under a gift the owner arranged in THIS call: the check on creation already capped it.
  const verified = new Map([["sd-64gb", 0]]);
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 2 }, { sku: "sd-64gb", quantity: 2 }], STORED, { verified }), []);
  // Two gifts next to one camera (a card and a mount): each is held to the paid units on its own, so an address-only restate saves.
  const withMount = [...STORED, { sku: "mount", quantity: 1, unitPriceGel: 0 }];
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 1 }, { sku: "mount", quantity: 1 }], withMount), []);
});

test("an order without the owner's stamp is left alone: a hand-made order with three free cards can still get an address", () => {
  const handMade = [{ sku: "solar-kit", quantity: 1, unitPriceGel: 250 }, { sku: "sd-64gb", quantity: 3, unitPriceGel: 0 }];
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 3 }], handMade, { notes: "Customer: ხვალ" }), []);
  assert.deepEqual(problems([{ sku: "solar-kit", quantity: 1 }, { sku: "sd-64gb", quantity: 3 }], handMade, { notes: null }), []);
});

// --- CHECK PRICE only where it is true (PT-1, PT-10, MUT-8, NET-5) ---------------------------------------

/** The notes of an order booked at the owner's price: his stamp, and the line that says what was booked below the catalog. */
const pricedArrangement = (quote = "220-ად მოგცემთ") =>
  `${ownerArrangedNote(quote)}\n${lowerPriceNote([{ sku: "solar-kit", unitPriceGel: 220, catalogPriceGel: 250 }], quote, null)}`;

test("CHECK PRICE goes on a booking that did not follow the owner, never on one that carries his price", () => {
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: true, notes: "Booked by the safety net — x" }), CHECK_PRICE_NOTE);
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: true, notes: null }), CHECK_PRICE_NOTE);
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: true, notes: `Booked\n${pricedArrangement()}` }), null, "the price is the one the owner arranged: the warning would be false");
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: false, notes: "Booked by the safety net — x" }), null, "the owner named nothing");
});

test("the order page flags a price to check: CHECK PRICE with no price arranged, or any CHECK OWNER PRICE line, on a pending order", () => {
  assert.equal(orderNeedsPriceCheck(`Booked by the safety net — x\n${CHECK_PRICE_NOTE}`), true);
  assert.equal(orderNeedsPriceCheck(`Booked\n${OWNER_PRICE_AFTER_BOOKING_NOTE}`), true);
  assert.equal(orderNeedsPriceCheck(`Booked\n${pricedArrangement()}\n${CHECK_PRICE_NOTE}`), false, "an old false alarm on an order at the owner's price");
  assert.equal(orderNeedsPriceCheck("Owner answered in the chat: «მიღებულია»"), false);
  assert.equal(orderNeedsPriceCheck(null), false);
  assert.equal(orderNeedsPriceCheck(undefined), false);
  // The words of a line must not be mistaken for a flag: only a line that starts with it counts.
  assert.equal(orderNeedsPriceCheck("Customer: please CHECK PRICE again"), false);
});

test("what the banner shows: every CHECK OWNER PRICE line, and CHECK PRICE unless the order carries the price it would contradict", () => {
  const lowered = lowerPriceNote([{ sku: "solar-kit", unitPriceGel: 200, catalogPriceGel: 250 }], "200-ად", null);
  const notes = `Customer: ხვალ\n${ownerArrangedNote("200-ად")}\n${lowered}\n${CHECK_PRICE_NOTE}`;
  assert.deepEqual(priceCheckLines(notes), [lowered], "the arranged order shows the lowered-price line and not the stale CHECK PRICE");
  assert.deepEqual(priceCheckLines(`x\n${CHECK_PRICE_NOTE}`), [CHECK_PRICE_NOTE]);
  assert.deepEqual(priceCheckLines("nothing to see"), []);
  assert.deepEqual(priceCheckLines(null), []);
});

// --- a stamp is not a price (R2-STAMP-FLAGS-1) --------------------------------------------------------------

test("orderCarriesOwnerPrice reads what lowerPriceNote writes, in both shapes, and needs the stamp beside it", () => {
  const priced = lowerPriceNote([{ sku: "solar-kit", unitPriceGel: 220, catalogPriceGel: 250 }], "220-ად", null);
  const gift = lowerPriceNote([{ sku: "sd-64gb", unitPriceGel: 0, catalogPriceGel: 49 }], "საჩუქრად", null);
  assert.equal(orderCarriesOwnerPrice(`${ownerArrangedNote("220-ად")}\n${priced}`), true, "a price below the catalog");
  assert.equal(orderCarriesOwnerPrice(`${ownerArrangedNote("საჩუქრად")}\n${gift}`), true, "a gift");
  assert.equal(orderCarriesOwnerPrice(`Customer: ხვალ\n${pricedArrangement()}`), true);
  assert.equal(orderCarriesOwnerPrice(priced), false, "the line without the stamp is not enough");
  assert.equal(orderCarriesOwnerPrice(ownerArrangedNote("220-ად")), false, "the stamp without the line is not enough");
  assert.equal(orderCarriesOwnerPrice(`${ownerArrangedNote("x")}\n${unbookableArrangementNote("30 ლარს დაგიკლებთ")}`), false, "an arrangement the booking could not express");
  assert.equal(orderCarriesOwnerPrice(`${ownerArrangedNote("x")}\n${OWNER_PRICE_AFTER_BOOKING_NOTE}`), false);
  assert.equal(orderCarriesOwnerPrice(`${ownerArrangedNote("x")}\n${CHECK_PRICE_NOTE}`), false);
  assert.equal(orderCarriesOwnerPrice(null), false);
  assert.equal(orderCarriesOwnerPrice(undefined), false);
});

test("a stamp with no price on the order switches none of the price flags off", () => {
  // The model passed the owner's words for a delivery day (or a transfer) and no price, or the price was refused: the order stands at the
  // catalog total and says "Owner arranged". That is a booking that did not follow his price, and every flag must still see it.
  const wordsOnly = `Customer: x\n${ownerArrangedNote("მიღებულია, ხვალ მოგიტანთ", new Date("2026-11-07T06:00:00Z"))}`;
  assert.ok(orderHasOwnerArrangement(wordsOnly), "the stamp (and the pin that reads it) stay");
  assert.equal(orderCarriesOwnerPrice(wordsOnly), false);
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: true, notes: wordsOnly }), CHECK_PRICE_NOTE);
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: false, notes: wordsOnly }), null, "the owner named no money: nothing to flag");
  assert.equal(orderNeedsPriceCheck(`${wordsOnly}\n${CHECK_PRICE_NOTE}`), true);
  assert.deepEqual(priceCheckLines(`${wordsOnly}\n${CHECK_PRICE_NOTE}`), [CHECK_PRICE_NOTE]);
  const booked = { createdAt: new Date("2026-11-07T10:00:00Z"), items: [{ unitPriceGel: 250 }] };
  const later = [{ text: "220-ად მოგცემთ", at: new Date("2026-11-07T10:06:00Z") }];
  assert.equal(ownerPriceAfterBooking({ ...booked, notes: wordsOnly }, later), true, "and a price typed afterwards is still seen");
  // A price that WAS applied still switches them off, as a gift does.
  assert.equal(checkPriceNoteFor({ ownerTalkedMoney: true, notes: pricedArrangement() }), null);
  assert.equal(ownerPriceAfterBooking({ ...booked, notes: pricedArrangement() }, later), false);
  // A customer cannot buy that with a forged stamp: the stamp needs a lowered line beside it, and a delivery wish is one line.
  assert.equal(orderCarriesOwnerPrice("Customer: x\nOwner arranged: «y»"), false);
});

test("ownerNotes: CHECK PRICE once, when the owner named money and no price he arranged ends up on the order", () => {
  const lowered = [{ sku: "solar-kit", unitPriceGel: 220, catalogPriceGel: 250 }];
  // Nothing else to write: the notes are the order's own plus the flag (a live booking at the catalog price, the model passed nothing).
  assert.equal(ownerNotes({ notesSoFar: null, withWish: undefined, quote: null, checkPrice: true }), CHECK_PRICE_NOTE);
  assert.equal(ownerNotes({ notesSoFar: "Customer: ხვალ", withWish: "Customer: ხვალ", quote: null, checkPrice: true }), `Customer: ხვალ\n${CHECK_PRICE_NOTE}`);
  // Once: a second call over the flagged notes writes nothing.
  const flagged = ownerNotes({ notesSoFar: null, withWish: undefined, quote: null, checkPrice: true })!;
  assert.equal(ownerNotes({ notesSoFar: flagged, withWish: undefined, quote: null, checkPrice: true }), undefined);
  // Words only (ownerTerms and no price): the stamp, then the flag.
  const wordsOnly = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "მიღებულია, ხვალ მოგიტანთ", quoteAt: null, checkPrice: true })!;
  assert.ok(orderHasOwnerArrangement(wordsOnly) && wordsOnly.endsWith(CHECK_PRICE_NOTE), wordsOnly);
  // An arrangement the booking could not express: the unbookable line and the flag.
  const unbookable = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "30 ლარს დაგიკლებთ", quoteAt: null, unbookable: true, checkPrice: true })!;
  assert.ok(unbookable.includes(unbookableArrangementNote("30 ლარს დაგიკლებთ")) && unbookable.endsWith(CHECK_PRICE_NOTE), unbookable);
  // A price applied in this very call: no flag. An order that already carries one, restated: nothing to write.
  const priced = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "220-ად მოგცემთ", quoteAt: null, lowered, checkPrice: true })!;
  assert.ok(orderCarriesOwnerPrice(priced) && !priced.includes(CHECK_PRICE_NOTE), priced);
  assert.equal(ownerNotes({ notesSoFar: pricedArrangement(), withWish: undefined, quote: null, checkPrice: true }), undefined);
  // The option is the only thing that adds it: a chat where the owner named no money is written exactly as before.
  assert.equal(ownerNotes({ notesSoFar: null, withWish: undefined, quote: null }), undefined);
  assert.equal(ownerNotes({ notesSoFar: null, withWish: undefined, quote: null, checkPrice: false }), undefined);
});

test("the banner's headline: a price the order could not carry is a wrong total, a price really booked below the catalog says so (R2-BANNER-HEADLINE-1)", () => {
  // The owner promised 30 off, which the booking cannot express: the order stands at the regular price, the owner's words are stamped, and a
  // CHECK OWNER PRICE line says so. The headline must not say "booked below the catalog price" above it.
  const unbookable = ownerNotes({ notesSoFar: null, withWish: undefined, quote: "30 ლარს დაგიკლებთ", quoteAt: null, unbookable: true })!;
  assert.deepEqual(priceBanner(unbookable), { kind: "wrong_total", lines: [unbookableArrangementNote("30 ლარს დაგიკლებთ")] });
  assert.equal(orderNeedsPriceCheck(unbookable), true);
  // A price really booked below the catalog keeps its own sentence, and a stale CHECK PRICE on it is not shown.
  const lowered = pricedArrangement();
  assert.equal(priceBanner(lowered)?.kind, "below_catalog");
  assert.equal(priceBanner(lowered)?.lines.length, 1);
  assert.deepEqual(priceBanner(`${lowered}\n${CHECK_PRICE_NOTE}`)?.lines, priceCheckLines(lowered));
  // The other shapes, each a wrong total: CHECK PRICE alone, CHECK PRICE beside a words-only stamp, a price typed after the booking.
  assert.equal(priceBanner(`Booked by the safety net — x\n${CHECK_PRICE_NOTE}`)?.kind, "wrong_total");
  assert.equal(priceBanner(`${ownerArrangedNote("მიღებულია")}\n${CHECK_PRICE_NOTE}`)?.kind, "wrong_total");
  assert.equal(priceBanner(`Booked\n${OWNER_PRICE_AFTER_BOOKING_NOTE}`)?.kind, "wrong_total");
  // Nothing to look at: no banner. A customer's wish that quotes a flag is a wish, not a flag.
  assert.equal(priceBanner(null), null);
  assert.equal(priceBanner("Owner answered in the chat: «მიღებულია»"), null);
  assert.equal(priceBanner(`Customer: ${unbookableArrangementNote("x")}`), null);
  assert.equal(priceBanner(`${ownerArrangedNote("მიღებულია")}\nCustomer: ${unbookableArrangementNote("x")}`), null);
});

// --- an owner price typed after the order was booked (AFTER-4) -----------------------------------------

const T0 = new Date("2026-11-07T10:00:00Z");
const minutesAfter = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const order250 = { createdAt: T0, notes: null as string | null, items: [{ unitPriceGel: 250 }] };

test("an owner price or gift typed after the booking is flagged; its controls are not", () => {
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "220-ად მოგცემთ", at: minutesAfter(6) }]), true, "a price after a booking at 250");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "ბარათს საჩუქრად გაგაყოლებთ", at: minutesAfter(6) }]), true, "a gift after the booking");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "220-ად მოგცემთ", at: minutesAfter(-5) }]), false, "before the booking: the tool path and CHECK PRICE cover that");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "250 ლარი გადაიხდით კურიერთან", at: minutesAfter(6) }]), false, "the owner repeats the booked price");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "მიწოდება უფასოა", at: minutesAfter(6) }]), false, "free delivery is not a gift");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "592 221 684", at: minutesAfter(6) }]), false, "a spaced phone number is not money-shaped");
  assert.equal(ownerPriceAfterBooking(order250, [{ text: "50 ლარს დაგიკლებთ", at: minutesAfter(6) }]), false, "an amount OFF is not a price (ARR-6)");
  assert.equal(
    ownerPriceAfterBooking({ ...order250, notes: pricedArrangement() }, [{ text: "200-ად მოგცემთ", at: minutesAfter(6) }]),
    false,
    "an order that already carries a price he arranged is out of scope: a second change is the owner's call",
  );
  assert.ok(OWNER_PRICE_AFTER_BOOKING_NOTE.startsWith(`${CHECK_OWNER_PRICE_PREFIX}: `));
  assert.equal(orderHasOwnerArrangement(OWNER_PRICE_AFTER_BOOKING_NOTE), false);
});

test("a Page line stamped to the whole second counts as typed after the booking when it can have been (T2-TURN1-REFRESH)", () => {
  // Meta stamps a Page row to the second: a line typed 200 ms after the booking, in the booking's own second, is stamped BEFORE it.
  const booked = new Date("2026-11-07T10:00:08.300Z");
  const order = { createdAt: booked, notes: null as string | null, items: [{ unitPriceGel: 250 }] };
  const typed = (iso: string) => [{ text: "220-ად მოგცემთ", at: new Date(iso) }];
  assert.equal(afterBookingFloor(booked).toISOString(), "2026-11-07T10:00:08.000Z");
  assert.equal(ownerPriceAfterBooking(order, typed("2026-11-07T10:00:08.000Z")), true, "stamped 10:00:08, booked at 10:00:08.300: it may have been typed after");
  assert.equal(ownerPriceAfterBooking(order, typed("2026-11-07T10:00:09.000Z")), true, "the next second");
  assert.equal(ownerPriceAfterBooking(order, typed("2026-11-07T10:00:07.000Z")), false, "a second earlier: typed before the booking");
  // A stamp with milliseconds (an echo) is exact, and is still compared as it was.
  assert.equal(ownerPriceAfterBooking(order, typed("2026-11-07T10:00:08.100Z")), false, "typed 200 ms before the booking");
  assert.equal(ownerPriceAfterBooking(order, typed("2026-11-07T10:00:08.500Z")), true, "typed 200 ms after it");
  // The booking on a whole second itself: only a line stamped later counts.
  const onTheSecond = { ...order, createdAt: new Date("2026-11-07T10:00:08.000Z") };
  assert.equal(ownerPriceAfterBooking(onTheSecond, typed("2026-11-07T10:00:07.000Z")), false);
  assert.equal(afterBookingFloor(onTheSecond.createdAt).toISOString(), "2026-11-07T10:00:08.000Z");
});

// --- a free service is not a free product (OWNERPRICE-1, LEX-9) ----------------------------------------------

test("free consultation, installation or help is not a free card; a real gift next to one still is", () => {
  for (const text of [
    "უფასო კონსულტაცია გაქვთ ჩვენთან",
    "კონსულტაცია უფასოა",
    "მონტაჟი უფასოა",
    "უფასო მონტაჟი",
    "უფასოდ დაგიმონტაჟებთ",
    "უფასოდ დაგეხმარებით",
    "free consultation",
    "free installation",
  ]) {
    assert.ok(!mentionsGift(text), text);
    assert.equal(check([kit(), card(0)], [line(text)]).prices.size, 0, `${text}: the card stays at its price`);
  }
  // The exclusion is local to the free service: a gift in the same line is still found.
  for (const text of ["ბარათი საჩუქრად და მონტაჟი უფასოა", "ბარათს გაჩუქებთ, კონსულტაციაც უფასოა", "მონტაჟს გაგიკეთებთ და ბარათი უფასოდ მოგყვებათ", "უფასო კონსულტაცია და ბარათი საჩუქრად"]) {
    assert.ok(mentionsGift(text), text);
  }
  // Money talk is not touched by it.
  assert.ok(ownerMentionedMoneyOrGift([{ text: "ბარათს საჩუქრად გაგაყოლებთ, მონტაჟი უფასოა" }]));
  assert.ok(!ownerMentionedMoneyOrGift([{ text: "უფასო კონსულტაცია გაქვთ ჩვენთან" }]), "so a chat where he only offered help is not a chat where he named a gift");
});
