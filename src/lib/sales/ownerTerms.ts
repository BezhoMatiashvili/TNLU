/**
 * A price or a gift the owner promised a customer in the chat is booked as promised — but only when
 * code can find that promise in a message the owner typed.
 *
 * Why code and not the prompt: the order total is what the courier collects. Before this, the owner
 * could type "220-ად მოგცემთ", the customer agreed, and the bot booked the catalog's 250 and was
 * told to confirm it — the chat and the database saying two different numbers. Letting the model
 * pass a price fixes that, and opens the opposite hole (a customer talking the bot into a discount),
 * so every number it passes is checked here against the owner's own stored lines:
 *
 *  - a paid price must appear as a number in an owner line of this chat from the last 7 days
 *    (per unit, or the line's total when several units are bought and that total is not just the
 *    regular price again: namesPrice), must not be above the catalog price, and must not be below
 *    half of it. A phone number, a storage size, an angle or a duration is not a number the owner
 *    named as a price (mentionsAmount);
 *  - a free line needs a gift or "free" word in such a line (free delivery does not count), is
 *    allowed only for a product the catalog sells for 50 ₾ or less, and only next to something paid;
 *  - when the model also passes the owner's words (ownerTerms), those words must be found in an owner
 *    line: a customer's "the owner told me 220" copied into ownerTerms verifies nothing, however many
 *    owner lines hold the number.
 *
 * What goes on the order is copied from the stored owner line, never from the model's wording.
 *
 * What this check cannot do is read: it cannot tell a promise from a refusal that repeats the
 * customer's number, an offer that has ended, another product's price or a deposit. Those are the
 * model's to read in the owner's block, and every line booked below the catalog price therefore also
 * leaves a "CHECK OWNER PRICE" note on the order (lowerPriceNote) that no wording can switch off.
 *
 * Only lines the owner typed count: a message Claude sent to the chat (send_message) is not an owner
 * line (lib/bot/broadcasts.ts), so "220 ₾ only today" stops being a price the day it ends.
 *
 * Pure: the caller loads the owner lines (lib/bot/history.ts) and the catalog prices.
 */
import { ownerQuotedPrices, pageStampMs, withoutNonMoneyNumbers } from "@/lib/bot/pageRows";

/** One message the owner typed to this customer. */
export type OwnerLine = { text: string; at: Date };

export type OwnerTermsItem = {
  sku: string;
  quantity: number;
  /** What the model asked to book this line at, per unit; absent when it asked for nothing. */
  unitPriceGel?: number | null;
  /** The product's regular price; null when the sku is not in the catalog (recordOrder will refuse it). */
  catalogPriceGel: number | null;
};

/** Owner lines older than this carry no price: the same week the bot's history covers. */
export const OWNER_TERMS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A paid line is never booked below this share of the catalog price on a chat message alone. */
export const OWNER_PRICE_FLOOR_SHARE = 0.5;
/** Only something this cheap may be given away: the 64 GB card, never a camera. */
export const FREE_LINE_MAX_CATALOG_GEL = 50;
/** How much of the owner's line is copied onto the order. */
const QUOTE_MAX_CHARS = 300;

export type OwnerPriceVerdict =
  | { sku: string; status: "applied"; unitPriceGel: number }
  /** Asked for the catalog price itself: nothing to check, and nothing passed on (a personal price may be lower). */
  | { sku: string; status: "catalog" }
  | { sku: string; status: "refused"; requestedUnitPriceGel: number; reason: string };

/** A line the check booked below the catalog price (or free), and what the catalog charges for it. */
export type LoweredLine = { sku: string; unitPriceGel: number; catalogPriceGel: number };

export type OwnerTermsVerdict = {
  /** Lowercase sku → the unit price to book. Only lines that passed every check. */
  prices: Map<string, number>;
  /** One entry per line the model passed a price for. */
  lines: OwnerPriceVerdict[];
  /** The owner's own words for the order's notes, copied from the stored lines; null when none apply. */
  quote: string | null;
  /** When the OLDEST line the quote is made of was typed; null with no quote. */
  quoteAt: Date | null;
  /** The model's quoted words were found in an owner line. */
  termsFound: boolean;
  /** Every applied line that is below its catalog price: what lowerPriceNote asks a person to look at. */
  lowered: LoweredLine[];
};

