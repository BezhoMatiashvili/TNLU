import { createHash } from "node:crypto";
import { contentsForLines, expandToItems, isBundleKind, type BundleContents } from "@/lib/sales/bundles";
import { isMoneyInput, normalizeDecimalInput } from "@/lib/utils";
import type { CitySuggestion } from "@/lib/westore/core/cities";
import { markerFor } from "@/lib/westore/core/matching";
import { normalizeGeorgianMobile } from "@/lib/westore/core/phone";
import {
  SHIPPING_TYPE_LABELS,
  STANDARD_SHIPPING,
  WAREHOUSE_PICKUP,
  allowedShippingTypes,
  isShippingType,
  type ShippingType,
} from "@/lib/westore/core/shipping";

/**
 * What a TNLU order becomes in Westore's add-order form, and everything that must stop it first.
 * Pure: the caller loads the order, offer contents, product links and the cabinet page, and the
 * send step builds the plan again on fresh data right before it posts.
 *
 * Goods: an offer goes out as its contents (the line's own snapshot, else today's contents;
 * bundles.ts), and each item either ships as its linked Westore product or rides inside another
 * item's box (the 64 GB card travels in the camera box). Only real boxes become cart lines.
 *
 * Owner-facing messages are Georgian, like the rest of the Westore panel; codes stay English.
 * Server-only: confirmTokenFor uses node:crypto.
 */

export type ProductLink =
  | { mode: "product"; number: string; weightKg: number | null }
  | { mode: "inside"; hostProductId: string };

/** A stored link, read leniently: links saved before modes existed are `{ number, weightKg }`. */
export function readProductLink(raw: unknown): ProductLink | null {
  if (!raw || typeof raw !== "object") return null;
  const link = raw as Record<string, unknown>;
  if (link.mode === "inside") {
    return typeof link.hostProductId === "string" && link.hostProductId
      ? { mode: "inside", hostProductId: link.hostProductId }
      : null;
  }
  if ((link.mode === undefined || link.mode === "product") && typeof link.number === "string" && link.number.trim()) {
    return { mode: "product", number: link.number.trim(), weightKg: typeof link.weightKg === "number" ? link.weightKg : null };
  }
  return null;
}

export type SendForm = {
  cityId: string | null;
  shippingType: ShippingType;
  fullname: string;
  phone: string;
  /** Optional; "" when there is none. */
  phone2: string;
  address: string;
  /** As typed ("250", "250,50"); see codGel on the plan for the amount actually sent. */
  codGel: string;
  cashEnabled: boolean;
  /** The owner's own note; the marker and "ადგილი: …" are put in front of it. */
  comment: string;
  /** The real place behind a stand-in city, for "ადგილი: …"; defaults to the suggestion's guess, "" drops it. */
  locality?: string | null;
  rememberCityAlias?: boolean;
};

export type OrderForSend = {
  id: string;
  orderNumber: number;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  totalGel: number;
};
/** One order line; `bundleContents` is OrderItem.bundleContents (offer lines' snapshot). */
export type LineForSend = { productId: string; quantity: number; kind: string; bundleContents: unknown };
/** A product option on the cabinet's add-order page (cabinet/parse.ts's CabinetProduct). */
export type CabinetProductLike = { cabinetId: string; number: string; name: string; qty: number };

export type BlockerCode =
  | "not_pending"
  | "no_name"
  | "bad_phone"
  | "bad_phone2"
  | "no_address"
  | "no_city"
  | "shipping_not_allowed"
  | "unlinked_item"
  | "offer_contents_missing"
  | "inside_without_host"
  | "nothing_to_ship"
  | "westore_missing_product"
  | "westore_stock"
  | "cod_invalid"
  | "debt_blocked";
export type WarningCode = "cod_differs" | "city_approximate" | "name_from_messenger" | "westore_unchecked";
export type Issue<C extends string = string> = { code: C; message: string };

export type PlanItem = {
  productId: string;
  name: string;
  sku: string | null;
  qty: number;
  /** As its own Westore product, inside another item's box, or not linked yet. */
  mode: "product" | "inside" | "unlinked";
  number: string | null;
  hostProductId: string | null;
  /** The product's option value on the add-order page; null when the page wasn't read. */
  cabinetId: string | null;
  westoreName: string | null;
  /** Westore's shelf count (data-qty). */
  westoreQty: number | null;
};
/** One cart line: a Westore product and how many. */
export type SendUnit = { number: string; qty: number; cabinetId: string | null };

export type SendPlan = {
  /** The form as it will be sent: defaults filled in, phones normalized when valid. */
  form: SendForm;
  items: PlanItem[];
  units: SendUnit[];
  blockers: Issue<BlockerCode>[];
  warnings: Issue<WarningCode>[];
  /** The comment as sent: our marker first. */
  comment: string;
  /** What the courier collects: the amount with cash on, 0 with cash off, null when unreadable. */
  codGel: number | null;
};

