import { createHash } from "node:crypto";
import {
  addToCart,
  getCart,
  listOrders,
  loadAddOrderPage,
  removeFromCart,
  submitOrder,
  viewOrder,
  type CabinetClient,
  type SubmitOrderFields,
  type SubmitResult,
} from "@/lib/westore/cabinet/actions";
import { isCabinetError, sanitize } from "@/lib/westore/cabinet/http";
import type { AddOrderPage, AjaxReply, CartLine, Parsed, SubmitReply, WestoreOrderRow } from "@/lib/westore/cabinet/parse";
import { TBILISI_CITY_ID, suggestWestoreCity, type CityAliases, type CitySuggestion, type WestoreCityLike } from "@/lib/westore/core/cities";
import { IDEMPOTENCY_KEY_PATTERN } from "@/lib/westore/core/idempotency";
import { compareWestoreIds, markersIn, type DupCandidate } from "@/lib/westore/core/matching";
import { classifySendOutcome, type CartAfter, type Readback, type SendOutcome, type SubmitReplyLike } from "@/lib/westore/core/outcome";
import {
  buildSendPlan,
  confirmTokenFor,
  sameCartLines,
  submitFieldsFor,
  type Issue,
  type PlanItem,
  type SendForm,
  type SendPlan,
} from "@/lib/westore/core/payload";
import { normalizeGeorgianMobile, samePhone } from "@/lib/westore/core/phone";
import { SHIPPING_TYPE_LABELS, allowedShippingTypes, isShippingType, type ShippingType } from "@/lib/westore/core/shipping";
import { isCustomerRequest } from "@/lib/westore/core/statusMap";
import { clearInFlight, holderFor, markInFlight, newRequestId } from "@/lib/westore/boot";
import {
  PASSED_OVER_KEY,
  findDuplicates,
  passedOverIds,
  readBackByMarker,
  type FoundStatus,
  type ReadbackOps,
  type ReadbackResult,
} from "@/lib/westore/readback";
// Types only: the Prisma store is loaded lazily (productionDeps), so tests run without a database.
import type {
  CartRef,
  FinalizeInput,
  LinkResult,
  SendOrderData,
  ShipmentEventInput,
  ShipmentEventRecord,
  ShipmentRecord,
  ShipmentStore,
} from "@/lib/westore/shipments";

/**
 * Sending a TNLU order to Westore through the merchant cabinet (plan A3), plus the owner's link,
 * unlink, "allow sending again" and "resolved" on an attention flag. Westore's API order endpoint
 * answers HTTP 500, so the order goes through the cabinet's own form: cart, then submit_order
 * with an idempotency_key.
 *
 * The rules this file keeps:
 *  1. The order is recorded before anything is sent (shipments.ts claim), and every step after
 *     is a compare-and-set on the row this request holds; losing it before the POST posts nothing.
 *  2. Whether Westore created the order is decided only by reading it back by our marker
 *     ("TNLU #151" in the comment), never by the reply (core/outcome.ts). After the POST the only
 *     automatic outcomes are "created" and "unknown"; "unknown" is never failed automatically.
 *  3. The cart is the account's: it must be empty before we add, we only ever remove lines we
 *     added, and clear_cart/reset_all are never sent.
 *
 * A send is two halves. The request re-plans on fresh data (the cabinet's add-order page and the
 * duplicate search), compares the owner's confirm token, and claims; the cabinet work then runs
 * in the background (the route hands `continuation` to Next's after()) while clients poll GET.
 */

// ─── dependencies ───────────────────────────────────────────────────────────────────────────

/** The cabinet operations a send uses, bound to one session (cabinet/actions.ts). */
export type CabinetOps = ReadbackOps & {
  loadAddOrderPage(): Promise<AddOrderPage>;
  getCart(csrf: string): Promise<Parsed<CartLine>>;
  addToCart(csrf: string, cabinetId: string, qty: number): Promise<AjaxReply>;
  removeFromCart(csrf: string, cabinetId: string): Promise<AjaxReply>;
  submitOrder(fields: SubmitOrderFields): Promise<SubmitResult>;
};

export function bindCabinetOps(c: CabinetClient): CabinetOps {
  return {
    loadAddOrderPage: () => loadAddOrderPage(c),
    getCart: (csrf) => getCart(c, csrf),
    addToCart: (csrf, cabinetId, qty) => addToCart(c, csrf, cabinetId, qty),
    removeFromCart: (csrf, cabinetId) => removeFromCart(c, csrf, cabinetId),
    submitOrder: (fields) => submitOrder(c, fields),
    listOrders: (filter) => listOrders(c, filter),
    viewOrder: (westoreOrderId) => viewOrder(c, westoreOrderId),
  };
}

export type SendDeps = {
  store: ShipmentStore;
  /** The process's one cabinet session, one caller at a time (cabinet/session.ts withCabinet). */
  withCabinet<T>(fn: (ops: CabinetOps) => Promise<T>): Promise<T>;
  /** WESTORE_CABINET=1: this machine may talk to the cabinet. */
  cabinetEnabled(): boolean;
  /** The owner's Settings switch (toggles.ts westore_send_enabled). */
  sendEnabled(): Promise<boolean>;
  /** The connected Westore company id (account.ts); null when not connected. */
  westoreAccountId(): Promise<string | null>;
  readLinks(): Promise<Record<string, unknown>>;
  readAliases(): Promise<CityAliases>;
  saveAlias(place: string, cityId: string, validCityIds: string[]): Promise<void>;
  /** Westore's public city list, for previews when the cabinet page can't be read. */
  apiCities(): Promise<WestoreCityLike[]>;
  now(): Date;
  sleep(ms: number): Promise<void>;
  log(message: string): void;
};

const CITY_CACHE_MS = 24 * 3_600_000;
const g = globalThis as typeof globalThis & { __tnluWestoreApiCities?: { at: number; cities: WestoreCityLike[] } };

async function productionDeps(): Promise<SendDeps> {
  const [{ shipmentStore }, session, http, toggles, account, catalog, aliases, client] = await Promise.all([
    import("@/lib/westore/shipments"),
    import("@/lib/westore/cabinet/session"),
    import("@/lib/westore/cabinet/http"),
    import("@/lib/westore/toggles"),
    import("@/lib/westore/account"),
    import("@/lib/westore/catalog"),
    import("@/lib/westore/cityAliases"),
    import("@/lib/westore/client"),
  ]);
  return {
    store: shipmentStore,
    withCabinet: (fn) => session.withCabinet((c) => fn(bindCabinetOps(c))),
    cabinetEnabled: http.cabinetEnabled,
    sendEnabled: toggles.isWestoreSendEnabled,
    westoreAccountId: async () => (await account.readWestoreAccount())?.westoreId ?? null,
    readLinks: catalog.readProductLinks,
    readAliases: aliases.readCityAliases,
    saveAlias: async (place, cityId, validCityIds) => {
      await aliases.saveCityAlias(place, cityId, { approximate: true, validCityIds });
    },
    apiCities: async () => {
      const cached = g.__tnluWestoreApiCities;
      if (cached && Date.now() - cached.at < CITY_CACHE_MS) return cached.cities;
      try {
        const cities = await client.fetchCities();
        g.__tnluWestoreApiCities = { at: Date.now(), cities };
        return cities;
      } catch {
        return cached?.cities ?? [];
      }
    },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.error(message),
  };
}

// ─── requests ───────────────────────────────────────────────────────────────────────────────

/** A request the route should answer with 400: a malformed body, not a business refusal. */
export class WestoreRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WestoreRequestError";
  }
}

export type DuplicateDecision = { kind: "link"; westoreOrderId: string } | { kind: "send_anyway" };