/**
 * Why a price is refused when the words the model passed as ownerTerms are in no owner line. Exported
 * because the tool result adds "copy the owner's line" to this one refusal and to no other.
 */
export const TERMS_NOT_FOUND_REASON =
  "the words you passed as ownerTerms are not in any message the owner typed in this chat — copy the owner's line word for word";

function recentLines(ownerLines: readonly OwnerLine[], now: Date): OwnerLine[] {
  return ownerLines
    .filter((line) => line.text.trim().length > 0 && now.getTime() - line.at.getTime() <= OWNER_TERMS_MAX_AGE_MS)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
}

/**
 * The amount as a whole number in the text: 220 matches "220", "220₾", "220.00" and "220-ად", never
 * the 220 inside "2200", "1220" or "220.50", and never a number that is part of a phone number or is
 * followed by a unit that is not money ("128GB", "150°", "180 დღე").
 */
export function mentionsAmount(text: string, amount: number): boolean {
  if (!Number.isFinite(amount) || amount <= 0) return false;
  const whole = Math.trunc(amount);
  const cents = Math.round((amount - whole) * 100);
  const fraction = cents === 0 ? "(?:[.,]0{1,2})?" : `[.,]${String(cents).padStart(2, "0").replace(/0$/, "")}0?`;
  const money = withoutNonMoneyNumbers(text);
  return new RegExp(`(?<![\\d.,])${whole}${fraction}(?![\\d]|[.,]\\d)`).test(money);
}

const DELIVERY = "(?:მიწოდ|მიტან|მოტან|მოგიტან|მოვიტან|ჩამოგიტან|გამოგზავნ|გამოგიგზავნ|გადმოგიგზავნ|კურიერ|ტრანსპორტ|delivery|shipping|miwodeb|mitana)";
const FREE = "(?:უფასო|ufaso|free)";
// "მიწოდება უფასოა", "უფასო მიწოდება", "უფასოდ მოგიტანთ": free delivery is part of nearly every
// offer this shop makes, so those words must never read as "the product is free".
const FREE_DELIVERY = new RegExp(`${DELIVERY}[^\\n.!?;,]{0,30}?${FREE}[^\\s.!?;,]*|${FREE}[^\\s.!?;,]*\\s+[^\\n.!?;,]{0,12}?${DELIVERY}[^\\s.!?;,]*`, "giu");
// "უფასო კონსულტაცია", "მონტაჟი უფასოა", "უფასოდ დაგეხმარებით": a free SERVICE is not a free product either, and the
// owner offers help in many chats (OWNERPRICE-1). Tighter than the delivery rule on purpose: the service word and
// "free" must be within a dozen characters with no punctuation between, so "მონტაჟს გაგიკეთებთ და ბარათი უფასოდ
// მოგყვებათ" keeps its gift.
const SERVICE = "(?:კონსულტაც|მონტაჟ|დამონტაჟ|ინსტალაც|დაყენებ|დაგიყენ|დახმარებ|დაგეხმარ|consultation|installation|mounting|setup)";
const FREE_SERVICE = new RegExp(`${SERVICE}[^\\n.!?;,]{0,12}?${FREE}[^\\s.!?;,]*|${FREE}[^\\s.!?;,]*\\s+[^\\n.!?;,]{0,12}?${SERVICE}[^\\s.!?;,]*`, "giu");
const GIFT_WORD = /საჩუქ|გაჩუქ|ჩუქნ|უფასო|ufaso|sachuk|gift|(?<![a-z])free(?![a-z])/iu;