export type SendPlanInput = {
  order: OrderForSend;
  lines: LineForSend[];
  /** Today's contents of the offers in the order (loadBundleContents); a line's snapshot wins. */
  bundleContents: BundleContents;
  /** Name and SKU of every product involved, offer contents included. */
  products: Record<string, { name: string; sku: string }>;
  /** productId -> link (catalog.ts); read leniently, see readProductLink. */
  links: Record<string, unknown>;
  /** The add-order page's product options; null when it wasn't read, and then nothing is checked against it. */
  cabinetProducts: CabinetProductLike[] | null;
  /** The cabinet's DEBT_BLOCKED flag; null when unknown. */
  debtBlocked: boolean | null;
  suggestion: CitySuggestion;
  /** Westore's city list, to refuse an id it doesn't have; leave out to skip that check. */
  cities?: { id: string; name: string }[] | null;
  /** What the owner changed in the panel. */
  form?: Partial<SendForm>;
  /** Conversation.participantName, the fallback when the order has no customer name. */
  participantName: string | null;
};

export const COMMENT_MAX_CHARS = 200;

const clean = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
const tetri = (gel: number) => Math.round(gel * 100);
const gel = (amount: number) => amount.toFixed(2).replace(/\.00$/, "");

/**
 * "TNLU #151 · ადგილი: ხულო · <owner's note>". The marker is first and never cut; any other TNLU
 * marker in the note is dropped, since a second one would make the order look like another sale's.
 */