function textField(f: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = f[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new WestoreRequestError(`form.${key} must be text.`);
  if (value.length > max) throw new WestoreRequestError(`form.${key} is at most ${max} characters.`);
  return value;
}

/**
 * The form a request may set. Over the internal token (MCP) only the city and the delivery type:
 * name, phone, address and cash on delivery always come from the order itself, so text a model
 * read in a customer chat can never redirect a parcel or switch its cash off.
 */
export function parseFormInput(raw: unknown, viaToken: boolean): Partial<SendForm> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new WestoreRequestError("form must be an object.");
  const f = raw as Record<string, unknown>;
  const form: Partial<SendForm> = {};
  if (f.cityId !== undefined && f.cityId !== null && f.cityId !== "") {
    if (typeof f.cityId !== "string" && typeof f.cityId !== "number") throw new WestoreRequestError("form.cityId is a Westore city id.");
    const cityId = String(f.cityId).trim();
    if (!/^\d{1,6}$/.test(cityId)) throw new WestoreRequestError("form.cityId is a Westore city id (digits).");
    form.cityId = cityId;
  }
  if (f.shippingType !== undefined && f.shippingType !== null && f.shippingType !== "") {
    const type = String(f.shippingType).trim();
    if (!isShippingType(type)) throw new WestoreRequestError("form.shippingType is 1, 2, 3 or 4.");
    form.shippingType = type;
  }
  if (viaToken) return form;

  const fullname = textField(f, "fullname", 120);
  if (fullname !== undefined) form.fullname = fullname;
  const phone = textField(f, "phone", 40);
  if (phone !== undefined) form.phone = phone;
  const phone2 = textField(f, "phone2", 40);
  if (phone2 !== undefined) form.phone2 = phone2;
  const address = textField(f, "address", 300);
  if (address !== undefined) form.address = address;
  const comment = textField(f, "comment", 500);
  if (comment !== undefined) form.comment = comment;
  if (f.codGel !== undefined && f.codGel !== null) {
    if (typeof f.codGel !== "string" && typeof f.codGel !== "number") throw new WestoreRequestError("form.codGel is an amount.");
    const cod = String(f.codGel);
    if (cod.length > 20) throw new WestoreRequestError("form.codGel is an amount.");
    form.codGel = cod;
  }
  if (f.cashEnabled !== undefined && f.cashEnabled !== null) {
    if (typeof f.cashEnabled !== "boolean") throw new WestoreRequestError("form.cashEnabled is true or false.");
    form.cashEnabled = f.cashEnabled;
  }
  if (f.locality !== undefined) {
    if (f.locality !== null && typeof f.locality !== "string") throw new WestoreRequestError("form.locality is text.");
    if (typeof f.locality === "string" && f.locality.length > 80) throw new WestoreRequestError("form.locality is at most 80 characters.");
    form.locality = f.locality;
  }
  if (f.rememberCityAlias !== undefined && f.rememberCityAlias !== null) {
    if (typeof f.rememberCityAlias !== "boolean") throw new WestoreRequestError("form.rememberCityAlias is true or false.");
    form.rememberCityAlias = f.rememberCityAlias;
  }
  return form;
}

/** "link:<westoreOrderId>" | "send_anyway", or the object forms of either. */
export function parseDuplicateDecision(raw: unknown): DuplicateDecision | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text === "send_anyway") return { kind: "send_anyway" };
    const link = /^link:\s*(\d{1,12})$/.exec(text);
    if (link) return { kind: "link", westoreOrderId: link[1] };
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    const d = raw as Record<string, unknown>;
    if (d.kind === "send_anyway") return { kind: "send_anyway" };
    if (d.kind === "link" && (typeof d.westoreOrderId === "string" || typeof d.westoreOrderId === "number")) {
      const id = String(d.westoreOrderId).trim();
      if (/^\d{1,12}$/.test(id)) return { kind: "link", westoreOrderId: id };
    }
  }
  throw new WestoreRequestError('duplicateDecision is "link:<westoreOrderId>" or "send_anyway".');
}

// ─── preview ────────────────────────────────────────────────────────────────────────────────

/** A Westore order that may already be this sale, as the owner judges it. */
export type DuplicateView = {
  westoreOrderId: string;
  /** marker: it carries this order's marker — it IS this order and is linked, not resent. */
  kind: "marker" | "candidate";
  createdAt: string;
  statusId: number | null;
  statusLabel: string;
  cityName: string;
  recipient: string;
  codGel: number;
  samePhone: boolean;
  sameCod: boolean;
  /** TNLU order numbers its comment names; null when its page couldn't be read. */
  markers: number[] | null;
  cabinetUrl: string;
};

export type WestorePreview = {
  status: "preview";
  orderId: string;
  orderNumber: number;
  orderUpdatedAt: string;
  /** Echo it back with confirm:true; anything that would change what is posted changes it. */
  confirmToken: string;
  /** The form as it would be sent (defaults filled in from the order). */
  form: SendForm;
  suggestion: CitySuggestion & { cityName: string | null };
  /** Westore's cities, Tbilisi first. */
  cities: { id: string; name: string }[];
  allowedShippingTypes: ShippingType[];
  shippingTypeLabels: Record<ShippingType, string>;
  items: PlanItem[];
  /** What the courier collects (0 with cash off); null when unreadable. */
  codGel: number | null;
  orderTotalGel: number;
  /** The comment as it will be posted, our marker first. */
  comment: string;
  blockers: Issue[];
  warnings: Issue[];
  duplicates: DuplicateView[];
  account: { debtBlocked: boolean | null };
  /** Whether Westore's page (stock, duplicates) was actually read for this preview. */
  westoreChecked: boolean;
  /** Whether a send would be accepted right now, and if not why. */
  sending: { enabled: boolean; reason: string | null };
};

type Built = {
  data: SendOrderData;
  plan: SendPlan;
  preview: WestorePreview;
  page: AddOrderPage | null;
  duplicates: DupCandidate<WestoreOrderRow>[];
  accountId: string | null;
};

const issue = (code: string, message: string): Issue => ({ code, message });
const cents = (gel: number) => Math.round(gel * 100);

/** The cabinet page's COMPANY_ID against the connected account's id; stored JSON may hold either type. */
function sameCompany(pageCompanyId: unknown, accountId: unknown): boolean {
  const page = String(pageCompanyId ?? "").trim();
  return page !== "" && page === String(accountId ?? "").trim();
}

/** The confirm token: core/payload's fingerprint of what would be posted, plus the duplicates shown. */
export function sendTokenFor(orderId: string, orderUpdatedAtIso: string, plan: SendPlan, duplicateIds: readonly string[]): string {
  const base = confirmTokenFor(orderId, orderUpdatedAtIso, plan);
  return createHash("sha256")
    .update(JSON.stringify([base, [...duplicateIds].sort(compareWestoreIds)]))
    .digest("hex")
    .slice(0, 32);
}

