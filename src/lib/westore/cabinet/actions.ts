import { IDEMPOTENCY_KEY_PATTERN } from "@/lib/westore/core/idempotency";
import { fingerprint } from "@/lib/westore/cabinet/html";
import {
  ADD_ORDER_PATH,
  DASHBOARD_PATH,
  STATS_PATH,
  STORAGE_PATH,
  VIEW_ORDER_PATH,
  isCabinetError,
  type CabinetResponse,
  type WestoreCabinetError,
} from "@/lib/westore/cabinet/http";
import {
  CabinetLayoutError,
  SUBMIT_ORDER_FIELDS,
  classifySubmitReply,
  parseAddOrderPage,
  parseAjaxReply,
  parseCartReply,
  parseOrderView,
  parseOrdersList,
  parseStats,
  parseStorage,
  type AddOrderPage,
  type AjaxReply,
  type CartLine,
  type OrdersListPage,
  type Parsed,
  type StatusOption,
  type StockLine,
  type SubmitReply,
  type WestoreOrderDetail,
  type WestoreStats,
} from "@/lib/westore/cabinet/parse";
import type { WestoreCabinet } from "@/lib/westore/cabinet/session";

/**
 * The cabinet operations TNLU uses, typed: each is one request through the session and one
 * parse.ts parser, which throws CabinetLayoutError on a page it doesn't know. Arguments are
 * checked before anything is sent.
 *
 * clear_cart and reset_all are deliberately missing: the cart is the account's, and the owner
 * may be building an order in it by hand. A send only ever removes lines it added itself.
 */

/** What the actions use of a session; any object with these methods will do in a test. */
export type CabinetClient = Pick<WestoreCabinet, "get" | "postRead" | "ajax" | "postForm">;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DIGITS = /^\d+$/;

/** csrf, company, debt flag, products (cabinetId = the cart's product_id) and cities. */
export async function loadAddOrderPage(c: CabinetClient): Promise<AddOrderPage> {
  return parseAddOrderPage(await c.get(ADD_ORDER_PATH));
}

/** The account's cart. `{kind: "empty"}` only for an explicit empty list. */
export async function getCart(c: CabinetClient, csrf: string): Promise<Parsed<CartLine>> {
  return parseCartReply(await c.ajax("get_cart", {}, csrf));
}

/** Adds `qty` of one product; `ok: false` carries Westore's reason. Check the cart afterwards. */
export async function addToCart(c: CabinetClient, csrf: string, cabinetId: string, qty: number): Promise<AjaxReply> {
  if (!DIGITS.test(cabinetId)) throw new RangeError("A cart product_id is the add-order page's numeric option value.");
  if (!Number.isSafeInteger(qty) || qty < 1) throw new RangeError("A cart quantity is a whole number from 1.");
  return parseAjaxReply(await c.ajax("add_to_cart", { product_id: cabinetId, quantity: String(qty) }, csrf));
}

/** Removes a whole line. Only for lines this send added itself; never the owner's. */
export async function removeFromCart(c: CabinetClient, csrf: string, cabinetId: string): Promise<AjaxReply> {
  if (!DIGITS.test(cabinetId)) throw new RangeError("A cart product_id is the add-order page's numeric option value.");
  return parseAjaxReply(await c.ajax("remove_from_cart", { product_id: cabinetId }, csrf));
}

type SubmitField = Exclude<(typeof SUBMIT_ORDER_FIELDS)[number], "action">;

/**
 * Every submit_order field but `action`, under the form's own names:
 * `{ ...submitFieldsFor(plan), csrf: page.csrf, idempotency_key }` (core/payload.ts).
 */
export type SubmitOrderFields = Record<SubmitField, string>;

export type SubmitResult = {
  /** The reply's shape, never proof of an order: core/outcome.ts decides from the read-back. */
  reply: SubmitReply | null;
  status: number | null;
  location: string | null;
  /** Set when no reply came back: the POST may still have reached Westore. */
  error: WestoreCabinetError | null;
};

const SUBMIT_FIELDS = SUBMIT_ORDER_FIELDS.filter((f): f is SubmitField => f !== "action");

/** The form exactly as the page posts it, in its order; anything off is refused before sending. */
function submitForm(fields: SubmitOrderFields): URLSearchParams {
  const given = Object.keys(fields);
  const missing = SUBMIT_FIELDS.filter((f) => typeof fields[f] !== "string");
  const unexpected = given.filter((f) => !(SUBMIT_FIELDS as readonly string[]).includes(f));
  if (missing.length || unexpected.length) {
    throw new Error(`submit_order takes exactly the form's fields (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}).`);
  }
  if (!fields.csrf) throw new Error("submit_order needs the add-order page's csrf.");
  // Westore drops an idempotency_key outside [A-Za-z0-9_-]{1,32}, which would leave a retry unguarded.
  if (!IDEMPOTENCY_KEY_PATTERN.test(fields.idempotency_key)) throw new Error("submit_order's idempotency_key must match [A-Za-z0-9_-]{1,32}.");
  if (fields.cash_enabled !== "0" && fields.cash_enabled !== "1") throw new Error("cash_enabled is \"1\" or \"0\".");
  if (!DIGITS.test(fields.city)) throw new Error("city is a Westore city id.");
  if (!/^[1-4]$/.test(fields.shipping_type)) throw new Error("shipping_type is 1 to 4.");
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(fields.amount)) throw new Error("amount is lari with at most two decimals, e.g. 250.00.");

  const form = new URLSearchParams({ action: "submit_order" });
  for (const name of SUBMIT_FIELDS) form.append(name, fields[name]);
  return form;
}

