import {
  attrsOf,
  findByClass,
  findTags,
  fingerprint,
  hasClass,
  maskRawText,
  stripTags,
  tableRows,
  type FoundTag,
  type Fingerprint,
  type TableRow,
} from "@/lib/westore/cabinet/html";

/**
 * Pure parsers for the Westore merchant cabinet (westore.ge/platform). The cabinet is the only
 * working way to create a delivery order and to read one back: the API's POST /orders answers
 * HTTP 500 and has no read endpoint (see client.ts). Fixtures are real pages, redacted
 * (./__fixtures__/README.md).
 *
 * Everything here fails closed. A page without the landmarks a parser knows throws
 * CabinetLayoutError, never an empty result: "Westore has no such order" is what lets a send go
 * out, and a changed or half-loaded page must never be able to say it. `{kind: "empty"}` comes
 * only from a page's own explicit empty state.
 */

export type Parsed<T> = { kind: "rows"; rows: T[] } | { kind: "empty" };

/** Which page or AJAX reply a parser was reading. */
export type CabinetPage = "login" | "dashboard" | "add-order" | "cart" | "ajax" | "submit" | "view-order" | "stats" | "storage";

/** A page or reply that isn't what its parser knows. Carries a fingerprint only, never page content. */
export class CabinetLayoutError extends Error {
  constructor(
    readonly page: CabinetPage,
    readonly fp: Fingerprint,
    /** Fixed text written in this file, never taken from the page. */
    readonly detail: string,
  ) {
    super(`Westore's ${page} page isn't what TNLU expects: ${detail} (${fp.bytes} bytes${fp.title ? `, "${fp.title}"` : ""}).`);
    this.name = "CabinetLayoutError";
  }
}

function layoutError(page: CabinetPage, text: string, detail: string): CabinetLayoutError {
  return new CabinetLayoutError(page, fingerprint(text), detail);
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Visible text of the first element with class `cls`, or null when there is none. */
function classText(html: string, cls: string): string | null {
  const el = findByClass(html, cls)[0];
  return el ? stripTags(el.inner) : null;
}

/** label -> value text for repeated label/value blocks (stat cards, info boxes, soft boxes). */
function labelled(blocks: FoundTag[], labelClass: string, valueClass: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of blocks) {
    const label = classText(block.inner, labelClass);
    const value = classText(block.inner, valueClass);
    if (label && value !== null && !out.has(label)) out.set(label, value);
  }
  return out;
}

/** The text of each card's title (`.card-title`) -> that card's inner markup. */
function cardsByTitle(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const card of findByClass(html, "card")) {
    const title = classText(card.inner, "card-title");
    if (title && !out.has(title)) out.set(title, card.inner);
  }
  return out;
}

/** Header texts of a table's thead, or null without exactly one thead row. */
function headerCells(tableInner: string): string[] | null {
  const heads = findTags(tableInner, "thead");
  if (heads.length !== 1) return null;
  const rows = tableRows(heads[0].inner);
  return rows.length === 1 ? rows[0].cells : null;
}