function liveBlocker(live: ShipmentRecord): Issue {
  if (live.state === "sending") return issue("already_sending", "შეკვეთა ახლა იგზავნება Westore-ში.");
  if (live.state === "unknown") {
    return issue("already_sent_unconfirmed", "შეკვეთა უკვე გაიგზავნა Westore-ში და შედეგი ჯერ არ დადასტურებულა — ნახეთ შეკვეთის გვერდი.");
  }
  return issue("already_with_westore", `შეკვეთა უკვე Westore-შია${live.westoreOrderId ? ` (#${live.westoreOrderId})` : ""}.`);
}

function describeError(err: unknown): string {
  // Cabinet errors are worded from fixed text plus sanitized Westore text; layout errors carry a fingerprint only.
  if (isCabinetError(err)) return err.message;
  if (err instanceof Error && err.name === "CabinetLayoutError") return err.message;
  return "მოულოდნელი შეცდომა (დეტალები სერვერის ჟურნალშია).";
}

function errorCode(err: unknown): string {
  if (err instanceof Error && err.name === "CabinetLayoutError") return "layout";
  if (isCabinetError(err)) return `cabinet_${err.kind}`;
  return "error";
}

function logUnexpected(d: SendDeps, where: string, err: unknown) {
  if (isCabinetError(err) || (err instanceof Error && err.name === "CabinetLayoutError")) return;
  d.log(`[westore] ${where}: ${err instanceof Error ? sanitize(`${err.name}: ${err.message}`) : "non-error thrown"}`);
}

function sortCities(cities: { id: string; name: string }[]) {
  return [...cities].sort((a, b) => Number(b.id === TBILISI_CITY_ID) - Number(a.id === TBILISI_CITY_ID) || a.name.localeCompare(b.name, "ka"));
}

function duplicateView(c: DupCandidate<WestoreOrderRow>): DuplicateView {
  const { row } = c;
  return {
    westoreOrderId: row.westoreOrderId,
    kind: c.kind,
    createdAt: row.createdAt.toISOString(),
    statusId: row.statusId,
    statusLabel: row.statusLabel,
    cityName: row.cityName,
    recipient: row.recipient,
    codGel: row.codGel,
    samePhone: c.samePhone,
    sameCod: c.sameCod,
    markers: c.markers,
    cabinetUrl: `https://westore.ge/platform/view-order.php?id=${row.westoreOrderId}`,
  };
}

/**
 * The plan on fresh data. For "send" the cabinet must have been read completely (its page and
 * the duplicate search); for "preview" a failed read is only a warning.
 */
async function buildPreview(
  orderId: string,
  form: Partial<SendForm>,
  viaToken: boolean,
  d: SendDeps,
  purpose: "preview" | "send",
): Promise<Built | null> {
  const data = await d.store.loadOrder(orderId);
  if (!data) return null;
  const { order } = data;
  const [live, latest, links, aliases, accountId, switchedOn] = await Promise.all([
    d.store.liveShipment(orderId),
    d.store.latestShipment(orderId),
    d.readLinks(),
    d.readAliases(),
    d.westoreAccountId(),
    d.sendEnabled(),
  ]);

  const blockers: Issue[] = [];
  const warnings: Issue[] = [];
  if (!accountId) blockers.push(issue("westore_not_connected", "Westore არ არის დაკავშირებული (პარამეტრები → Westore)."));
  if (live) blockers.push(liveBlocker(live));
  // The customer asked the bot to change or cancel this order while an earlier attempt was live;
  // sending starts that row afresh, so the request is said here, where the owner (or MCP) looks.
  if (!live && isCustomerRequest(latest?.attention)) {
    warnings.push(
      latest?.attention === "customer_cancel_request"
        ? issue("customer_cancel_request", "კლიენტმა ბოტს ამ შეკვეთის გაუქმება სთხოვა — გაგზავნამდე დაუკავშირდით მას.")
        : issue("customer_change_request", "კლიენტმა ბოტს ამ შეკვეთის შეცვლა სთხოვა — გაგზავნამდე შეამოწმეთ, რა სურს."),
    );
  }

  // The cabinet is read only when the order could actually be sent now.
  const phone = normalizeGeorgianMobile(form.phone !== undefined ? form.phone : order.customerPhone);
  let page: AddOrderPage | null = null;
  let search: Awaited<ReturnType<typeof findDuplicates>> | null = null;
  let cabinetProblem: string | null = null;
  if (d.cabinetEnabled() && accountId && order.status === "pending" && !live) {
    try {
      const claimed = await d.store.claimedWestoreIds(orderId);
      [page, search] = await d.withCabinet(async (ops) => {
        const p = await ops.loadAddOrderPage();
        return [p, await findDuplicates(ops, { orderNumber: order.orderNumber, phone, codGel: order.totalGel, createdAt: order.createdAt }, claimed)] as const;
      });
    } catch (err) {
      logUnexpected(d, `preview of order #${order.orderNumber}`, err);
      cabinetProblem = describeError(err);
    }
  } else if (!d.cabinetEnabled()) {
    cabinetProblem = "ეს სერვერი Westore-ის კაბინეტს არ უკავშირდება (WESTORE_CABINET).";
  }

  // Page cities whenever the page was read, so a preview and its confirm suggest the same city.
  const cities: WestoreCityLike[] = page
    ? page.cities.map((c) => ({ id: c.id, name: c.name, nameEn: null }))
    : await d.apiCities();
  const address = form.address !== undefined ? form.address : order.deliveryAddress;
  const suggestion = suggestWestoreCity(address, cities, aliases);
  const plan = buildSendPlan({
    order,
    lines: data.lines,
    bundleContents: data.bundleContents,
    products: data.products,
    links,
    cabinetProducts: page?.products ?? null,
    debtBlocked: page?.debtBlocked ?? null,
    suggestion,
    cities: cities.length > 0 ? cities.map(({ id, name }) => ({ id, name })) : null,
    form,
    participantName: data.participantName,
  });
  blockers.unshift(...plan.blockers);
  warnings.push(...plan.warnings);

  if (page && accountId && !sameCompany(page.companyId, accountId)) {
    blockers.push(issue("westore_wrong_account", `Westore-ის კაბინეტი სხვა კომპანიისაა (${page.companyId}), დაკავშირებული კი ${accountId}-ია; გადაამოწმეთ შესვლა პარამეტრებში.`));
  }
  const duplicates = search?.candidates ?? [];
  const searchedFully = page !== null && search !== null && search.checked;
  if (!searchedFully && order.status === "pending" && !live) {
    const why = cabinetProblem ?? (search && !search.checked ? `Westore-ის შეკვეთები ბოლომდე ვერ წავიკითხე (${search.reason}).` : null);
    const message = `Westore ახლა ვერ შემოწმდა — მარაგი და შესაძლო დუბლიკატები გადაუმოწმებელია${why ? `: ${why}` : "."}`;
    // A send must never go on without having looked: "no duplicate" is what lets a parcel out.
    if (purpose === "send") blockers.push(issue("westore_unchecked", message));
    else warnings.push(issue("duplicates_unchecked", message));
  }

  // Session overrides only (MCP can't set COD): the order total follows what the courier collects.
  if (!viaToken && plan.form.cashEnabled && plan.codGel !== null && cents(plan.codGel) !== cents(order.totalGel)) {
    if (plan.codGel > 5000 || (order.totalGel > 0 && plan.codGel > order.totalGel * 3)) {
      blockers.push(issue("cod_too_high", `ჩასაბარებელი თანხა ${plan.codGel} ₾ შეკვეთის ჯამთან (${order.totalGel} ₾) შედარებით ძალიან დიდია — შეამოწმეთ.`));
    } else {
      warnings.push(issue("order_total_updates", `გაგზავნისას შეკვეთის ჯამიც გახდება ${plan.codGel} ₾ (ახლა ${order.totalGel} ₾).`));
    }
  }

  const confirmToken = sendTokenFor(order.id, order.updatedAt.toISOString(), plan, duplicates.map((c) => c.row.westoreOrderId));
  const cityName = (id: string | null) => (id ? (cities.find((c) => c.id === id)?.name ?? null) : null);
  const sendingReason = !d.cabinetEnabled()
    ? "ეს სერვერი Westore-ში ვერ აგზავნის (WESTORE_CABINET)."
    : !switchedOn
      ? "Westore-ში გაგზავნა გამორთულია პარამეტრებში."
      : null;

  const preview: WestorePreview = {
    status: "preview",
    orderId: order.id,
    orderNumber: order.orderNumber,
    orderUpdatedAt: order.updatedAt.toISOString(),
    confirmToken,
    form: plan.form,
    suggestion: { ...suggestion, cityName: cityName(suggestion.cityId) },
    cities: sortCities(cities.map(({ id, name }) => ({ id, name }))),
    allowedShippingTypes: allowedShippingTypes(plan.form.cityId),
    shippingTypeLabels: SHIPPING_TYPE_LABELS,
    items: plan.items,
    codGel: plan.codGel,
    orderTotalGel: order.totalGel,
    comment: plan.comment,
    blockers,
    warnings,
    duplicates: duplicates.map(duplicateView),
    account: { debtBlocked: page?.debtBlocked ?? null },
    westoreChecked: searchedFully,
    sending: { enabled: sendingReason === null, reason: sendingReason },
  };
  return { data, plan, preview, page, duplicates, accountId };
}

/** The send form as it would go out, without sending anything. Null when the order doesn't exist. */
export async function previewWestoreSend(
  orderId: string,
  options: { form?: unknown; viaToken: boolean },
  deps?: SendDeps,
): Promise<WestorePreview | null> {
  const d = deps ?? (await productionDeps());
  const form = parseFormInput(options.form, options.viaToken);
  await d.store.reapDeadBoots({ orderId });
  return (await buildPreview(orderId, form, options.viaToken, d, "preview"))?.preview ?? null;
}

// ─── send ───────────────────────────────────────────────────────────────────────────────────

export type SendRequest = {
  form?: unknown;
  confirmToken: string;
  duplicateDecision?: unknown;
  /** The internal token (MCP): only city and delivery type are taken from `form`. */
  viaToken: boolean;
};

export type SendResult =
  | {
      status: "accepted";
      shipmentId: string;
      /** The cabinet half, already running; the route passes it to after(). Never rejects. */
      continuation: Promise<void> | null;
    }
  | {
      status: "blocked" | "changed" | "busy" | "duplicate_decision_needed" | "disabled";
      error: string;
      preview?: WestorePreview;
    };

const NOTHING_SENT = "Westore-ში არაფერი გაგზავნილა.";
const MAYBE_SENT = "Westore-ში შეკვეთა შეიძლება შეიქმნა — ავტომატურად ვამოწმებთ. ხელახლა ნუ გააგზავნით.";
const SEND_BUDGET_MS = 60_000;
const READBACK_WAITS_MS = [2_000, 4_000, 6_000];

/**
 * The request half of a send: gates, a fresh plan, the owner's confirm token, the duplicate
 * decision and the claim. Returns at once; the cabinet half runs as `continuation`. Null when the
 * order doesn't exist.
 */
export async function sendOrderToWestore(orderId: string, req: SendRequest, actor: string, deps?: SendDeps): Promise<SendResult | null> {
  const d = deps ?? (await productionDeps());
  const form = parseFormInput(req.form, req.viaToken);
  const decision = parseDuplicateDecision(req.duplicateDecision);

  if (!d.cabinetEnabled()) {
    return { status: "disabled", error: "ეს სერვერი Westore-ში ვერ აგზავნის (WESTORE_CABINET არ არის ჩართული). არაფერი გაგზავნილა." };
  }
  if (!(await d.sendEnabled())) {
    return { status: "disabled", error: "Westore-ში გაგზავნა გამორთულია პარამეტრებში. არაფერი გაგზავნილა." };
  }

  // Every order, not just this one: a send that died mid-cart left lines that make every other
  // send fail "cart not empty", and reaping it is what points the owner at the cause.
  await d.store.reapDeadBoots();
  // A database check first: a double tap must not queue behind the first send's cabinet work.
  const live = await d.store.liveShipment(orderId);
  if (live?.state === "sending") return { status: "busy", error: "შეკვეთა ახლა იგზავნება Westore-ში; დაელოდეთ შედეგს." };

  const built = await buildPreview(orderId, form, req.viaToken, d, "send");
  if (!built) return null;
  const { preview, plan, data, page, duplicates, accountId } = built;
  if (preview.blockers.length > 0) {
    return { status: "blocked", error: preview.blockers.map((b) => b.message).join(" "), preview };
  }
  if (req.confirmToken !== preview.confirmToken) {
    return {
      status: "changed",
      error: "წინასწარი ნახვის შემდეგ რაღაც შეიცვალა (შეკვეთა, ფორმა ან Westore-ის შეკვეთები). გადახედეთ განახლებულ ფორმას და დაადასტურეთ ხელახლა.",
      preview,
    };
  }

  // Duplicates. A marker match IS this order: link it, send nothing. Other candidates need the
  // owner's word, and "send anyway" covers exactly the ones the token was computed over.
  const markers = duplicates.filter((c) => c.kind === "marker");
  const candidates = duplicates.filter((c) => c.kind === "candidate");
  let linkTo: { row: WestoreOrderRow; source: string } | null = null;
  let passedOver: string[] = [];
  if (decision?.kind === "link") {
    const chosen = duplicates.find((c) => c.row.westoreOrderId === decision.westoreOrderId);
    if (!chosen) {
      return {
        status: "duplicate_decision_needed",
        error: `Westore-ის შეკვეთა #${decision.westoreOrderId} ნაჩვენებ შესაძლო დუბლიკატებს შორის არ არის.`,
        preview,
      };
    }
    linkTo = { row: chosen.row, source: chosen.kind === "marker" ? "pre-send-link" : "manual-link" };
  } else if (markers.length === 1) {
    linkTo = { row: markers[0].row, source: "pre-send-link" };
  } else if (markers.length > 1) {
    return {
      status: "duplicate_decision_needed",
      error: `Westore-ში რამდენიმე შეკვეთას აწერია TNLU #${data.order.orderNumber}. აირჩიეთ, რომელი მივაბათ (link:<ნომერი>).`,
      preview,
    };
  } else if (candidates.length > 0) {
    if (decision?.kind !== "send_anyway") {
      return {
        status: "duplicate_decision_needed",
        error:
          "Westore-ში უკვე არის ამ მომხმარებლის შეკვეთა. თუ ეს იგივე შეკვეთაა — მიაბით (link:<ნომერი>); თუ ახალია — „მაინც გაგზავნა“ (send_anyway).",
        preview,
      };
    }
    passedOver = candidates.map((c) => c.row.westoreOrderId);
  }

  const cityId = plan.form.cityId!;
  const cityName = page?.cities.find((c) => c.id === cityId)?.name ?? null;
  const holder = holderFor(newRequestId());
  // In flight from BEFORE the claim: a reap between its commit and this mark would kill it.
  markInFlight(holder);
  let claim: Awaited<ReturnType<ShipmentStore["claim"]>>;
  try {
    claim = await d.store.claim({
      orderId,
      expectedUpdatedAt: data.order.updatedAt,
      holder,
      actor,
      source: linkTo ? linkTo.source : "cabinet",
      phone: plan.form.phone,
      // A link sends nothing: the row records what Westore will collect for its existing order.
      codGel: linkTo ? linkTo.row.codGel : (plan.codGel ?? 0),
      cashEnabled: linkTo ? linkTo.row.codGel > 0 : plan.form.cashEnabled,
      cityId,
      cityName: linkTo ? linkTo.row.cityName : cityName,
      shippingType: plan.form.shippingType,
      payload: {
        form: {
          cityId,
          shippingType: plan.form.shippingType,
          fullname: plan.form.fullname,
          phone: plan.form.phone,
          phone2: plan.form.phone2,
          address: plan.form.address,
          cashEnabled: plan.form.cashEnabled,
          locality: plan.form.locality ?? null,
        },
        comment: plan.comment,
        codGel: plan.codGel,
        units: plan.units.map(({ number, qty }) => ({ number, qty })),
        items: plan.items.map(({ productId, sku, qty, mode, number, hostProductId }) => ({ productId, sku, qty, mode, number, hostProductId })),
        [PASSED_OVER_KEY]: passedOver,
        orderTotalGel: data.order.totalGel,
        requestedVia: req.viaToken ? "mcp" : "order-page",
      },
      setOrderTotalGel: !linkTo && !req.viaToken && plan.form.cashEnabled ? plan.codGel : null,
    });
  } catch (err) {
    clearInFlight(holder);
    throw err;
  }
  if (claim.kind !== "claimed") {
    clearInFlight(holder);
    return { status: claim.kind, error: claim.message, ...(claim.kind === "busy" ? {} : { preview }) };
  }
  const shipment = claim.shipment;

  if (linkTo) {
    // Nothing goes to Westore: the order is already there.
    try {
      await finishLink(d, shipment, holder, actor, linkTo);
    } catch (err) {
      // The row stays "sending" without a holder in flight, so the next read reaps it as failed.
      logUnexpected(d, `link of order #${shipment.orderNumber}`, err);
    } finally {
      clearInFlight(holder);
    }
    return { status: "accepted", shipmentId: shipment.id, continuation: null };
  }

  const continuation = runSend(
    { shipment, holder, actor, plan, westoreId: accountId ?? "", previousCartAdded: claim.previousCartAdded, passedOver },
    d,
  );
  // Only after the continuation is running: nothing between the claim and it may throw.
  if (!req.viaToken && plan.form.rememberCityAlias && plan.form.locality && plan.form.cityId) {
    const validCityIds = page?.cities.map((c) => c.id) ?? [];
    d.saveAlias(plan.form.locality, plan.form.cityId, validCityIds).catch((err) => logUnexpected(d, "saving a city alias", err));
  }
  return { status: "accepted", shipmentId: shipment.id, continuation };
}

async function finishLink(d: SendDeps, shipment: ShipmentRecord, holder: string, actor: string, linkTo: { row: WestoreOrderRow; source: string }) {
  const { row } = linkTo;
  const result = await d.store.finalize(shipment.id, holder, {
    state: "sent",
    westoreOrderId: row.westoreOrderId,
    source: linkTo.source,
    westoreStatusId: row.statusId,
    westoreStatus: row.statusLabel,
    outcomeMessage: `მიბმულია Westore-ში უკვე არსებულ შეკვეთაზე #${row.westoreOrderId}; ახალი არაფერი გაგზავნილა.`,
    actor,
    detail: { via: linkTo.source, codGel: row.codGel },
  });
  if (result.kind === "westore_id_taken") {
    await d.store.finalize(shipment.id, holder, {
      state: "failed",
      failReason: "westore_id_taken",
      outcomeMessage: `Westore-ის შეკვეთა #${row.westoreOrderId} უკვე სხვა შეკვეთაზეა მიბმული. ${NOTHING_SENT}`,
      actor,
    });
  }
}

// ─── the cabinet half ───────────────────────────────────────────────────────────────────────

type RunContext = {
  shipment: ShipmentRecord;
  holder: string;
  actor: string;
  plan: SendPlan;
  westoreId: string;
  previousCartAdded: CartRef[] | null;
  passedOver: string[];
};

type AttemptState = {
  /** Set once submit_order may have reached Westore: from then on nothing is "failed" by itself. */
  posted: boolean;
  /** Our lines believed to be in Westore's cart right now. */
  cartAdded: CartRef[] | null;
  attention: string | null;
  events: Omit<ShipmentEventInput, "actor">[];
};

type AttemptResult = {
  outcome: SendOutcome;
  /** The row stopped being ours before the POST (compare-and-set lost): nothing posted, nothing to write. */
  lost?: { phase: string };
  found?: FoundStatus;
  detail?: Record<string, unknown>;
};

const failedSafe = (reason: string, message: string): AttemptResult => ({
  outcome: { kind: "failed_safe", reason, message: `${message} ${NOTHING_SENT}` },
});

const lostAt = (phase: string): AttemptResult => ({
  outcome: { kind: "failed_safe", reason: "claim_lost", message: NOTHING_SENT },
  lost: { phase },
});

/** The order's goods as cart lines, against the page just loaded (fresh product ids and stock). */
function cartLinesFor(plan: SendPlan, page: AddOrderPage): { lines: CartRef[] } | { reason: string; message: string } {
  const byNumber = new Map(page.products.map((p) => [p.number.trim(), p]));
  const lines: CartRef[] = [];
  for (const unit of plan.units) {
    const product = byNumber.get(unit.number);
    if (!product) return { reason: "westore_missing_product", message: `Westore-ის შეკვეთის ფორმაში პროდუქტი ${unit.number} აღარ ჩანს.` };
    if (product.qty < unit.qty) {
      return { reason: "westore_stock", message: `Westore-ის საწყობში „${product.name}“ ${product.qty} ცალია, საჭიროა ${unit.qty}.` };
    }
    lines.push({ cabinetId: product.cabinetId, qty: unit.qty });
  }
  if (lines.length === 0) return { reason: "nothing_to_ship", message: "გასაგზავნი ყუთი არ არის." };
  return { lines };
}

/** Whether a cart line is in stock as far as Westore's reply says (null = not said). */
function lineAvailable(line: CartLine): boolean {
  if (line.available === false) return false;
  return typeof line.available !== "number" || line.available >= line.qty;
}

/**
 * Takes exactly these lines back out of the cart. A lost session voids the csrf, so then one fresh
 * page and only the lines the cart still shows; lines that are gone are not "left".
 */
async function removeLines(ops: CabinetOps, page: AddOrderPage, lines: CartRef[]): Promise<{ left: CartRef[]; page: AddOrderPage }> {
  const left: CartRef[] = [];
  const pending = [...lines];
  let current = page;
  try {
    while (pending.length > 0) {
      const reply = await ops.removeFromCart(current.csrf, pending[0].cabinetId);
      if (!reply.ok) left.push(pending[0]);
      pending.shift();
    }
  } catch {
    try {
      current = await ops.loadAddOrderPage();
      const cart = await ops.getCart(current.csrf);
      const present = new Set(cart.kind === "rows" ? cart.rows.map((r) => r.cabinetId) : []);
      for (const line of pending) {
        if (!present.has(line.cabinetId)) continue;
        const reply = await ops.removeFromCart(current.csrf, line.cabinetId);
        if (!reply.ok) left.push(line);
      }
    } catch {
      left.push(...pending);
    }
  }
  return { left, page: current };
}

function replyLike(reply: SubmitReply | null): SubmitReplyLike | null {
  if (!reply) return null;
  const message = reply.kind === "form_error" ? reply.message : reply.kind === "json" ? reply.message : null;
  // Westore's own words, cut of anything token-shaped before they are stored or shown.
  return { kind: reply.kind, message: message ? sanitize(message) : null };
}

function idHintOf(reply: SubmitReply | null): string | null {
  return reply && (reply.kind === "redirect" || reply.kind === "json") ? reply.idHint : null;
}

async function attempt(ops: CabinetOps, ctx: RunContext, st: AttemptState, d: SendDeps): Promise<AttemptResult> {
  const { shipment, holder, plan } = ctx;
  const startedAt = d.now().getTime();
  const overBudget = () => d.now().getTime() - startedAt > SEND_BUDGET_MS;

  /** Before the POST every stop takes our lines back out first. */
  const compensated = async (page: AddOrderPage, added: CartRef[], result: AttemptResult): Promise<AttemptResult> => {
    if (added.length === 0) return result;
    const removal = await removeLines(ops, page, added);
    st.cartAdded = removal.left.length > 0 ? removal.left : null;
    if (removal.left.length > 0) st.attention = "cart_leftovers";
    return result;
  };

  // a. The add-order page: whose account this is, its csrf, Westore's products and stock.
  if (!(await d.store.setPhase(shipment.id, holder, "precheck"))) return lostAt("precheck");
  // Checked before anything goes in the cart: submit_order refuses a missing key only at the end.
  if (!shipment.idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(shipment.idempotencyKey)) {
    return failedSafe("no_idempotency_key", "ამ ჩანაწერს დუბლიკატისგან დამცავი გასაღები არ აქვს.");
  }
  let page = await ops.loadAddOrderPage();
  if (!sameCompany(page.companyId, ctx.westoreId)) {
    return failedSafe("westore_wrong_account", `Westore-ის კაბინეტი სხვა კომპანიისაა (${page.companyId}).`);
  }
  if (page.debtBlocked) return failedSafe("debt_blocked", "Westore ახალ შეკვეთებს არ იღებს გადაუხდელი დავალიანების გამო.");
  const mapped = cartLinesFor(plan, page);
  if ("reason" in mapped) return failedSafe(mapped.reason, mapped.message);
  const lines = mapped.lines;

  // b. The cart is the account's: someone may be building an order in it by hand.
  let cart = await ops.getCart(page.csrf);
  if (cart.kind === "rows") {
    const leftovers = ctx.previousCartAdded;
    if (!leftovers || !sameCartLines(leftovers, cart.rows)) {
      if (leftovers) st.attention = "cart_leftovers";
      return failedSafe(
        "cart_not_empty",
        `Westore-ის კალათაში უკვე ${cart.rows.length} პროდუქტია — ალბათ ვინმე კაბინეტში შეკვეთას აფორმებს. დაასრულეთ ან გაასუფთავეთ კალათა იქ და სცადეთ ხელახლა.`,
      );
    }
    // Exactly the lines an interrupted attempt of this shipment recorded: take those out.
    const removal = await removeLines(ops, page, leftovers);
    page = removal.page;
    st.cartAdded = removal.left.length > 0 ? removal.left : null;
    st.events.push({ kind: "note", detail: { why: "cart_leftovers_removed", lines: leftovers.length - removal.left.length } });
    if (removal.left.length > 0) {
      st.attention = "cart_leftovers";
      return failedSafe("cart_leftovers", "წინა მცდელობის პროდუქტები Westore-ის კალათიდან ვერ ამოვიღე; ამოიღეთ კაბინეტში და სცადეთ ხელახლა.");
    }
    cart = await ops.getCart(page.csrf);
    if (cart.kind === "rows") return failedSafe("cart_not_empty", `Westore-ის კალათაში ${cart.rows.length} პროდუქტია; გაასუფთავეთ და სცადეთ ხელახლა.`);
  }
  // An empty cart: whatever an earlier attempt recorded is gone.
  st.cartAdded = null;
  if (overBudget()) return failedSafe("timeout_before_submit", "Westore ძალიან ნელა პასუხობდა.");

  // c. Fill it. What is about to go in is recorded first, so an interruption leaves an exact record.
  if (!(await d.store.setPhase(shipment.id, holder, "cart", { cartAdded: lines }))) return lostAt("cart");
  st.cartAdded = lines;
  const added: CartRef[] = [];
  try {
    for (const line of lines) {
      let reply: AjaxReply;
      try {
        reply = await ops.addToCart(page.csrf, line.cabinetId, line.qty);
      } catch (err) {
        // It may have gone through before the error: taken back out like the rest. Never re-added.
        added.push(line);
        return await compensated(page, added, failedSafe(`cart_${errorCode(err)}`, describeError(err)));
      }
      if (!reply.ok) {
        const said = reply.message ? `: ${sanitize(reply.message)}` : ".";
        return await compensated(page, added, failedSafe("refused_by_westore", `Westore-მა პროდუქტი კალათაში არ ჩადო${said}`));
      }
      added.push(line);
    }
    const filled = await ops.getCart(page.csrf);
    if (filled.kind !== "rows" || !sameCartLines(lines, filled.rows) || !filled.rows.every(lineAvailable)) {
      return await compensated(page, added, failedSafe("cart_mismatch", "Westore-ის კალათა მოსალოდნელს არ დაემთხვა (შესაძლოა, ვინმე პარალელურად ამატებდა)."));
    }
  } catch (err) {
    return await compensated(page, added, failedSafe(`cart_${errorCode(err)}`, describeError(err)));
  }

  // d. Submit, once. "submitting" is written first: from here an interruption reads as "maybe sent".
  if (overBudget()) return compensated(page, added, failedSafe("timeout_before_submit", "Westore ძალიან ნელა პასუხობდა."));
  if (!(await d.store.setPhase(shipment.id, holder, "submitting"))) return compensated(page, added, lostAt("submitting"));
  let sub: SubmitResult;
  try {
    sub = await ops.submitOrder({ ...submitFieldsFor(plan), csrf: page.csrf, idempotency_key: shipment.idempotencyKey ?? "" } as SubmitOrderFields);
  } catch (err) {
    // submitOrder throws only before anything is posted.
    return compensated(page, added, failedSafe(`submit_${errorCode(err)}`, describeError(err)));
  }
  st.posted = true;
  st.events.push({
    kind: "submit",
    detail: { reply: sub.reply?.kind ?? null, httpStatus: sub.status, idHint: idHintOf(sub.reply), noReply: sub.error ? sub.error.kind : null },
  });

  // e. Read it back by our marker; the reply never decides.
  await d.store.setPhase(shipment.id, holder, "readback"); // a lost row is handled when finalizing
  const claimed = new Set([...(await d.store.claimedWestoreIds(shipment.orderId, shipment.id)), ...ctx.passedOver]);
  const target = { orderNumber: shipment.orderNumber, phone: shipment.phone, since: shipment.sendStartedAt ?? d.now(), codGel: plan.codGel };
  let readback: ReadbackResult | null = null;
  for (const wait of READBACK_WAITS_MS) {
    await d.sleep(wait);
    readback = await readBackByMarker(ops, target, claimed);
    if (readback.kind === "found") break;
  }

  // f. Did Westore take the cart? Our exact lines still there means it didn't.
  let cartAfter: CartAfter = null;
  try {
    page = await ops.loadAddOrderPage(); // the submit may have rotated the csrf
    const now = await ops.getCart(page.csrf);
    cartAfter = now.kind === "empty" ? "empty" : sameCartLines(lines, now.rows) ? "ours" : "other";
  } catch {
    cartAfter = null;
  }
  const outcome = classifySendOutcome({ reachedSubmit: true, reply: replyLike(sub.reply), readback: readback as Readback | null, cartAfter });
  if (cartAfter === "empty") st.cartAdded = null;
  if (cartAfter === "ours") {
    // Westore didn't consume these lines, so nothing needs them, whatever the outcome.
    const removal = await removeLines(ops, page, lines);
    st.cartAdded = removal.left.length > 0 ? removal.left : null;
  }
  const found = outcome.kind === "created" ? readback?.status[outcome.westoreOrderId] : undefined;
  return {
    outcome,
    found,
    detail: {
      readback: readback?.kind ?? null,
      ...(readback?.kind === "failed" ? { readbackReason: readback.reason } : {}),
      cartAfter,
    },
  };
}

function toFinalize(result: AttemptResult, st: AttemptState, actor: string): FinalizeInput {
  const { outcome } = result;
  const common = { actor, cartAdded: st.cartAdded, detail: result.detail ?? null };
  if (outcome.kind === "created") {
    const extra = outcome.possibleDuplicates;
    return {
      ...common,
      state: "sent",
      westoreOrderId: outcome.westoreOrderId,
      westoreStatusId: result.found?.statusId ?? null,
      westoreStatus: result.found?.statusLabel ?? null,
      westoreStatusAt: result.found?.statusAt ?? null,
      outcomeMessage:
        `Westore-ში შეიქმნა შეკვეთა #${outcome.westoreOrderId}.` +
        (extra.length > 0 ? ` ყურადღება: ჩვენი ნიშანი აწერია ${extra.map((id) => `#${id}`).join(", ")}-საც — შეამოწმეთ კაბინეტში.` : ""),
      attention: extra.length > 0 ? "possible_duplicate" : st.attention,
      detail: { ...(result.detail ?? {}), possibleDuplicates: extra },
    };
  }
  if (outcome.kind === "failed_safe") {
    return {
      ...common,
      state: "failed",
      failReason: outcome.reason,
      outcomeMessage: outcome.message,
      // Lines of ours still recorded in the cart block every other send until they are out.
      attention: st.attention ?? (st.cartAdded ? "cart_leftovers" : null),
    };
  }
  return { ...common, state: "unknown", failReason: outcome.reason, outcomeMessage: outcome.message, attention: st.attention };
}

async function finish(ctx: RunContext, st: AttemptState, result: AttemptResult, d: SendDeps): Promise<void> {
  const { shipment, holder, actor } = ctx;
  for (const event of st.events) await d.store.addEvent(shipment.id, { ...event, actor });
  if (result.lost) {
    // Nothing was posted and the row is someone else's now: leave it, note why we stopped.
    await d.store.addEvent(shipment.id, { kind: "orphan_outcome", actor, detail: { posted: false, phase: result.lost.phase } });
    return;
  }
  let applied = await d.store.finalize(shipment.id, holder, toFinalize(result, st, actor));
  const westoreOrderId = result.outcome.kind === "created" ? result.outcome.westoreOrderId : null;
  if (applied.kind === "westore_id_taken") {
    // Our marker is on an order another shipment holds: keep this order locked for the owner to look.
    applied = await d.store.finalize(shipment.id, holder, {
      state: "unknown",
      failReason: "westore_id_taken",
      outcomeMessage: `Westore-ში ნაპოვნი შეკვეთა #${westoreOrderId} უკვე სხვა ჩანაწერზეა მიბმული — შეამოწმეთ.`,
      attention: "orphan_outcome",
      cartAdded: st.cartAdded,
      actor,
      detail: { westoreOrderId },
    });
  }
  if (applied.kind === "applied") return;
  // The row changed under us. After a POST its outcome must still reach the owner.
  const event: ShipmentEventInput = {
    kind: "orphan_outcome",
    actor,
    detail: { posted: st.posted, outcome: result.outcome.kind, reason: "reason" in result.outcome ? result.outcome.reason : null, westoreOrderId },
  };
  if (st.posted) await d.store.flagAttention(shipment.id, "orphan_outcome", event);
  else await d.store.addEvent(shipment.id, event);
}

/** The cabinet half of a send. Always finalizes (or records why it couldn't) and never rejects. */
async function runSend(ctx: RunContext, d: SendDeps): Promise<void> {
  const st: AttemptState = { posted: false, cartAdded: ctx.previousCartAdded, attention: null, events: [] };
  let result: AttemptResult;
  try {
    result = await d.withCabinet((ops) => attempt(ops, ctx, st, d));
  } catch (err) {
    logUnexpected(d, `send of order #${ctx.shipment.orderNumber}`, err);
    result = st.posted
      ? { outcome: { kind: "unknown", reason: `error_after_submit_${errorCode(err)}`, message: MAYBE_SENT }, detail: { error: describeError(err) } }
      : failedSafe(errorCode(err), describeError(err));
  }
  try {
    await finish(ctx, st, result, d);
  } catch (err) {
    // The row stays "sending"; once it leaves the in-flight set the next read reaps it by phase.
    logUnexpected(d, `finalizing the send of order #${ctx.shipment.orderNumber}`, err);
  } finally {
    clearInFlight(ctx.holder);
  }
}

// ─── reading ────────────────────────────────────────────────────────────────────────────────

/** The order's newest shipment and its history. Null when neither the order nor a shipment exists. */
export async function getWestoreShipmentView(
  orderId: string,
  deps?: SendDeps,
): Promise<{ shipment: ShipmentRecord | null; events: ShipmentEventRecord[] } | null> {
  const d = deps ?? (await productionDeps());
  await d.store.reapDeadBoots({ orderId });
  const [shipment, events] = await Promise.all([d.store.latestShipment(orderId), d.store.events(orderId, 50)]);
  if (!shipment && !(await d.store.orderExists(orderId))) return null;
  return { shipment, events };
}

// ─── the owner's corrections (order page only, never the internal token) ────────────────────

export type OwnerActionResult =
  | { ok: true; status: "linked" | "unlinked" | "allowed" | "cleared"; shipment: ShipmentRecord | null; warnings: string[]; message: string }
  | { ok: false; status: "refused" | "busy" | "unavailable"; error: string };

const refused = (error: string): OwnerActionResult => ({ ok: false, status: "refused", error });

function fromLinkResult(result: LinkResult, warnings: string[], message: string): OwnerActionResult {
  if (result.kind === "linked") return { ok: true, status: "linked", shipment: result.shipment, warnings, message };
  return { ok: false, status: result.kind === "busy" ? "busy" : "refused", error: result.message };
}

/**
 * Links the order to a Westore order made elsewhere (by hand in the cabinet). The Westore order
 * is read first: it must exist, must not carry another TNLU order's marker, and must not be
 * cancelled or returned there (the sync would then cancel this order). An "unknown" send becomes
 * "sent" with this id. Phone or amount differences are warnings for the owner.
 */
export async function linkWestoreOrder(orderId: string, westoreOrderId: string, actor: string, deps?: SendDeps): Promise<OwnerActionResult | null> {
  const d = deps ?? (await productionDeps());
  const id = String(westoreOrderId ?? "").trim().replace(/^#/, "");
  if (!/^\d{1,12}$/.test(id)) throw new WestoreRequestError("westoreOrderId is the Westore order number (digits).");
  const data = await d.store.loadOrder(orderId);
  if (!data) return null;
  const { order } = data;
  await d.store.reapDeadBoots({ orderId });
  const live = await d.store.liveShipment(orderId);
  if (live?.state === "sending") return { ok: false, status: "busy", error: "შეკვეთა ახლა იგზავნება Westore-ში; დაელოდეთ შედეგს." };
  if (live?.state === "sent") {
    return refused(`შეკვეთა უკვე მიბმულია Westore-ის შეკვეთაზე #${live.westoreOrderId}; თუ ეს არასწორია, ჯერ მოხსენით მიბმა.`);
  }
  if (!live && order.status !== "pending") return refused(`შეკვეთა #${order.orderNumber} „${order.status}“ სტატუსშია; მიბმა შეიძლება მხოლოდ pending შეკვეთის.`);
  if (!d.cabinetEnabled()) return { ok: false, status: "unavailable", error: "ეს სერვერი Westore-ის კაბინეტს ვერ ამოწმებს (WESTORE_CABINET)." };

  let detail: Awaited<ReturnType<CabinetOps["viewOrder"]>>;
  try {
    detail = await d.withCabinet((ops) => ops.viewOrder(id));
  } catch (err) {
    logUnexpected(d, `reading Westore order #${id}`, err);
    return { ok: false, status: "unavailable", error: `Westore-ის შეკვეთა #${id} ვერ წავიკითხე: ${describeError(err)}` };
  }
  const markers = markersIn(detail.comment);
  if (markers.length > 0 && !markers.includes(order.orderNumber)) {
    return refused(`Westore-ის შეკვეთა #${id} სხვა შეკვეთისაა: მის კომენტარში წერია ${markers.map((n) => `TNLU #${n}`).join(", ")}.`);
  }
  if (detail.statusId === 3 || detail.statusId === 5) {
    return refused(`Westore-ის შეკვეთა #${id} იქ „${detail.statusLabel}“ სტატუსშია; მიბმა ამ შეკვეთას აქაც გააუქმებდა.`);
  }
  const warnings: string[] = [];
  if (detail.phoneDigits && order.customerPhone && !samePhone(detail.phoneDigits, order.customerPhone)) {
    warnings.push("Westore-ის შეკვეთაში სხვა ტელეფონია.");
  }
  if (detail.codGel !== null && cents(detail.codGel) !== cents(order.totalGel)) {
    warnings.push(`Westore აიღებს ${detail.codGel} ₾-ს, შეკვეთის ჯამი კი ${order.totalGel} ₾-ია.`);
  }
  const status = {
    westoreStatusId: detail.statusId,
    westoreStatus: detail.statusLabel,
    westoreStatusAt: detail.history.at(-1)?.at ?? null,
  };
  const message = `მიბმულია Westore-ის შეკვეთაზე #${id}.`;
  if (live?.state === "unknown") {
    const result = await d.store.resolveUnknown(live.id, { westoreOrderId: id, actor, source: "manual-link", ...status, detail: { warnings } });
    return fromLinkResult(result, warnings, message);
  }
  const result = await d.store.linkNew({
    orderId,
    westoreOrderId: id,
    actor,
    source: "manual-link",
    ...status,
    phone: normalizeGeorgianMobile(detail.phoneDigits) ?? normalizeGeorgianMobile(order.customerPhone) ?? "",
    codGel: detail.codGel ?? order.totalGel,
    cityName: detail.cityName,
    detail: { warnings },
  });
  return fromLinkResult(result, warnings, message);
}

/** A wrong link undone: the shipment is closed as "unlinked" and the Westore id freed. The TNLU status stays as it is. */
export async function unlinkWestoreShipment(orderId: string, reason: string, actor: string, deps?: SendDeps): Promise<OwnerActionResult | null> {
  const d = deps ?? (await productionDeps());
  const why = String(reason ?? "").trim();
  if (!why) throw new WestoreRequestError("reason is required: say why the link is wrong.");
  if (why.length > 300) throw new WestoreRequestError("reason is at most 300 characters.");
  const latest = await d.store.latestShipment(orderId);
  if (!latest) return (await d.store.orderExists(orderId)) ? refused("ეს შეკვეთა Westore-ზე მიბმული არ არის.") : null;
  if (!latest.westoreOrderId || !["sent", "delivered", "closed"].includes(latest.state)) {
    return refused("ეს შეკვეთა Westore-ის შეკვეთაზე მიბმული არ არის.");
  }
  if (!(await d.store.unlink(latest.id, latest.westoreOrderId, why, actor))) return refused("ჩანაწერი ამასობაში შეიცვალა; განაახლეთ გვერდი.");
  return {
    ok: true,
    status: "unlinked",
    shipment: await d.store.latestShipment(orderId),
    warnings: [],
    message: `მიბმა Westore-ის შეკვეთასთან #${latest.westoreOrderId} მოიხსნა. შეკვეთის სტატუსი აქ არ შეცვლილა.`,
  };
}

/**
 * The owner's word that a send left "unknown" is not in Westore: the order may be sent again. One
 * last read-back by marker first; if Westore does have it, it is linked instead.
 */
export async function allowResend(orderId: string, actor: string, deps?: SendDeps): Promise<OwnerActionResult | null> {
  const d = deps ?? (await productionDeps());
  await d.store.reapDeadBoots({ orderId });
  const live = await d.store.liveShipment(orderId);
  if (!live) return (await d.store.orderExists(orderId)) ? refused("ამ შეკვეთის გაგზავნა არაფერს ელოდება.") : null;
  if (live.state === "sending") return { ok: false, status: "busy", error: "შეკვეთა ახლა იგზავნება Westore-ში; დაელოდეთ შედეგს." };
  if (live.state !== "unknown") {
    return refused(`შეკვეთა მიბმულია Westore-ის შეკვეთაზე #${live.westoreOrderId}; თუ ეს არასწორია, მოხსენით მიბმა.`);
  }

  if (d.cabinetEnabled()) {
    try {
      const claimed = new Set([...(await d.store.claimedWestoreIds(orderId, live.id)), ...passedOverIds(live.payload)]);
      const target = { orderNumber: live.orderNumber, phone: live.phone, since: live.sendStartedAt ?? live.createdAt, codGel: live.codGel };
      const readback = await d.withCabinet((ops) => readBackByMarker(ops, target, claimed));
      if (readback.kind === "found") {
        const [first, ...others] = [...readback.westoreOrderIds].sort(compareWestoreIds);
        const status = readback.status[first];
        const result = await d.store.resolveUnknown(live.id, {
          westoreOrderId: first,
          actor,
          source: live.source,
          westoreStatusId: status?.statusId ?? null,
          westoreStatus: status?.statusLabel ?? null,
          westoreStatusAt: status?.statusAt ?? null,
          detail: { via: "allow_resend_check", possibleDuplicates: others },
        });
        if (result.kind === "linked") {
          return {
            ok: true,
            status: "linked",
            shipment: result.shipment,
            warnings: others.length > 0 ? [`ჩვენი ნიშანი აწერია ${others.map((o) => `#${o}`).join(", ")}-საც.`] : [],
            message: `Westore-ში ეს შეკვეთა მოიძებნა (#${first}) და მიება — ხელახლა გაგზავნა საჭირო არ არის.`,
          };
        }
      }
    } catch (err) {
      // The owner looked and attested; a failed last check doesn't overrule them.
      logUnexpected(d, `checking order #${live.orderNumber} before allowing a resend`, err);
    }
  }

  if (!(await d.store.allowResend(live.id, actor, { previousReason: live.failReason }))) {
    return refused("ჩანაწერი ამასობაში შეიცვალა; განაახლეთ გვერდი.");
  }
  return {
    ok: true,
    status: "allowed",
    shipment: await d.store.latestShipment(orderId),
    warnings: [],
    message: "შეკვეთის ხელახლა გაგზავნა შესაძლებელია.",
  };
}

const ATTENTION_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The owner's "resolved" on the order card's attention flag (dealt with, or a false alarm): it
 * leaves the card and Home's To-do. Only `code`, the flag the owner saw, is cleared; one raised
 * since stays (shipments.ts clearAttention). Westore is not asked anything, and the sync raises
 * its own codes again while their cause lasts.
 */
export async function clearWestoreAttention(
  orderId: string,
  code: string,
  note: string | null,
  actor: string,
  deps?: SendDeps,
): Promise<OwnerActionResult | null> {
  // Checked before anything loads: a malformed request never reaches the store.
  const wanted = String(code ?? "").trim();
  if (!ATTENTION_CODE.test(wanted)) throw new WestoreRequestError("code is the attention code the order card shows (e.g. needs_owner).");
  const why = String(note ?? "").trim();
  if (why.length > 300) throw new WestoreRequestError("note is at most 300 characters.");
  const d = deps ?? (await productionDeps());
  // The rows as the card shows them: a send whose process died is settled first.
  await d.store.reapDeadBoots({ orderId });
  const result = await d.store.clearAttention(orderId, wanted, actor, why || null);
  if (result.kind === "none") {
    return (await d.store.orderExists(orderId)) ? refused("ამ შეკვეთაზე მოსახსნელი შეტყობინება აღარ არის.") : null;
  }
  if (result.kind === "changed") return refused("შეტყობინება ამასობაში შეიცვალა, ამიტომ არაფერი მოიხსნა — გადახედეთ განახლებულ ბარათს.");
  return { ok: true, status: "cleared", shipment: result.shipment, warnings: [], message: "შეტყობინება მოგვარებულად მოინიშნა." };
}