/** A gift or "free" word that is not about delivery or a free service. */
export function mentionsGift(text: string): boolean {
  return GIFT_WORD.test(text.replace(FREE_DELIVERY, " ").replace(FREE_SERVICE, " "));
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * The owner line the model's quoted words come from, or null. The model is asked to copy the
 * owner's words exactly and mostly does; it also trims, joins two lines or fixes a typo, so a line
 * also counts when it holds most of the quoted words.
 */
export function findQuotedLine(ownerTerms: string | null | undefined, ownerLines: readonly OwnerLine[]): OwnerLine | null {
  const quote = normalize(ownerTerms ?? "");
  if (quote.length < 2) return null;
  const words = [...new Set(quote.split(" ").filter((word) => word.length >= 2))];
  let best: { line: OwnerLine; score: number } | null = null;
  for (const line of ownerLines) {
    const text = normalize(line.text);
    if (!text) continue;
    let score = 0;
    if (text.includes(quote) || (text.length >= 4 && quote.includes(text))) {
      score = 1;
    } else if (words.length >= 2) {
      const lineWords = new Set(text.split(" "));
      const shared = words.filter((word) => lineWords.has(word)).length;
      if (shared >= 2 && shared / words.length >= 0.7) score = shared / words.length;
    }
    // ownerLines come newest first, so a tie keeps the later line: the later owner line wins.
    if (score > 0 && (!best || score > best.score)) best = { line, score };
  }
  return best?.line ?? null;
}

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > QUOTE_MAX_CHARS ? `${oneLine.slice(0, QUOTE_MAX_CHARS - 1)}…` : oneLine;
}

function refuse(item: OwnerTermsItem, requested: number, reason: string): OwnerPriceVerdict {
  return { sku: item.sku, status: "refused", requestedUnitPriceGel: requested, reason };
}

/** The most units of one product the order tool books (src/lib/sales/orders.ts refuses more as "looks wrong for a retail order"). */
const MAX_TOTAL_READING_UNITS = 100;

/**
 * Whether `line` holds the price the model asked for: per unit, or the line's total when several units are bought.
 *
 * The total reading is for a line like "2 cameras for 260" (130 each). It is refused when the total is a whole multiple
 * of the catalog price (one unit's worth, or j units'): such a total only restates the regular price, and any owner line
 * that quotes it ("1 camera costs 150") would then verify exactly half price for two units when a customer offers
 * "2 for 150" (75 each, R2-QTY-TOTAL-1). The cost, pinned in the tests: a real "three for the price of two" is no longer
 * bookable and falls to the unbookable-arrangement note, and another product's number between the catalog price and
 * quantity x catalog still verifies (the "another product's price" limit, now two units wide).
 */
function namesPrice(line: OwnerLine, item: OwnerTermsItem, requested: number): boolean {
  if (mentionsAmount(line.text, requested)) return true;
  // The total reading is for a handful of units. The quantity is the MODEL's number and this runs before recordOrder's own cap
  // (orders.ts refuses more than MAX_TOTAL_READING_UNITS of one product): a loop over it froze the single process that serves
  // the webhook, every turn and the dashboard for as long as the number was large (R3-QTY-LOOP-1), so nothing here may cost
  // more than a constant, and a quantity that is no whole number from 2 to the cap has no total reading at all.
  if (!Number.isInteger(item.quantity) || item.quantity < 2 || item.quantity > MAX_TOTAL_READING_UNITS) return false;
  const total = requested * item.quantity;
  const catalog = item.catalogPriceGel;
  if (catalog !== null && Number.isFinite(catalog) && catalog > 0) {
    // The total is a whole multiple of the catalog price when the nearest multiple is within a hair of it: the same test as
    // trying every j from 1 to the quantity, in one step.
    const units = Math.round(total / catalog);
    if (units >= 1 && units <= item.quantity && Math.abs(total - catalog * units) < 0.005) return false;
  }
  return mentionsAmount(line.text, total);
}


/**
 * Checks what the model passed to record_order against the owner's stored lines.
 *
 * Never throws and never lowers a price by itself: a line that fails is simply left out of
 * `prices`, so recordOrder books it at the catalog (or personal) price as it always has.
 *
 * The amount is looked for in every recent owner line, not only in the one the model quoted, and that
 * is deliberate: same-day owner lines reach the model as ONE block, ownerTerms is also where the model
 * puts a delivery day the owner arranged (a different line from the price), and a whole-block quote
 * resolves to a single line. Requiring "the quoted line holds the amount" refused the legitimate
 * 220 in all three. What is required instead is that the words, when given, are real (the customer's
 * "the owner said 220" copied into ownerTerms is not an owner line); the quoted line is the evidence
 * whenever it holds the price itself.
 */