export function composeComment(orderNumber: number, locality: string | null, note: string): string {
  const scrub = (text: string) => clean(text.replace(/TNLU\s*#\s*\d+/gi, " ")).replace(/^[\s·,;:-]+|[\s·,;:-]+$/g, "");
  const parts = [markerFor(orderNumber)];
  const place = scrub(locality ?? "");
  if (place) parts.push(`ადგილი: ${place}`);
  const text = scrub(note);
  if (text) parts.push(text);
  const chars = Array.from(parts.join(" · ")); // by code point, so an emoji is never cut in half
  return chars.slice(0, COMMENT_MAX_CHARS).join("").replace(/[\s·]+$/, "");
}

export function buildSendPlan(input: SendPlanInput): SendPlan {
  const { order, suggestion } = input;
  const given = input.form ?? {};
  const blockers: Issue<BlockerCode>[] = [];
  const warnings: Issue<WarningCode>[] = [];
  const block = (code: BlockerCode, message: string) => blockers.push({ code, message });
  const warn = (code: WarningCode, message: string) => warnings.push({ code, message });
  const nameOf = (productId: string) => input.products[productId]?.name ?? productId;

  if (order.status !== "pending") {
    block("not_pending", `შეკვეთა „${order.status}“ სტატუსშია; Westore-ში იგზავნება მხოლოდ მოლოდინში (pending) მყოფი შეკვეთა.`);
  }

  // Recipient
  const orderName = clean(order.customerName);
  const messengerName = clean(input.participantName);
  const fullname = given.fullname !== undefined ? clean(given.fullname) : orderName || messengerName;
  if (!fullname) block("no_name", "მიმღების სახელი არ არის მითითებული.");
  else if (!orderName && fullname === messengerName) {
    warn("name_from_messenger", "შეკვეთაში სახელი არ წერია — აღებულია Messenger-ის პროფილიდან. გადაამოწმეთ.");
  }

  const phoneText = clean(given.phone !== undefined ? given.phone : order.customerPhone);
  const phone = normalizeGeorgianMobile(phoneText);
  if (!phone) {
    block(
      "bad_phone",
      phoneText
        ? `ტელეფონი „${phoneText}“ არ არის ქართული მობილურის ნომერი (9 ციფრი, იწყება 5-ით).`
        : "მიმღების ტელეფონი არ არის მითითებული.",
    );
  }
  const phone2Text = clean(given.phone2);
  const phone2 = phone2Text ? normalizeGeorgianMobile(phone2Text) : "";
  if (phone2 === null) block("bad_phone2", `მეორე ტელეფონი „${phone2Text}“ არ არის ქართული მობილურის ნომერი.`);

  // Where
  const cityId = (given.cityId !== undefined ? given.cityId : suggestion.cityId) || null;
  const shippingType = given.shippingType ?? STANDARD_SHIPPING;
  if (!cityId) block("no_city", "აირჩიეთ Westore-ის ქალაქი.");
  else if (input.cities && !input.cities.some((c) => c.id === cityId)) {
    block("no_city", `Westore-ის ქალაქების სიაში ასეთი ქალაქი არ არის (${cityId}).`);
  }
  if (!isShippingType(shippingType)) block("shipping_not_allowed", "მიწოდების ასეთი ტიპი Westore-ს არ აქვს.");
  else if (cityId && !allowedShippingTypes(cityId).includes(shippingType)) {
    block("shipping_not_allowed", `„${SHIPPING_TYPE_LABELS[shippingType]}“ მიწოდება მხოლოდ თბილისშია; სხვა ქალაქში მხოლოდ სტანდარტულია.`);
  }
  const address = clean(given.address !== undefined ? given.address : order.deliveryAddress);
  if (!address && shippingType !== WAREHOUSE_PICKUP) block("no_address", "მიწოდების მისამართი არ არის მითითებული.");
  // Set only when the Westore city stands in for a place it doesn't list (cities.ts). The guess
  // can be wrong (a name typed first), so the owner may correct or drop it.
  const locality = cityId ? (given.locality !== undefined ? clean(given.locality) || null : suggestion.locality) : null;
  if (locality) {
    warn("city_approximate", `Westore-ის სიაში „${locality}“ არ არის; არჩეულია ახლომდებარე ქალაქი, კომენტარში ჩაიწერება „ადგილი: ${locality}“.`);
  }

  // Cash on delivery
  const cashEnabled = given.cashEnabled ?? true;
  const codText = given.codGel !== undefined ? given.codGel : order.totalGel.toFixed(2);
  const codInput = normalizeDecimalInput(codText);
  let codGel: number | null = null;
  if (!cashEnabled) codGel = 0;
  else if (!isMoneyInput(codInput)) block("cod_invalid", `ჩასაბარებელი თანხა „${codText}“ ვერ წავიკითხე; ჩაწერეთ, მაგალითად, 250 ან 250.50.`);
  else if (Number(codInput) <= 0) block("cod_invalid", "ნაღდი ანგარიშსწორებისას თანხა 0-ზე მეტი უნდა იყოს; თუ კურიერმა არაფერი უნდა აიღოს, გამორთეთ ნაღდი.");
  else codGel = Number(codInput);
  if (codGel !== null && tetri(codGel) !== tetri(order.totalGel)) {
    warn(
      "cod_differs",
      cashEnabled
        ? `კურიერი აიღებს ${gel(codGel)} ₾-ს, შეკვეთის ჯამი კი ${gel(order.totalGel)} ₾-ია.`
        : `ნაღდი ანგარიშსწორება გამორთულია: კურიერი თანხას არ აიღებს (შეკვეთის ჯამი ${gel(order.totalGel)} ₾).`,
    );
  }

  // Goods: offers become their contents, then each item ships as itself or inside its host.
  const lineQty = new Map<string, number>();
  const offers = new Set<string>();
  for (const line of input.lines) {
    if (!(line.quantity > 0)) continue;
    lineQty.set(line.productId, (lineQty.get(line.productId) ?? 0) + line.quantity);
    if (isBundleKind(line.kind)) offers.add(line.productId);
  }
  const contents = contentsForLines(input.bundleContents, input.lines);
  for (const offerId of offers) {
    // expandToItems would silently send nothing for it.
    if (!contents.get(offerId)?.length) {
      block("offer_contents_missing", `შეთავაზებას „${nameOf(offerId)}“ შემადგენლობა არ აქვს — უცნობია, რა უნდა გაიგზავნოს.`);
    }
  }
  const physical = expandToItems(lineQty, contents, (id) => offers.has(id));

  const cabinet = input.cabinetProducts ? new Map(input.cabinetProducts.map((p) => [p.number.trim(), p])) : null;
  const items: PlanItem[] = [];
  const unitQty = new Map<string, number>();
  for (const [productId, qty] of physical) {
    if (qty <= 0) continue;
    const base = { productId, name: nameOf(productId), sku: input.products[productId]?.sku ?? null, qty };
    const none = { number: null, hostProductId: null, cabinetId: null, westoreName: null, westoreQty: null };
    const link = readProductLink(input.links[productId]);
    if (!link) {
      block("unlinked_item", `„${base.name}“ არ არის მიბმული Westore-ის პროდუქტზე (პარამეტრები → Westore).`);
      items.push({ ...base, ...none, mode: "unlinked" });
      continue;
    }
    if (link.mode === "inside") {
      const hostQty = physical.get(link.hostProductId) ?? 0;
      const hostName = nameOf(link.hostProductId);
      if (hostQty < qty) {
        block("inside_without_host", `„${base.name}“ „${hostName}“-ის ყუთში იგზავნება: საჭიროა ${qty} ყუთი, შეკვეთაშია ${hostQty}.`);
      } else if (readProductLink(input.links[link.hostProductId])?.mode === "inside") {
        block("inside_without_host", `„${hostName}“ თავად სხვა ყუთში იგზავნება, ამიტომ „${base.name}“ მასში ვერ ჩაიდება.`);
      }
      items.push({ ...base, ...none, mode: "inside", hostProductId: link.hostProductId });
      continue;
    }
    unitQty.set(link.number, (unitQty.get(link.number) ?? 0) + qty);
    const option = cabinet?.get(link.number) ?? null;
    items.push({
      ...base,
      mode: "product",
      number: link.number,
      hostProductId: null,
      cabinetId: option?.cabinetId ?? null,
      westoreName: option?.name ?? null,
      westoreQty: option?.qty ?? null,
    });
  }

  const units: SendUnit[] = [...unitQty]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([number, qty]) => {
      const option = cabinet?.get(number) ?? null;
      if (cabinet && !option) block("westore_missing_product", `Westore-ის შეკვეთის ფორმაში პროდუქტი ${number} არ ჩანს.`);
      else if (option && option.qty < qty) block("westore_stock", `Westore-ის საწყობში „${option.name}“ ${option.qty} ცალია, საჭიროა ${qty}.`);
      return { number, qty, cabinetId: option?.cabinetId ?? null };
    });
  if (units.length === 0 && !items.some((i) => i.mode === "unlinked")) block("nothing_to_ship", "შეკვეთაში გასაგზავნი ყუთი არ არის.");
  if (!cabinet) warn("westore_unchecked", "Westore-ის მარაგი ახლა ვერ შემოწმდა; გაგზავნისას შემოწმდება.");
  if (input.debtBlocked) block("debt_blocked", "Westore ახალ შეკვეთებს არ იღებს გადაუხდელი დავალიანების გამო.");

  const modeOrder = { product: 0, inside: 1, unlinked: 2 };
  items.sort((a, b) => modeOrder[a.mode] - modeOrder[b.mode] || a.name.localeCompare(b.name));

  return {
    form: {
      cityId,
      shippingType,
      fullname,
      phone: phone ?? phoneText,
      phone2: phone2 ?? phone2Text,
      address,
      codGel: codText,
      cashEnabled,
      comment: given.comment ?? "",
      locality,
      rememberCityAlias: given.rememberCityAlias ?? false,
    },
    items,
    units,
    blockers,
    warnings,
    comment: composeComment(order.orderNumber, locality, given.comment ?? ""),
    codGel,
  };
}

/**
 * The preview's fingerprint: the send is refused (409 "changed") unless the order and everything
 * that would be posted are what the owner saw. Stock counts and warnings are left out on purpose,
 * or every stock movement between preview and tap would bounce the send.
 */
export function confirmTokenFor(orderId: string, orderUpdatedAtIso: string, plan: SendPlan): string {
  const { form } = plan;
  const material = JSON.stringify([
    orderId,
    orderUpdatedAtIso,
    form.cityId,
    form.shippingType,
    form.fullname,
    form.phone,
    form.phone2,
    form.address,
    form.cashEnabled,
    plan.codGel === null ? null : plan.codGel.toFixed(2),
    plan.comment,
    plan.units.map((u) => [u.number, u.qty]),
  ]);
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/**
 * submit_order's fields for a plan, as the cabinet form names them (2026-10-30). csrf and
 * idempotency_key are added by the cabinet client. With cash off the amount is 0.00, so the
 * courier can't be told to collect anything.
 */
export function submitFieldsFor(plan: SendPlan): Record<string, string> {
  if (plan.blockers.length > 0 || !plan.form.cityId || plan.codGel === null) {
    throw new Error("A plan with blockers is never submitted.");
  }
  return {
    pickup_partner: "",
    cash_enabled: plan.form.cashEnabled ? "1" : "0",
    amount: plan.codGel.toFixed(2),
    fullname: plan.form.fullname,
    pickup_order_number: "",
    city: plan.form.cityId,
    phone: plan.form.phone,
    address: plan.form.address,
    phone2: plan.form.phone2,
    shipping_type: plan.form.shippingType,
    comment: plan.comment,
  };
}

/**
 * Whether the cabinet cart holds exactly these lines: the same products in the same counts and
 * nothing else (a product split over two lines counts as its total). Used before submitting and to
 * tell whether Westore consumed the cart after a submit.
 */
export function sameCartLines(
  expected: readonly { cabinetId: string; qty: number }[],
  actual: readonly { cabinetId: string; qty: number }[],
): boolean {
  const totals = (lines: readonly { cabinetId: string; qty: number }[]) => {
    const map = new Map<string, number>();
    for (const line of lines) map.set(line.cabinetId, (map.get(line.cabinetId) ?? 0) + line.qty);
    return map;
  };
  const want = totals(expected);
  const have = totals(actual);
  return want.size === have.size && [...want].every(([id, qty]) => have.get(id) === qty);
}