/** Rows of a table's single tbody, or null when there isn't exactly one. */
function bodyRows(tableInner: string): TableRow[] | null {
  const bodies = findTags(tableInner, "tbody");
  return bodies.length === 1 ? tableRows(bodies[0].inner) : null;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * <option>s with their text. Options are cut at the next option rather than paired with their
 * end tag, so an omitted </option> (valid HTML) can't swallow the rest of the list.
 */
function selectOptions(selectInner: string): { attrs: Record<string, string>; text: string }[] {
  const masked = maskRawText(selectInner);
  const re = /<option(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const out: { attrs: Record<string, string>; text: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const from = re.lastIndex;
    const next = masked.slice(from).search(/<\/?(?:option|optgroup|select)(?=[\s/>])/i);
    out.push({ attrs: attrsOf(m[0]), text: stripTags(selectInner.slice(from, next < 0 ? undefined : from + next)) });
  }
  return out;
}

/** "18224" from "view-order.php?id=18224" (any directory, any other parameters), else null. */
function viewOrderIdIn(url: string): string | null {
  const [path, query = ""] = url.split("#")[0].split("?");
  if (path.split("/").pop()?.toLowerCase() !== "view-order.php") return null;
  const id = new URLSearchParams(query).get("id");
  return id && /^\d+$/.test(id) ? id : null;
}

/**
 * Digits of a phone as shown; "" when none is shown (pickup orders need no phone). null when any
 * digit is hidden: a masked phone can't be matched, and a match that can't fail can't be trusted.
 */
function phoneDigitsOf(text: string): string | null {
  const t = norm(text);
  if (!t) return "";
  return /^\+?[\d\s().-]+$/.test(t) ? t.replace(/\D/g, "") : null;
}

/** "8", "1 234" or "1,234" -> integer; anything else null. */
function parseCount(text: string): number | null {
  const t = norm(text);
  if (/^-?\d+$/.test(t)) return Number(t);
  return /^\d{1,3}([ ,])\d{3}(?:\1\d{3})*$/.test(t) ? Number(t.replace(/[ ,]/g, "")) : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(o, key);

// ─── statuses ───────────────────────────────────────────────────────────────────────────────

export type StatusOption = { id: number; label: string };

/**
 * The status filter on dashboard.php as it read on 2026-10-30. view-order.php has no such select,
 * so its labels are mapped with this table; the list page maps with its own select.
 */
export const CABINET_STATUS_OPTIONS: readonly StatusOption[] = [
  { id: 1, label: "ახალი" },
  { id: 2, label: "მუშავდება" },
  { id: 3, label: "გაუქმებული" },
  { id: 4, label: "გამზადებული" },
  { id: 5, label: "უკან დაბრუნებული" },
  { id: 6, label: "დასრულებული" },
  { id: 7, label: "ტარიფის კალკულაცია" },
  { id: 8, label: "მობრუნების მოლოდინში" },
];

/** Exact label match only: a label Westore adds later is null (the sync warns), never a guess. */
function statusIdFor(label: string, options: readonly StatusOption[]): number | null {
  const wanted = norm(label);
  return options.find((o) => o.label === wanted)?.id ?? null;
}

// ─── login ──────────────────────────────────────────────────────────────────────────────────

/** The cabinet's login form: what an expired session gets instead of the page it asked for. */
export function isLoginPage(html: string): boolean {
  if (findTags(html, "form", (a) => a.id === "clientLoginForm").length > 0) return true;
  const names = new Set(findTags(html, "input").map((i) => i.attrs.name));
  return names.has("client-login") || (names.has("idnumber") && names.has("password"));
}

/** Westore's own reason on a refused login ("პაროლი არ არის სწორი!"), if the page shows one. */
export function loginErrorText(html: string): string | null {
  const boxes = findTags(html, "div", (a) => a.id === "clientError" || hasClass(a, "alert-danger"));
  for (const box of boxes) {
    const text = stripTags(box.inner);
    if (text) return text.slice(0, 200);
  }
  return null;
}

// ─── values ─────────────────────────────────────────────────────────────────────────────────

/**
 * "250.00 ₾", "1 234,50 ₾", "1,234.50", "1.234,50" -> a number of lari; null for anything else.
 * A lone "," or "." before exactly three digits ("1,234") is refused: it could be a thousands
 * separator or decimals, and a 1000x money error is worse than a loud parse failure.
 */
export function parseGel(s: string): number | null {
  let t = norm(s)
    .replace(/^(?:₾|GEL)\s*/i, "")
    .replace(/\s*(?:₾|GEL|ლარი)$/i, "");
  let sign = 1;
  if (/^[-−–]/.test(t)) {
    sign = -1;
    t = t.replace(/^[-−–]\s*/, "");
  }
  if (!/^\d[\d .,]*$/.test(t) || /[ .,]$/.test(t)) return null;

  const lastDot = t.lastIndexOf(".");
  const lastComma = t.lastIndexOf(",");
  let decimalAt = -1;
  if (lastDot >= 0 && lastComma >= 0) {
    decimalAt = Math.max(lastDot, lastComma);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const at = Math.max(lastDot, lastComma);
    const digitsAfter = t.length - at - 1;
    if (t.indexOf(sep) === at) {
      if (digitsAfter === 3) return null;
      if (digitsAfter <= 2) decimalAt = at;
    }
  }
  const intPart = decimalAt >= 0 ? t.slice(0, decimalAt) : t;
  const decPart = decimalAt >= 0 ? t.slice(decimalAt + 1) : "";
  if (decimalAt >= 0 && !/^\d{1,2}$/.test(decPart)) return null;
  // Whatever separator is left in the integer part must group thousands, all the same kind.
  if (!/^\d+$/.test(intPart) && !/^\d{1,3}([ .,])\d{3}(?:\1\d{3})*$/.test(intPart)) return null;
  const value = Number(`${intPart.replace(/[ .,]/g, "")}${decPart ? `.${decPart}` : ""}`);
  if (!Number.isFinite(value)) return null;
  return value === 0 ? 0 : sign * value;
}

const MONTHS = new Map<string, number>([
  ["jan", 1], ["feb", 2], ["mar", 3], ["apr", 4], ["may", 5], ["jun", 6],
  ["jul", 7], ["aug", 8], ["sep", 9], ["sept", 9], ["oct", 10], ["nov", 11], ["dec", 12],
  ["january", 1], ["february", 2], ["march", 3], ["april", 4], ["june", 6], ["july", 7],
  ["august", 8], ["september", 9], ["october", 10], ["november", 11], ["december", 12],
  ["იანვარი", 1], ["თებერვალი", 2], ["მარტი", 3], ["აპრილი", 4], ["მაისი", 5], ["ივნისი", 6],
  ["ივლისი", 7], ["აგვისტო", 8], ["სექტემბერი", 9], ["ოქტომბერი", 10], ["ნოემბერი", 11], ["დეკემბერი", 12],
]);

/** Georgia has kept UTC+4 all year since it dropped daylight saving in 2005. */
const TBILISI_OFFSET_MS = 4 * 3_600_000;

/**
 * A cabinet date-time, which is Tbilisi wall-clock time, as a UTC Date. The list shows
 * "30 Oct, 2026 01:08" (date and time in two elements, joined by stripTags), view-order shows
 * "30 ოქტომბერი 2026 01:08"; ISO "2026-10-30 01:08" and "30.10.2026 01:08" are accepted too.
 * The whole string must be one date-time: anything else, or an impossible date, is null.
 */
export function parseTbilisiDateTime(s: string): Date | null {
  const t = norm(s);
  let parts: [year: number, month: number, day: number, hour: number, minute: number, second: number];
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,2}) ([^\s\d,.]+)\.?,? (\d{4}),? (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t))) {
    const month = MONTHS.get(m[2].toLowerCase());
    if (!month) return null;
    parts = [+m[3], month, +m[1], +m[4], +m[5], +(m[6] ?? 0)];
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t))) {
    parts = [+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0)];
  } else if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4}),? (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t))) {
    parts = [+m[3], +m[2], +m[1], +m[4], +m[5], +(m[6] ?? 0)];
  } else {
    return null;
  }
  const [year, month, day, hour, minute, second] = parts;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // Date.UTC rolls 31 Feb over into March; a rolled-over date was not a real date.
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 || wall.getUTCDate() !== day) return null;
  return new Date(wall.getTime() - TBILISI_OFFSET_MS);
}