export function checkOwnerTerms(input: {
  items: readonly OwnerTermsItem[];
  ownerTerms?: string | null;
  ownerLines: readonly OwnerLine[];
  now?: Date;
}): OwnerTermsVerdict {
  const now = input.now ?? new Date();
  const lines = recentLines(input.ownerLines, now);
  const quoted = findQuotedLine(input.ownerTerms, lines);
  // Words were passed (findQuotedLine ignores anything under two letters, so this does too) and no owner line holds them.
  const termsMissing = quoted === null && normalize(input.ownerTerms ?? "").length >= 2;
  const prices = new Map<string, number>();
  const verdicts: OwnerPriceVerdict[] = [];
  const evidence: OwnerLine[] = [];
  const lowered: LoweredLine[] = [];

  const asked = input.items.filter((item) => typeof item.unitPriceGel === "number");
  const paidUnits = (item: OwnerTermsItem) => (item.unitPriceGel === 0 ? 0 : Math.max(0, item.quantity));
  const unitsPaidFor = input.items.reduce((sum, item) => sum + paidUnits(item), 0);

  for (const item of asked) {
    const requested = item.unitPriceGel as number;
    const catalog = item.catalogPriceGel;
    if (!Number.isFinite(requested) || requested < 0) {
      verdicts.push(refuse(item, requested, "it is not a price"));
      continue;
    }
    if (catalog === null || !Number.isFinite(catalog)) {
      verdicts.push(refuse(item, requested, "this sku is not in the catalog"));
      continue;
    }
    if (requested === catalog) {
      verdicts.push({ sku: item.sku, status: "catalog" });
      continue;
    }
    if (requested > catalog) {
      verdicts.push(refuse(item, requested, `it is above the catalog price of ${catalog} GEL`));
      continue;
    }

    if (requested === 0) {
      const giftLine = quoted && mentionsGift(quoted.text) ? quoted : lines.find((line) => mentionsGift(line.text));
      if (catalog > FREE_LINE_MAX_CATALOG_GEL) {
        verdicts.push(refuse(item, requested, `only a product of ${FREE_LINE_MAX_CATALOG_GEL} GEL or less can be booked as a gift`));
      } else if (!giftLine) {
        verdicts.push(refuse(item, requested, "no owner message in this chat from the last 7 days promises a gift"));
      } else if (termsMissing) {
        verdicts.push(refuse(item, requested, TERMS_NOT_FOUND_REASON));
      } else if (unitsPaidFor < 1 || item.quantity > unitsPaidFor) {
        verdicts.push(refuse(item, requested, "a gift is booked only together with a paid item, at most one per paid unit"));
      } else {
        prices.set(item.sku.trim().toLowerCase(), 0);
        verdicts.push({ sku: item.sku, status: "applied", unitPriceGel: 0 });
        evidence.push(giftLine);
        lowered.push({ sku: item.sku, unitPriceGel: 0, catalogPriceGel: catalog });
      }
      continue;
    }

    if (requested < catalog * OWNER_PRICE_FLOOR_SHARE) {
      verdicts.push(refuse(item, requested, `it is below half of the catalog price of ${catalog} GEL`));
      continue;
    }
    const priceLine = quoted && namesPrice(quoted, item, requested) ? quoted : lines.find((line) => namesPrice(line, item, requested));
    if (!priceLine) {
      verdicts.push(refuse(item, requested, "no owner message in this chat from the last 7 days names that price"));
      continue;
    }
    if (termsMissing) {
      verdicts.push(refuse(item, requested, TERMS_NOT_FOUND_REASON));
      continue;
    }
    prices.set(item.sku.trim().toLowerCase(), requested);
    verdicts.push({ sku: item.sku, status: "applied", unitPriceGel: requested });
    evidence.push(priceLine);
    lowered.push({ sku: item.sku, unitPriceGel: requested, catalogPriceGel: catalog });
  }

  // The line the model pointed at first, then the lines the prices were found in, each once.
  const quoteLines = [...new Set([...(quoted ? [quoted] : []), ...evidence])];
  return {
    prices,
    lines: verdicts,
    quote: quoteLines.length > 0 ? clip(quoteLines.map((line) => line.text.trim()).join(" / ")) : null,
    quoteAt: quoteLines.length > 0 ? new Date(Math.min(...quoteLines.map((line) => line.at.getTime()))) : null,
    termsFound: quoted !== null,
    lowered,
  };
}