/**
 * Posts submit_order once. The contract the send flow relies on: a throw means nothing was posted;
 * once the POST may have left, this always returns, with `reply: null` when no reply came back.
 * A bounce to the login page is returned as `{kind: "login"}`, never repeated.
 */
export async function submitOrder(c: CabinetClient, fields: SubmitOrderFields): Promise<SubmitResult> {
  const form = submitForm(fields);
  let res: CabinetResponse;
  try {
    res = await c.postForm(ADD_ORDER_PATH, form);
  } catch (err) {
    // postForm checks everything else before sending, so "network" is the only failure after it.
    if (isCabinetError(err, "network")) return { reply: null, status: null, location: null, error: err };
    throw err;
  }
  let reply: SubmitReply;
  try {
    reply = classifySubmitReply(res, { fullname: fields.fullname, phone: fields.phone });
  } catch {
    // The POST has gone out, so this must return rather than throw: "other" leaves the outcome unknown.
    reply = { kind: "other", status: res.status, fp: { bytes: Buffer.byteLength(res.body, "utf8"), title: null, markers: [] } };
  }
  return { reply, status: res.status, location: res.location, error: null };
}

export type OrdersFilter = {
  /** A Westore order id or a full phone number (both match, probed 2026-10-30). */
  q?: string;
  /** A status id from the page's filter; all statuses when left out. */
  status?: number;
  /** Tbilisi days, YYYY-MM-DD, both inclusive. */
  dateFrom?: string;
  dateTo?: string;
  /** The page's own choices; 250 (its most) unless asked otherwise. */
  perPage?: 10 | 25 | 50 | 100 | 250;
};

/**
 * One page of dashboard.php. `complete` is false when the page's result count says more orders
 * matched than are listed (later pages): a caller looking for an order there can't say "absent".
 */
export async function listOrders(c: CabinetClient, filter: OrdersFilter = {}): Promise<OrdersListPage & { complete: boolean }> {
  const { q, status, dateFrom, dateTo, perPage = 250 } = filter;
  if (q !== undefined && q.trim().length > 100) throw new RangeError("An orders search is at most 100 characters.");
  if (status !== undefined && (!Number.isSafeInteger(status) || status < 0)) throw new RangeError("A status filter is a Westore status id.");
  for (const day of [dateFrom, dateTo]) if (day !== undefined && !DAY.test(day)) throw new RangeError("Order dates are YYYY-MM-DD.");
  if (![10, 25, 50, 100, 250].includes(perPage)) throw new RangeError("per_page is 10, 25, 50, 100 or 250.");

  const page = parseOrdersList(
    await c.get(DASHBOARD_PATH, { q: q?.trim(), status, date_from: dateFrom, date_to: dateTo, per_page: perPage }),
  );
  return { ...page, complete: page.result.kind === "empty" || page.result.rows.length === page.totalFound };
}

/** One order's page: status history, tariff, tracking, items and the comment holding TNLU's marker. */
export async function viewOrder(
  c: CabinetClient,
  westoreOrderId: string,
  statusOptions?: readonly StatusOption[],
): Promise<WestoreOrderDetail> {
  if (!DIGITS.test(westoreOrderId)) throw new RangeError("A Westore order id is digits only.");
  return parseOrderView(await c.get(VIEW_ORDER_PATH, { id: westoreOrderId }), westoreOrderId, statusOptions);
}

/**
 * stats.php: COD, Westore's commission, payout and delivery cost for a period of Tbilisi days.
 * Without a period, the page's default (this month so far). A period is posted the way the page's
 * own filter form does it, and the page must report back that same period.
 */
export async function readStats(c: CabinetClient, period: { from?: string; to?: string } = {}): Promise<WestoreStats> {
  const { from, to } = period;
  if (from === undefined && to === undefined) return parseStats(await c.get(STATS_PATH));
  if (from === undefined || to === undefined || !DAY.test(from) || !DAY.test(to) || from > to) {
    throw new RangeError("readStats takes both from and to as YYYY-MM-DD, from <= to, or neither.");
  }
  // range_type and month_pick empty = the custom dates (the page's quick-range buttons fill them).
  const html = await c.postRead(STATS_PATH, new URLSearchParams({ range_type: "", month_pick: "", start_date: from, end_date: to }));
  const stats = parseStats(html);
  if (stats.from !== from || stats.to !== to) {
    throw new CabinetLayoutError("stats", fingerprint(html), "the page reports another period than the one asked for");
  }
  return stats;
}

/** storage.php: Westore's stock per product. */
export async function readStorage(c: CabinetClient): Promise<Parsed<StockLine>> {
  return parseStorage(await c.get(STORAGE_PATH));
}