// ─── add-order page ─────────────────────────────────────────────────────────────────────────

export type CabinetProduct = { cabinetId: string; number: string; name: string; qty: number };
export type CabinetCity = { id: string; name: string };

export type AddOrderPage = {
  csrf: string;
  /** The page's own COMPANY_ID, to check the session is TNLU's account. */
  companyId: string;
  /** Westore refuses new orders while the account owes it money. */
  debtBlocked: boolean;
  /** cabinetId is what the cart AJAX takes as product_id; `number` is the product code. */
  products: CabinetProduct[];
  cities: CabinetCity[];
  shippingTypes: { id: string; name: string }[];
  /** Every field name the order form posts. */
  formFields: string[];
};

/** The fields a cabinet submit fills. A form missing any of them has changed and is not posted. */
export const SUBMIT_ORDER_FIELDS = [
  "action", "csrf", "idempotency_key", "pickup_partner", "cash_enabled", "fullname", "pickup_order_number",
  "city", "phone", "address", "phone2", "shipping_type", "amount", "comment",
] as const;

/** One `const NAME = value;` in the page script, required exactly once. */
function scriptConstant(html: string, re: RegExp): string | null {
  const found = [...html.matchAll(re)];
  return found.length === 1 ? found[0][1] : null;
}

export function parseAddOrderPage(html: string): AddOrderPage {
  const fail = (detail: string) => layoutError("add-order", html, detail);
  if (isLoginPage(html)) throw fail("the login page came back instead");
  const forms = findTags(html, "form", (a) => a.id === "order-form");
  if (forms.length !== 1) throw fail("no single order form");
  const form = forms[0].inner;

  const inputs = findTags(form, "input");
  const formFields = [
    ...new Set([...inputs, ...findTags(form, "select"), ...findTags(form, "textarea")].map((f) => f.attrs.name).filter(Boolean)),
  ];
  const missing = SUBMIT_ORDER_FIELDS.filter((f) => !formFields.includes(f));
  if (missing.length) throw fail(`the order form has no ${missing.join(", ")} field`);
  if (inputs.find((i) => i.attrs.name === "action")?.attrs.value !== "submit_order") {
    throw fail("the order form no longer posts action=submit_order");
  }

  // The token is in the form and again in the script the cart AJAX uses; both must be one value.
  const hidden = inputs.filter((i) => i.attrs.name === "csrf");
  const inline = [...html.matchAll(/\bconst\s+csrf\s*=\s*(["'])([^"'\\]*)\1/g)];
  if (hidden.length !== 1 || inline.length !== 1) throw fail("no single csrf field and csrf constant");
  const csrf = hidden[0].attrs.value ?? "";
  if (inline[0][2] !== csrf) throw fail("the csrf field and the page script disagree");
  if (!/^[A-Za-z0-9_+/=.:-]{16,512}$/.test(csrf)) throw fail("the csrf token has an unexpected shape");

  const companyId = scriptConstant(html, /\bconst\s+COMPANY_ID\s*=\s*(\d+)\s*;/g);
  if (!companyId) throw fail("no COMPANY_ID in the page script");
  const debt = scriptConstant(html, /\bconst\s+DEBT_BLOCKED\s*=\s*(true|false)\s*;/g);
  if (!debt) throw fail("no DEBT_BLOCKED in the page script");

  const productSelect = findTags(form, "select", (a) => a.id === "product-select");
  if (productSelect.length !== 1) throw fail("no product list");
  const products: CabinetProduct[] = [];
  for (const { attrs } of selectOptions(productSelect[0].inner)) {
    if (!attrs.value) continue; // the "search by name or SKU" placeholder
    const number = (attrs["data-number"] ?? "").trim();
    const qty = (attrs["data-qty"] ?? "").trim();
    if (!/^\d+$/.test(attrs.value) || !number || !/^-?\d+$/.test(qty) || attrs["data-name"] === undefined) {
      throw fail("a product option lacks its id, number, name or quantity");
    }
    products.push({ cabinetId: attrs.value, number, name: norm(attrs["data-name"]), qty: Number(qty) });
  }

  const citySelect = findTags(form, "select", (a) => a.name === "city");
  if (citySelect.length !== 1) throw fail("no single city list");
  const cities: CabinetCity[] = [];
  for (const { attrs, text } of selectOptions(citySelect[0].inner)) {
    if (!attrs.value) continue; // "choose a city"
    if (!/^\d+$/.test(attrs.value) || !text) throw fail("a city option lacks its id or name");
    cities.push({ id: attrs.value, name: text });
  }
  if (!cities.length) throw fail("the city list is empty");

  const shippingTypes = findTags(form, "div", (a) => a["data-shipping-id"] !== undefined).map((d) => ({
    id: d.attrs["data-shipping-id"],
    name: classText(d.inner, "delivery-name") ?? "",
  }));

  return { csrf, companyId, debtBlocked: debt === "true", products, cities, shippingTypes, formFields };
}

// ─── AJAX replies ───────────────────────────────────────────────────────────────────────────

export type AjaxReply = { ok: boolean; message: string | null };

function parseJson(page: CabinetPage, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw layoutError(page, text, "the reply is not JSON");
  }
}

const OK_WORDS = new Set(["success", "ok", "true", "1", "done"]);

/**
 * ok/message of a JSON object reply. An `error` (or `errors`) wins over everything; then an
 * explicit success/status/ok flag (an unknown status word is a failure). With no flag at all the
 * reply counts as ok: Westore's own page treats every JSON reply to a 2xx as done (its handlers
 * never read a success flag) and reads `message` only on failures, which arrive as non-2xx — so
 * callers must refuse a non-2xx reply before reading the body.
 */
function readReply(body: Record<string, unknown>): AjaxReply {
  const firstText = [body.message, body.msg, body.error].find((v): v is string => typeof v === "string" && v.trim() !== "");
  const message = firstText ? norm(firstText).slice(0, 300) : null;
  const { error, errors } = body;
  const hasErrors =
    (typeof errors === "string" && errors.trim() !== "") ||
    (Array.isArray(errors) && errors.length > 0) ||
    (isRecord(errors) && Object.keys(errors).length > 0);
  if ((typeof error === "string" && error.trim() !== "") || error === true || hasErrors) return { ok: false, message };
  for (const key of ["success", "status", "ok"]) {
    if (!own(body, key)) continue;
    const v = body[key];
    if (typeof v === "boolean") return { ok: v, message };
    if (typeof v === "number") return { ok: v === 1 || (v >= 200 && v < 300), message };
    if (typeof v === "string") return { ok: OK_WORDS.has(v.trim().toLowerCase()), message };
    return { ok: false, message };
  }
  return { ok: true, message };
}

/** add_to_cart / remove_from_cart replies. Anything but a JSON object throws. */
export function parseAjaxReply(text: string): AjaxReply {
  const body = parseJson("ajax", text);
  if (!isRecord(body)) throw layoutError("ajax", text, "the reply is not a JSON object");
  return readReply(body);
}

export type CartLine = {
  /** The cart's product_id: the add-order page's option value, not the product code. */
  cabinetId: string;
  number: string;
  name: string;
  qty: number;
  /** Westore's stock figure as sent (its page reads it with parseInt). */
  available: number | boolean | null;
};

function digitString(v: unknown): string | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return v.trim();
  return null;
}

/**
 * get_cart -> its lines. Only `{"cart": []}` is empty. Unlike Westore's own page
 * (`response.cart || []`), a reply without a cart list, or one reporting an error, throws:
 * reading it as an empty cart would let a send start on top of someone else's lines.
 */
export function parseCartReply(text: string): Parsed<CartLine> {
  const body = parseJson("cart", text);
  if (!isRecord(body) || !Array.isArray(body.cart)) throw layoutError("cart", text, "the reply has no cart list");
  if (!readReply(body).ok) throw layoutError("cart", text, "the cart reply reports an error");
  if (body.cart.length === 0) return { kind: "empty" };

  const rows = body.cart.map((line): CartLine => {
    const cabinetId = isRecord(line) ? digitString(line.product_id) : null;
    const number = isRecord(line) ? (typeof line.number === "string" ? line.number.trim() : digitString(line.number)) : null;
    const qty = isRecord(line) ? digitString(line.qty) : null;
    if (!isRecord(line) || !cabinetId || !number || !qty || Number(qty) < 1) {
      throw layoutError("cart", text, "a cart line lacks its product id, number or quantity");
    }
    const a = line.available;
    const available =
      typeof a === "boolean" ? a
      : typeof a === "number" && Number.isFinite(a) ? a
      : typeof a === "string" && /^-?\d+(\.\d+)?$/.test(a.trim()) ? Number(a)
      : null;
    return { cabinetId, number, name: typeof line.name === "string" ? norm(line.name) : "", qty: Number(qty), available };
  });
  if (new Set(rows.map((r) => r.cabinetId)).size !== rows.length) throw layoutError("cart", text, "the cart lists a product twice");
  return { kind: "rows", rows };
}

// ─── submit reply ───────────────────────────────────────────────────────────────────────────

/**
 * What came back from POSTing submit_order. A successful reply has never been observed, so this
 * only sorts replies into shapes; whether an order exists is decided by reading it back by its
 * marker (core/outcome.ts), never from this.
 */
export type SubmitReply =
  | { kind: "redirect"; location: string; idHint: string | null }
  | { kind: "form_error"; message: string }
  | { kind: "form_echo_no_error" }
  | { kind: "login" }
  | { kind: "json"; ok: boolean; message: string | null; idHint: string | null }
  | { kind: "other"; status: number; fp: Fingerprint };

const isLoginLocation = (location: string) =>
  location.split("#")[0].split("?")[0].split("/").pop()?.toLowerCase() === "login.php";

const JS_STRING = `(["'])((?:\\\\[\\s\\S]|(?!\\1)[^\\\\\\n])*)\\1`;

function decodeJsString(s: string): string {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_m, esc: string) => {
    if (esc[0] === "u" || esc[0] === "x") {
      const code = parseInt(esc.replace(/^u\{?|^x|\}$/g, ""), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" } as Record<string, string>)[esc] ?? esc;
  });
}

/**
 * Westore's validation message on a re-rendered add-order page. Only two shapes count: a visible
 * element styled as an error, and a Swal popup with icon 'error' and a literal title or text. The
 * page's own script already holds Swal calls (an error popup fed by the variable TEXT.debt, a
 * warning confirm with a literal title), and neither may read as an error. `alert-warning` is
 * left out too: Westore uses it for standing notices (invoices.php has one). A missed message only
 * leaves the outcome unknown; an invented one could let a send be retried.
 */
function formErrorText(html: string): string | null {
  const shown = ["div", "span", "p", "li", "small", "strong", "label"]
    .flatMap((tag) => findTags(html, tag, (a) => ["alert-danger", "alert-error", "invalid-feedback"].some((c) => hasClass(a, c))))
    .sort((a, b) => a.index - b.index)
    .map((el) => stripTags(el.inner))
    .filter(Boolean);
  if (shown.length) return shown.join(" / ").slice(0, 300);

  for (const script of findTags(html, "script")) {
    for (const call of script.inner.matchAll(/\bSwal\.fire\(\s*\{([\s\S]*?)\}\s*\)/g)) {
      if (!/\bicon\s*:\s*(["'])error\1/.test(call[1])) continue;
      const literals = ["title", "text", "html"]
        .map((key) => new RegExp(`\\b${key}\\s*:\\s*${JS_STRING}`).exec(call[1]))
        .map((m) => (m ? norm(stripTags(decodeJsString(m[2]))) : ""))
        .filter(Boolean);
      if (literals.length) return literals.join(" — ").slice(0, 300);
    }
  }
  return null;
}

/** The add-order form shows our own fullname or phone again: Westore re-rendered the post. */
function echoesPosted(formInner: string, posted: { fullname: string; phone: string }): boolean {
  const valueOf = (name: string) => findTags(formInner, "input", (a) => a.name === name)[0]?.attrs.value ?? "";
  const name = norm(posted.fullname);
  if (name && norm(valueOf("fullname")) === name) return true;
  const want = posted.phone.replace(/\D/g, "");
  const got = valueOf("phone").replace(/\D/g, "");
  return want !== "" && (got === want || (got.length >= 9 && want.length >= 9 && got.slice(-9) === want.slice(-9)));
}

/** A view-order link carried by a JSON reply's redirect field; never a bare id field. */
function jsonIdHint(body: Record<string, unknown>): string | null {
  for (const key of ["redirect", "redirect_url", "location", "url"]) {
    const v = body[key];
    if (typeof v === "string" && viewOrderIdIn(v)) return viewOrderIdIn(v);
  }
  return null;
}

export function classifySubmitReply(
  r: { status: number; location: string | null; body: string },
  posted: { fullname: string; phone: string },
): SubmitReply {
  if (r.status >= 300 && r.status < 400 && r.location) {
    if (isLoginLocation(r.location)) return { kind: "login" };
    return { kind: "redirect", location: r.location, idHint: viewOrderIdIn(r.location) };
  }
  if (/^\s*[[{]/.test(r.body)) {
    let body: unknown;
    try {
      body = JSON.parse(r.body);
    } catch {
      body = undefined;
    }
    if (isRecord(body)) return { kind: "json", ...readReply(body), idHint: jsonIdHint(body) };
    return { kind: "other", status: r.status, fp: fingerprint(r.body) };
  }
  if (isLoginPage(r.body)) return { kind: "login" };
  const forms = findTags(r.body, "form", (a) => a.id === "order-form");
  if (forms.length === 1) {
    const message = formErrorText(r.body);
    if (message) return { kind: "form_error", message };
    if (echoesPosted(forms[0].inner, posted)) return { kind: "form_echo_no_error" };
  }
  return { kind: "other", status: r.status, fp: fingerprint(r.body) };
}

// ─── orders list (dashboard.php) ────────────────────────────────────────────────────────────

export type WestoreOrderRow = {
  westoreOrderId: string;
  /** Listed in Tbilisi time, to the minute. */
  createdAt: Date;
  cityName: string;
  statusLabel: string;
  /** From the page's own status select; null for a label it doesn't list. */
  statusId: number | null;
  deliveryType: string;
  recipient: string;
  /** Unmasked digits as listed; "" when the row shows no phone. */
  phoneDigits: string;
  codGel: number;
  /** The source badge's tooltip, e.g. "Manual • Westore Dashboard". */
  source: string | null;
};

export type DashboardHeader = {
  warehouseDebtGel: number | null;
  transportDebtGel: number | null;
  monthCodGel: number | null;
  monthNetGel: number | null;
};

export type OrdersListPage = {
  result: Parsed<WestoreOrderRow>;
  /** The finance cards above the list; never blocks the rows (each figure null when unreadable). */
  header: DashboardHeader | null;
  statusOptions: StatusOption[];
  /** The page's "ნაპოვნია: N". More than the rows listed means the rest is on later pages. */
  totalFound: number;
};

const LIST_HEADERS = ["შეკვეთის ID", "თარიღი", "ქალაქი", "სტატუსი", "მიწოდების ტიპი", "მიმღები", "COD", "ქმედება"];
/** The orders table's own empty state ("nothing matches the given filters"). */
export const EMPTY_LIST_TEXT = "თქვენს მიერ მითითებული პარამეტრებით ვერ მოიძებნა";

/** The finance cards: tolerant by design, so a header change can never stop status sync. */
function parseDashboardHeader(html: string): DashboardHeader | null {
  const cards = new Map<string, { value: string; sub: string | null }>();
  for (const card of findByClass(html, "stat-card")) {
    const title = classText(card.inner, "stat-title");
    const value = classText(card.inner, "stat-value");
    if (title && value !== null && !cards.has(title)) cards.set(title, { value, sub: classText(card.inner, "stat-sub") });
  }
  const gel = (title: string) => {
    const card = cards.get(title);
    return card ? parseGel(card.value) : null;
  };
  const net = cards.get("მიმდინარე თვის COD")?.sub?.replace(/^Net:\s*/i, "");
  const header = {
    warehouseDebtGel: gel("საწყობის დავალიანება"),
    transportDebtGel: gel("ტრანსპორტირების დავალიანება"),
    monthCodGel: gel("მიმდინარე თვის COD"),
    monthNetGel: net ? parseGel(net) : null,
  };
  return Object.values(header).some((v) => v !== null) ? header : null;
}

export function parseOrdersList(html: string): OrdersListPage {
  const fail = (detail: string) => layoutError("dashboard", html, detail);
  if (isLoginPage(html)) throw fail("the login page came back instead");

  const statusSelect = findTags(html, "select", (a) => a.name === "status");
  if (statusSelect.length !== 1) throw fail("no single status filter");
  const statusOptions: StatusOption[] = [];
  for (const { attrs, text } of selectOptions(statusSelect[0].inner)) {
    if (attrs.value === "0" || !attrs.value) continue; // "all statuses"
    if (!/^\d+$/.test(attrs.value) || !text) throw fail("a status option lacks its id or label");
    statusOptions.push({ id: Number(attrs.value), label: text });
  }
  if (!statusOptions.length) throw fail("the status filter lists no statuses");
  // Rows take their ids from this select, and the sync acts on ids (6 delivers, 3/5 cancel). A
  // known id under another label, or the reverse, means Westore renumbered: refuse the page rather
  // than move an order by the wrong number. A new id with a new label is fine (it maps to nothing).
  for (const option of statusOptions) {
    const known = CABINET_STATUS_OPTIONS.find((k) => k.id === option.id || k.label === option.label);
    if (known && (known.id !== option.id || known.label !== option.label)) throw fail("the status filter's ids and labels changed");
  }

  const found = findTags(html, "span", (a) => hasClass(a, "soft-badge"))
    .map((b) => /^ნაპოვნია:\s*(.+)$/.exec(stripTags(b.inner)))
    .filter((m): m is RegExpExecArray => m !== null);
  const totalFound = found.length === 1 ? parseCount(found[0][1]) : null;
  if (totalFound === null || totalFound < 0) throw fail("no single result count");

  const tables = findTags(html, "table", (a) => hasClass(a, "orders-table"));
  if (tables.length !== 1) throw fail("no single orders table");
  const headers = headerCells(tables[0].inner);
  if (!headers || !sameList(headers, LIST_HEADERS)) throw fail("the orders table's columns changed");
  const rows = bodyRows(tables[0].inner);
  if (!rows) throw fail("the orders table has no single body");

  const isEmptyState = (r: TableRow) => r.cells.length === 1 && r.cellAttrs[0].colspan !== undefined && r.cells[0] === EMPTY_LIST_TEXT;
  if (rows.length === 1 && isEmptyState(rows[0])) {
    if (totalFound !== 0) throw fail("an empty-state row next to a non-zero result count");
    return { result: { kind: "empty" }, header: parseDashboardHeader(html), statusOptions, totalFound };
  }
  if (!rows.length) throw fail("no order rows and no empty-state row");
  if (rows.length > totalFound) throw fail("more rows than the result count");

  const orders = rows.map((row): WestoreOrderRow => {
    if (row.cells.length !== LIST_HEADERS.length) throw fail("an order row doesn't have one cell per column");
    const [idCell, dateCell, cityCell, statusCell, typeCell, recipientCell, codCell] = row.rawCells;

    const id = /^#(\d+)(?!\d)/.exec(row.cells[0]);
    if (!id) throw fail("an order row has no #id");
    const linked = findTags(idCell, "a").map((a) => viewOrderIdIn(a.attrs.href ?? "")).filter((x) => x !== null);
    if (linked.some((x) => x !== id[1])) throw fail("an order row's link and #id disagree");

    const createdAt = parseTbilisiDateTime(stripTags(dateCell));
    if (!createdAt) throw fail("an order row's date is unreadable");
    const statusLabel = stripTags(statusCell);
    if (!statusLabel) throw fail("an order row has no status");

    const name = classText(recipientCell, "fw-bold");
    const phone = classText(recipientCell, "mini-info");
    // Westore's form requires a name on every order and a phone on all but partner pickups, so
    // only a cell showing nothing but the name may lack the phone element. Anything else means the
    // phone moved, and reading "" would hide a same-phone order from the duplicate guard.
    if (!name || (phone === null && stripTags(recipientCell) !== name)) throw fail("the recipient cell has an unknown layout");
    const phoneDigits = phoneDigitsOf(phone ?? "");
    if (phoneDigits === null) throw fail("a recipient phone is masked or malformed");

    const codGel = parseGel(stripTags(codCell));
    if (codGel === null) throw fail("an order row's COD is unreadable");

    const badge = findTags(idCell, "span", (a) => hasClass(a, "order-source-badge"))[0];
    const source = badge ? norm(badge.attrs.title ?? badge.attrs["aria-label"] ?? "") || null : null;

    return {
      westoreOrderId: id[1],
      createdAt,
      cityName: stripTags(cityCell),
      statusLabel,
      statusId: statusIdFor(statusLabel, statusOptions),
      deliveryType: stripTags(typeCell),
      recipient: name,
      phoneDigits,
      codGel,
      source,
    };
  });
  if (new Set(orders.map((o) => o.westoreOrderId)).size !== orders.length) throw fail("an order is listed twice");

  return { result: { kind: "rows", rows: orders }, header: parseDashboardHeader(html), statusOptions, totalFound };
}

// ─── one order (view-order.php) ─────────────────────────────────────────────────────────────

export type WestoreOrderDetail = {
  westoreOrderId: string;
  statusLabel: string;
  statusId: number | null;
  /** The status timeline in page order; the first entry is the creation ("შეკვეთა შეიქმნა"). */
  history: { label: string; statusId: number | null; at: Date }[];
  deliveryTariffGel: number | null;
  /** null while Westore shows "-". */
  trackingNumber: string | null;
  paymentMethod: string | null;
  items: { name: string; number: string | null; qty: number }[];
  /** Where TNLU's marker ("TNLU #151") lives; null when the page says there is no comment. */
  comment: string | null;
  codGel: number | null;
  recipient: string | null;
  /**
   * For showing only. Lines are told apart by icon, and one under an icon not seen yet (a second
   * phone, say) is skipped, so null means "not read", never another customer: match on the list's.
   */
  phoneDigits: string | null;
  cityName: string | null;
  address: string | null;
};

const NO_COMMENT = /^კომენტარი არ არის მითითებული\.?$/;
const ITEM_HEADERS = ["პროდუქტი", "კოდი", "რაოდენობა"];

/**
 * The order page for `expectedId`. Throws unless both the <title> and the page heading name that
 * exact order, so a redirect to some other page can never pass for it.
 */
export function parseOrderView(
  html: string,
  expectedId: string,
  statusOptions: readonly StatusOption[] = CABINET_STATUS_OPTIONS,
): WestoreOrderDetail {
  if (!/^\d+$/.test(expectedId)) throw new Error(`parseOrderView: "${expectedId}" is not a Westore order id.`);
  const fail = (detail: string) => layoutError("view-order", html, detail);
  if (isLoginPage(html)) throw fail("the login page came back instead");

  const title = findTags(html, "title")[0];
  const titleId = title ? /შეკვეთა #(\d+)$/.exec(stripTags(title.inner))?.[1] : undefined;
  const heroId = /^შეკვეთა #(\d+)$/.exec(classText(html, "hero-title") ?? "")?.[1];
  if (titleId !== expectedId || heroId !== expectedId) throw fail("the page is not the expected order");

  const info = labelled(findByClass(html, "info-box"), "info-label", "info-value");
  const statusLabel = info.get("სტატუსი");
  if (!statusLabel) throw fail("no status");
  const gelField = (label: string) => {
    const text = info.get(label);
    if (text === undefined) return null;
    const value = parseGel(text);
    if (value === null) throw fail("a money figure is unreadable");
    return value;
  };

  const itemTables = findTags(html, "table").filter((t) => sameList(headerCells(t.inner) ?? [], ITEM_HEADERS));
  if (itemTables.length !== 1) throw fail("no single products table");
  const itemRows = bodyRows(itemTables[0].inner);
  if (!itemRows) throw fail("the products table has no single body");
  const items = itemRows.map((row) => {
    const qty = row.cells.length === 3 ? parseCount(row.cells[2]) : null;
    if (qty === null) throw fail("a product row is unreadable");
    const number = row.cells[1];
    return { name: row.cells[0], number: number && number !== "-" ? number : null, qty };
  });

  const timelines = findByClass(html, "horizontal-timeline");
  if (timelines.length !== 1) throw fail("no status timeline");
  const history = findByClass(timelines[0].inner, "swiper-slide").map((slide) => {
    const label = classText(slide.inner, "timeline-content");
    const at = parseTbilisiDateTime(classText(slide.inner, "time") ?? "");
    if (!label || !at) throw fail("a timeline entry is unreadable");
    return { label, statusId: statusIdFor(label, statusOptions), at };
  });
  if (!history.length) throw fail("the status timeline is empty");

  const cards = cardsByTitle(html);
  const recipientCard = cards.get("მიმღების დეტალები");
  const commentCard = cards.get("კომენტარი / შენიშვნა");
  if (recipientCard === undefined || commentCard === undefined) throw fail("no recipient or comment card");

  // Recipient lines are told apart by their icon: pickup orders leave some of them out.
  const lines = new Map<string, string>();
  for (const line of findByClass(recipientCard, "side-line")) {
    const icon = findTags(line.inner, "i")[0];
    const kind = icon && ["ri-user-3-line", "ri-map-pin-2-line", "ri-map-pin-5-line", "ri-phone-line"].find((c) => hasClass(icon.attrs, c));
    if (kind && !lines.has(kind)) lines.set(kind, stripTags(line.inner));
  }
  if (!lines.size && stripTags(recipientCard) !== "მიმღების დეტალები") throw fail("the recipient card has an unknown layout");
  const phone = lines.get("ri-phone-line");
  const phoneDigits = phone === undefined ? null : phoneDigitsOf(phone);
  if (phoneDigits === null && phone !== undefined) throw fail("the recipient phone is masked or malformed");

  // Delivery lines read "<strong>label:</strong> value".
  const delivery = new Map<string, string>();
  for (const line of findByClass(cards.get("მიწოდების დეტალები") ?? "", "side-line")) {
    const label = findTags(line.inner, "strong")[0];
    if (!label) continue;
    const key = stripTags(label.inner);
    const text = stripTags(line.inner);
    const at = text.indexOf(key);
    if (key && at >= 0 && !delivery.has(key)) delivery.set(key, norm(text.slice(at + key.length)));
  }
  const tracking = delivery.get("გზავნილის ნომერი:");
  let deliveryTariffGel = gelField("მიწოდების ტარიფი");
  const sideTariff = delivery.get("ტარიფი:");
  if (deliveryTariffGel === null && sideTariff !== undefined) {
    deliveryTariffGel = parseGel(sideTariff);
    if (deliveryTariffGel === null) throw fail("a money figure is unreadable");
  }

  const payment = cards.get("გადახდის მეთოდი");
  const paymentStrong = payment === undefined ? undefined : findTags(payment, "strong")[0];

  const commentBody = findByClass(commentCard, "card-body-clean")[0];
  if (!commentBody) throw fail("the comment card has no body");
  const commentText = stripTags(commentBody.inner);
  // "No comment" comes only from the page's own words. An empty body (the comment moved into an
  // attribute or a script) would read as "no marker", and a sent order would never be found.
  if (!commentText) throw fail("the comment card is empty");

  const cityName = info.get("ქალაქი") ?? lines.get("ri-map-pin-2-line") ?? null;
  return {
    westoreOrderId: expectedId,
    statusLabel,
    statusId: statusIdFor(statusLabel, statusOptions),
    history,
    deliveryTariffGel,
    trackingNumber: tracking && !/^[-—–]$/.test(tracking) ? tracking : null,
    paymentMethod: paymentStrong ? stripTags(paymentStrong.inner) || null : null,
    items,
    comment: NO_COMMENT.test(commentText) ? null : commentText,
    codGel: gelField("COD თანხა"),
    recipient: lines.get("ri-user-3-line") || null,
    phoneDigits: phoneDigits || null,
    cityName: cityName || null,
    address: lines.get("ri-map-pin-5-line") || null,
  };
}

// ─── finance (stats.php) ────────────────────────────────────────────────────────────────────

export type WestoreStats = {
  /** The period the page reports, as its own YYYY-MM-DD filter values (Tbilisi days). */
  from: string;
  to: string;
  totalOrders: number;
  completedOrders: number;
  /** COD of completed orders in the period. */
  codGel: number;
  /** Westore's cut of COD, read from its label ("Westore საკომისიო 3%"). */
  commissionPct: number;
  commissionGel: number;
  /** What Westore pays out: COD minus commission. */
  payoutGel: number;
  deliveryCostGel: number;
  statusSplit: { completed: number; returned: number; cancelled: number; other: number };
};

/**
 * Every figure is required: the page is almost all zeros on a quiet month, so a parser that fell
 * back to 0 on a miss would look right. Lookups are scoped to their section, because labels such
 * as "დასრულებული" repeat across the KPI cards, the status split and the tables.
 */
export function parseStats(html: string): WestoreStats {
  const fail = (detail: string) => layoutError("stats", html, detail);
  if (isLoginPage(html)) throw fail("the login page came back instead");

  const forms = findTags(html, "form", (a) => a.id === "statsFilterForm");
  if (forms.length !== 1) throw fail("no period filter");
  const day = (name: string) => {
    const value = findTags(forms[0].inner, "input", (a) => a.name === name)[0]?.attrs.value ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail("the period filter has no dates");
    return value;
  };

  const sections = new Map<string, string>();
  for (const section of findByClass(html, "section-card")) {
    const title = classText(section.inner, "section-title");
    if (title && !sections.has(title)) sections.set(title, section.inner);
  }
  const softBoxes = (sectionTitle: string, within?: string) => {
    let scope = sections.get(sectionTitle);
    if (scope !== undefined && within) scope = findByClass(scope, within)[0]?.inner;
    if (scope === undefined) throw fail("a stats section is missing");
    return labelled(findByClass(scope, "soft-box"), "mini-title", "mini-value");
  };
  const count = (values: Map<string, string>, label: string) => {
    const n = parseCount(values.get(label) ?? "");
    if (n === null) throw fail("a count is missing or unreadable");
    return n;
  };
  const gel = (values: Map<string, string>, label: string | undefined) => {
    const n = label === undefined ? null : parseGel(values.get(label) ?? "");
    if (n === null) throw fail("a money figure is missing or unreadable");
    return n;
  };

  const kpis = labelled(findByClass(html, "kpi-card"), "kpi-title", "kpi-value");
  const split = softBoxes("შეკვეთების სტატუსები", "status-list");
  const cod = softBoxes("COD შეჯამება");
  const deliveryTypes = softBoxes("მიწოდების ტიპები");

  const commissionLabel = [...cod.keys()].find((k) => k.startsWith("Westore საკომისიო"));
  const pct = commissionLabel ? /(\d+(?:[.,]\d+)?)\s*%$/.exec(commissionLabel) : null;
  if (!pct) throw fail("the commission rate is missing");

  return {
    from: day("start_date"),
    to: day("end_date"),
    totalOrders: count(kpis, "სულ შეკვეთები"),
    completedOrders: count(kpis, "დასრულებული"),
    codGel: gel(cod, "სულ COD"),
    commissionPct: Number(pct[1].replace(",", ".")),
    commissionGel: gel(cod, commissionLabel),
    payoutGel: gel(cod, "ჩასარიცხი თანხა"),
    deliveryCostGel: gel(deliveryTypes, "მიწოდების ღირებულება"),
    statusSplit: {
      completed: count(split, "დასრულებული"),
      returned: count(split, "უკან დაბრუნებული"),
      cancelled: count(split, "გაუქმებული"),
      other: count(split, "სხვა სტატუსები"),
    },
  };
}

// ─── stock (storage.php) ────────────────────────────────────────────────────────────────────

export type StockLine = { name: string; number: string; qty: number };

const STOCK_HEADERS = ["პროდუქტი", "კოდი", "ნაშთი", "სტატუსი"];

/** Westore's stock per product. Empty only when the page's own product count says 0. */
export function parseStorage(html: string): Parsed<StockLine> {
  const fail = (detail: string) => layoutError("storage", html, detail);
  if (isLoginPage(html)) throw fail("the login page came back instead");

  const tables = findTags(html, "table", (a) => a.id === "stockTable");
  if (tables.length !== 1) throw fail("no single stock table");
  const headers = headerCells(tables[0].inner);
  if (!headers || !sameList(headers, STOCK_HEADERS)) throw fail("the stock table's columns changed");
  const rows = bodyRows(tables[0].inner);
  if (!rows) throw fail("the stock table has no single body");

  const stats = labelled(findByClass(html, "stat-card"), "stat-label", "stat-value");
  const productCount = parseCount(stats.get("პროდუქტების რაოდენობა") ?? "");
  if (productCount === null) throw fail("no product count");

  if (productCount === 0) {
    const placeholderOnly = rows.length === 1 && rows[0].cells.length === 1 && rows[0].cellAttrs[0].colspan !== undefined;
    if (rows.length === 0 || placeholderOnly) return { kind: "empty" };
    throw fail("stock rows next to a zero product count");
  }
  if (rows.length !== productCount) throw fail("the stock rows and the product count disagree");

  return {
    kind: "rows",
    rows: rows.map((row) => {
      const qty = row.cells.length === STOCK_HEADERS.length ? parseCount(row.cells[2]) : null;
      if (qty === null || !row.cells[0] || !row.cells[1]) throw fail("a stock row is unreadable");
      return { name: row.cells[0], number: row.cells[1], qty };
    }),
  };
}