/** How the order's notes start the line that holds what the owner arranged. */
export const OWNER_ARRANGED_PREFIX = "Owner arranged";

const TBILISI_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tbilisi", year: "numeric", month: "2-digit", day: "2-digit" });

/** The shop's calendar day, as 2026-11-02: an owner line is binding for a week and says "today" on the day it was typed. */
function typedDay(at: Date): string {
  return TBILISI_DAY.format(at);
}

/**
 * The order-notes line for what the owner arranged. With `typedAt`, the day it was typed follows the
 * closing guillemet: a "only today" promise read days later says when "today" was. The undated form is
 * a prefix of the dated one, so a dedupe by includes() and the "^Owner arranged: «" test both keep working.
 */
export function ownerArrangedNote(quote: string, typedAt?: Date | null): string {
  const note = `${OWNER_ARRANGED_PREFIX}: «${quote}»`;
  return typedAt ? `${note} (typed ${typedDay(typedAt)})` : note;
}

const OWNER_ARRANGED_LINE = new RegExp(`^${OWNER_ARRANGED_PREFIX}: «`, "m");

/** The order carries what the owner arranged: its notes hold an "Owner arranged: «…»" line. */
export function orderHasOwnerArrangement(notes: string | null | undefined): boolean {
  return typeof notes === "string" && OWNER_ARRANGED_LINE.test(notes);
}

/**
 * The prices record_order hands to recordOrder: the ones verified in this call and, for an order that
 * already carries what the owner arranged, the price each of its lines stands at now.
 *
 * recordOrder puts an active special offer's price ahead of the price a line already has, so a
 * later call that only adds a detail (the address, a second phone) would replace a price the owner
 * arranged with the offer's. A price passed explicitly is the one thing that beats the offer, so the
 * stored price is passed. Lines at the catalog price are pinned too: restating a booked order must
 * not move it, and the dashboard's edit is how the owner reprices one.
 */
export function pricesToKeep(args: {
  requested: readonly { sku: string }[];
  /** Lowercase sku → the price checkOwnerTerms verified in this call. */
  verified: ReadonlyMap<string, number>;
  /** The open order's notes, and its lines as they are stored; empty when the chat has no open order. */
  openNotes: string | null | undefined;
  openLines: readonly { sku: string; unitPriceGel: number }[];
}): Map<string, number> {
  const prices = new Map(args.verified);
  if (!orderHasOwnerArrangement(args.openNotes)) return prices;
  const stored = new Map(args.openLines.map((line) => [line.sku.trim().toLowerCase(), line.unitPriceGel]));
  for (const item of args.requested) {
    const sku = item.sku.trim().toLowerCase();
    if (prices.has(sku)) continue;
    const price = stored.get(sku);
    if (price !== undefined && Number.isFinite(price) && price >= 0) prices.set(sku, price);
  }
  return prices;
}

/**
 * A free line that is already on an arranged order keeps its price when the basket is restated
 * (recordOrder carries a line's price forward and pricesToKeep passes it again), so the cap
 * checkOwnerTerms applies when a gift is created has to be applied again to what is inherited: a
 * stored free line may not grow, and the free units of the basket may not exceed its paid units. A
 * free line verified in THIS call was capped by checkOwnerTerms already and is not looked at.
 */
export type FreeLineProblem = {
  sku: string;
  requestedQuantity: number;
  storedQuantity: number;
  /** The most of it a restated basket may carry as a gift. */
  allowedQuantity: number;
  reason: "grew" | "no_paid_unit";
};

export function freeLineProblems(args: {
  requested: readonly { sku: string; quantity: number }[];
  /** Lowercase sku → the price checkOwnerTerms verified in this call. */
  verified: ReadonlyMap<string, number>;
  /** Lowercase sku → the price recordOrder will be handed (pricesToKeep). */
  prices: ReadonlyMap<string, number>;
  openNotes: string | null | undefined;
  openLines: readonly { sku: string; quantity: number; unitPriceGel: number }[];
}): FreeLineProblem[] {
  if (!orderHasOwnerArrangement(args.openNotes)) return [];
  const stored = new Map(args.openLines.map((line) => [line.sku.trim().toLowerCase(), line]));
  // The same measure checkOwnerTerms uses: the units of every line that is not free, and each free line is
  // held to it on its own (a sum would block every address-only restate of an order with a card and a mount).
  const paidUnits = args.requested.reduce((sum, item) => sum + (args.prices.get(item.sku.trim().toLowerCase()) === 0 ? 0 : Math.max(0, item.quantity)), 0);
  const problems: FreeLineProblem[] = [];
  for (const item of args.requested) {
    const sku = item.sku.trim().toLowerCase();
    if (args.prices.get(sku) !== 0 || args.verified.has(sku)) continue;
    const line = stored.get(sku);
    if (!line || line.unitPriceGel !== 0) continue;
    if (item.quantity > line.quantity) {
      problems.push({ sku: item.sku, requestedQuantity: item.quantity, storedQuantity: line.quantity, allowedQuantity: Math.min(line.quantity, paidUnits), reason: "grew" });
    } else if (paidUnits < 1 || item.quantity > paidUnits) {
      problems.push({ sku: item.sku, requestedQuantity: item.quantity, storedQuantity: line.quantity, allowedQuantity: Math.min(item.quantity, paidUnits), reason: "no_paid_unit" });
    }
  }
  return problems;
}

// --- notes a person reads before the parcel goes ---------------------------------------------------------

/** The note a booking carries when the owner talked about money in the chat and the booking did not follow it. */
export const CHECK_PRICE_NOTE = "CHECK PRICE: the owner mentioned an amount or a gift in this chat; booked at the catalog price";

/**
 * CHECK PRICE is true only of a booking that did not follow the owner. An order that carries a PRICE he arranged
 * (orderCarriesOwnerPrice) was booked at it (and a safety-net pass over it keeps that price: lib/sales/commitmentCheck.ts),
 * so the warning on it would be false and would teach the owner to ignore it. His words alone do not switch it off:
 * a stamp with no price on the order is the booking that did NOT follow him (R2-STAMP-FLAGS-1).
 */
export function checkPriceNoteFor(args: { ownerTalkedMoney: boolean; notes: string | null | undefined }): string | null {
  return args.ownerTalkedMoney && !orderCarriesOwnerPrice(args.notes) ? CHECK_PRICE_NOTE : null;
}

/**
 * The start of every note that asks a person to look at an order's price. Three shapes share it
 * (lowerPriceNote, unbookableArrangementNote, OWNER_PRICE_AFTER_BOOKING_NOTE); none starts with the
 * owner's stamp, which pricesToKeep reads.
 */
export const CHECK_OWNER_PRICE_PREFIX = "CHECK OWNER PRICE";

/**
 * A line booked below its catalog price (or free) on the owner's word. The check behind it is lexical and
 * cannot tell a promise from a refusal, an ended offer, another product's price or a deposit, so this line
 * is the part no wording can switch off: it says what was booked, on which words and from which day.
 */
export function lowerPriceNote(lowered: readonly LoweredLine[], quote: string | null, quoteAt?: Date | null): string {
  const what = lowered
    .map((line) =>
      line.unitPriceGel === 0
        ? `${line.sku} as a gift instead of ${line.catalogPriceGel} GEL`
        : `${line.sku} at ${line.unitPriceGel} GEL instead of ${line.catalogPriceGel} GEL`,
    )
    .join(", ");
  return (
    `${CHECK_OWNER_PRICE_PREFIX}: ${what}, booked on the owner's words${quote ? ` «${quote}»` : ""}` +
    `${quoteAt ? ` (typed ${typedDay(quoteAt)})` : ""} — confirm that is what the owner arranged before sending`
  );
}

/**
 * What lowerPriceNote writes for one line, as the part of the note a reader can recognise: "<sku> at 200 GEL instead of
 * 250 GEL" and "<sku> as a gift instead of 49 GEL". Keep in step with lowerPriceNote (a unit test builds both shapes
 * from it and reads them back here).
 */
const LOWERED_PRICE_LINE = new RegExp(`^${CHECK_OWNER_PRICE_PREFIX}: [^\\n]*?(?: at [\\d.,]+ GEL instead of | as a gift instead of )`, "m");

/**
 * The order carries a PRICE the owner arranged: his stamp AND a line that ownerNotes writes for every line booked below
 * the catalog price or free (lowerPriceNote). The stamp alone says only that his words are on the order: record_order
 * writes it for a delivery day or a transfer as well, with the price untouched, and an arrangement the booking could not
 * express is stamped too (unbookableArrangementNote). Every flag that asks "does this order follow the owner's price?"
 * reads this and not the stamp, so a stamp with no applied price cannot switch the price warnings off (R2-STAMP-FLAGS-1).
 * pricesToKeep and freeLineProblems read the stamp: they are about keeping what an arranged order holds.
 */
export function orderCarriesOwnerPrice(notes: string | null | undefined): boolean {
  return orderHasOwnerArrangement(notes) && typeof notes === "string" && LOWERED_PRICE_LINE.test(notes);
}

/** The owner arranged something with this customer that the booking cannot express (an amount off, a percentage, a surcharge). */
export function unbookableArrangementNote(quote: string): string {
  return (
    `${CHECK_OWNER_PRICE_PREFIX}: the owner arranged «${quote}» with this customer; it could not be booked ` +
    "automatically, so the order stands at the regular price — check it before sending"
  );
}

/** The owner typed a price or a gift after the order was booked, and the order was not repriced. */
export const OWNER_PRICE_AFTER_BOOKING_NOTE =
  `${CHECK_OWNER_PRICE_PREFIX}: the owner typed an amount or a gift in this chat after this order was booked; the order still carries the price it was booked at`;

/**
 * What record_order writes into the notes besides the customer's wish: the stamp for the owner's words,
 * then the check lines that go with it. Each is added once, by its own text: the owner's words may
 * already be in the notes inside "Owner answered in the chat: «…»" (the safety net wrote them when the
 * owner answered first), and a stamp skipped for that reason left an order pricesToKeep could not see.
 * Returns undefined when nothing is added and the call carried no delivery wish (`withWish`).
 */
export function ownerNotes(args: {
  /** The order's notes as they are, with this call's delivery wish already in them. */
  notesSoFar: string | null;
  /** What the wish alone produced: the notes with the wish, or undefined when the call carried none. */
  withWish: string | undefined;
  quote: string | null;
  quoteAt?: Date | null;
  lowered?: readonly LoweredLine[];
  /** The owner's words were saved but the price the model asked for was refused: nothing was booked as arranged. */
  unbookable?: boolean;
  /**
   * The owner named an amount or a gift in this chat. When the notes that result carry no price he arranged, the
   * order is marked CHECK PRICE, once: a live booking at the catalog price after an earlier owner price (the model
   * passed no price, or only his words) used to leave no flag anywhere (R2-STAMP-FLAGS-1).
   */
  checkPrice?: boolean;
}): string | undefined {
  const have = args.notesSoFar ?? "";
  const added: string[] = [];
  if (args.quote && !have.includes(ownerArrangedNote(args.quote))) added.push(ownerArrangedNote(args.quote, args.quoteAt));
  if (args.lowered && args.lowered.length > 0) {
    const note = lowerPriceNote(args.lowered, args.quote, args.quoteAt);
    if (!have.includes(note)) added.push(note);
  }
  if (args.unbookable && args.quote) {
    const note = unbookableArrangementNote(args.quote);
    if (!have.includes(note)) added.push(note);
  }
  if (args.checkPrice) {
    const after = [args.notesSoFar, ...added].filter(Boolean).join("\n");
    const note = checkPriceNoteFor({ ownerTalkedMoney: true, notes: after });
    if (note && !after.includes(note)) added.push(note);
  }
  return added.length === 0 ? args.withWish : [args.notesSoFar, ...added].filter(Boolean).join("\n");
}

const CHECK_PRICE_LINE = /^CHECK PRICE\b/;
const CHECK_OWNER_PRICE_LINE = new RegExp(`^${CHECK_OWNER_PRICE_PREFIX}\\b`);

function noteLines(notes: string | null | undefined): string[] {
  return typeof notes === "string" ? notes.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

/**
 * The order's price is in question: its notes carry CHECK PRICE or a CHECK OWNER PRICE line and not a price the
 * owner arranged (orderCarriesOwnerPrice). Only a line that STARTS with the flag counts, so a customer's wish that
 * happens to say it does not. The order page picks its headline on this (priceBanner): an arrangement the order
 * could not carry (an amount off, a stamp with no applied price) says the total may not be what the customer was
 * promised, and a price really booked below the catalog says it was.
 */
export function orderNeedsPriceCheck(notes: string | null | undefined): boolean {
  return noteLines(notes).some((line) => CHECK_PRICE_LINE.test(line) || CHECK_OWNER_PRICE_LINE.test(line)) && !orderCarriesOwnerPrice(notes);
}

/**
 * The note lines the order page prints in its price banner: every CHECK OWNER PRICE line (a price booked
 * below the catalog on the owner's word is written next to the stamp, and is exactly what a person must
 * look at), and CHECK PRICE unless the order carries the price it would contradict.
 */
export function priceCheckLines(notes: string | null | undefined): string[] {
  const priced = orderCarriesOwnerPrice(notes);
  return noteLines(notes).filter((line) => CHECK_OWNER_PRICE_LINE.test(line) || (!priced && CHECK_PRICE_LINE.test(line)));
}

/**
 * What the order page's price banner says, decided here so a test can pin it: null when nothing asks for a look,
 * otherwise the lines to print and which sentence heads them. `wrong_total`: "you named another amount or a gift in
 * this chat; this total may not be what the customer was promised" (an arrangement the order does not carry: the
 * booking could not express it, or only the words were saved). `below_catalog`: the order really carries a price
 * below the catalog on the owner's word, to be confirmed. Before this, an arrangement that could not be booked
 * read as "booked below the catalog price" above a line saying it stands at the regular one (R2-BANNER-HEADLINE-1).
 */
export type PriceBanner = { kind: "wrong_total" | "below_catalog"; lines: string[] };

export function priceBanner(notes: string | null | undefined): PriceBanner | null {
  const lines = priceCheckLines(notes);
  if (lines.length === 0) return null;
  return { kind: orderNeedsPriceCheck(notes) ? "wrong_total" : "below_catalog", lines };
}

/**
 * The owner typed a price below one of the order's lines (and at least half of it) or promised a gift
 * AFTER the order was booked, and the order carries no price he arranged: nothing repriced it. A price typed
 * before the booking is the tool path's and CHECK PRICE's; an order that already carries a price he arranged
 * is out of scope (a later change of mind is the owner's call). Advisory, like every note here: another
 * product's price in range is a tolerated false positive.
 */
export function ownerPriceAfterBooking(
  order: { createdAt: Date; notes: string | null | undefined; items: readonly { unitPriceGel: number }[] },
  ownerLines: readonly OwnerLine[],
): boolean {
  if (orderCarriesOwnerPrice(order.notes)) return false;
  return ownerLines
    // A whole-second stamp (a line read from Meta) counts as the end of its second: see afterBookingFloor.
    .filter((line) => pageStampMs({ createdTime: line.at }) > order.createdAt.getTime())
    .some(
      (line) =>
        mentionsGift(line.text) ||
        ownerQuotedPrices(line.text).some((amount) =>
          order.items.some((item) => amount < item.unitPriceGel && amount >= item.unitPriceGel * OWNER_PRICE_FLOOR_SHARE),
        ),
    );
}

/**
 * Where the search for an owner line typed AFTER a booking starts: the start of the booking's own second. A Page row read from
 * Meta (a thread read, the sync) is stamped to the whole second, and a line typed 200 ms after the booking in the same second is
 * stamped before it (booked 10:00:08.300, line 10:00:08.000): compared to the millisecond, between a sixth and a half of the lines
 * typed in the first seconds after a booking were never flagged, depending on how far into its second the booking was and how
 * soon the owner typed (T2-TURN1-REFRESH). ownerPriceAfterBooking reads such a stamp as the end of its second, as
 * classifyPageRows reads a Page row's.
 */
export function afterBookingFloor(createdAt: Date): Date {
  return new Date(Math.floor(createdAt.getTime() / 1_000) * 1_000);
}

/**
 * Did the owner name an amount in lari (digits beside the sign or a lari word, "220-ად") or promise
 * a gift in any of these lines? Free delivery does not count (mentionsGift). Lines are the ones the
 * owner typed, never a broadcast.
 */
export function ownerMentionedMoneyOrGift(lines: readonly { text: string }[]): boolean {
  return lines.some((line) => ownerQuotedPrices(line.text).length > 0 || mentionsGift(line.text));
}
