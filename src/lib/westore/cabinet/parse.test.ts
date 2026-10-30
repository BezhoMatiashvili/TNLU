import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WESTORE_STATUSES } from "@/lib/westore/core/statusMap";
import { attrsOf, decodeEntities, findTags, fingerprint, stripTags, tableRows } from "./html";
import {
  CABINET_STATUS_OPTIONS,
  CabinetLayoutError,
  SUBMIT_ORDER_FIELDS,
  classifySubmitReply,
  isLoginPage,
  loginErrorText,
  parseAddOrderPage,
  parseAjaxReply,
  parseCartReply,
  parseGel,
  parseOrderView,
  parseOrdersList,
  parseStats,
  parseStorage,
  parseTbilisiDateTime,
  type CabinetPage,
} from "./parse";

// Real cabinet pages captured read-only on 2026-10-30 and redacted (__fixtures__/README.md):
// Westore #18224 is TNLU #151, its customer replaced by "ტესტ მომხმარებელი" / 555000001.

const fixture = (name: string) => readFileSync(path.join(__dirname, "__fixtures__", name), "utf8");
const DASHBOARD = fixture("dashboard.html");
const DASHBOARD_EMPTY = fixture("dashboard-empty.html");
const DASHBOARD_Q_ID = fixture("dashboard-q-id.html");
const ADD_ORDER = fixture("add-order.html");
const VIEW_ORDER = fixture("view-order.html");
const STATS = fixture("stats.html");
const STORAGE = fixture("storage.html");
const INVOICES = fixture("invoices.html");
const LOGIN = fixture("login.html");
const NO_SESSION = JSON.parse(fixture("dashboard-no-session.json")) as { status: number; location: string };
const LOGIN_REDIRECT = JSON.parse(fixture("login-redirect.json")) as { status: number; location: string };

const CSRF = "c5".repeat(32);
const CUSTOMER = { fullname: "ტესტ მომხმარებელი", phone: "555000001" };
/** What must never reach an error message or a fingerprint. */
const SECRETS = ["c5c5", "d4d4", "555000001", "ტესტ მომხმარებელი", "ტესტის ქ"];

/** A fixture edit that must apply: a mutation test whose edit silently missed would prove nothing. */
function edit(html: string, from: string | RegExp, to: string): string {
  const out = html.replace(from, to);
  assert.notEqual(out, html, `fixture edit did not apply: ${String(from)}`);
  return out;
}

function assertNoSecrets(text: string) {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `"${secret}" leaked into: ${text}`);
}

function throwsLayout(run: () => unknown, page: CabinetPage) {
  assert.throws(run, (err: unknown) => {
    assert.ok(err instanceof CabinetLayoutError, `expected CabinetLayoutError, got ${String(err)}`);
    assert.equal(err.page, page);
    assertNoSecrets(err.message);
    assertNoSecrets(JSON.stringify(err.fp));
    return true;
  });
}

// ─── html.ts ────────────────────────────────────────────────────────────────────────────────

test("decodeEntities decodes once, named and numeric, and leaves unknown references alone", () => {
  assert.equal(decodeEntities("HD Outdoor &amp; Solar"), "HD Outdoor & Solar");
  assert.equal(decodeEntities("&amp;lt;b&amp;gt;"), "&lt;b&gt;");
  assert.equal(decodeEntities("&#4304;&#x10D1;&quot;&#039;&nbsp;"), 'აბ"\' ');
  assert.equal(decodeEntities("&bogus; &#1114112; &#xD800; & ;"), "&bogus; &#1114112; &#xD800; & ;");
});

test("stripTags joins the list's date and time elements, drops scripts and comments, collapses space", () => {
  assert.equal(stripTags('<td>\n<span class="mono">\n30 Oct, 2026\n</span>\n<div class="mini-info">01:08</div></td>'), "30 Oct, 2026 01:08");
  assert.equal(stripTags('<p>a<script>if (x<y) { s = "</p>"; }</script>b<!-- c --> &amp; d</p>'), "a b & d");
  assert.equal(stripTags("<strong>მიწოდების ტიპი:</strong><br><span>სტანდარტული</span>"), "მიწოდების ტიპი: სტანდარტული");
});

test("attrsOf reads multi-line, bare, single-quoted and unquoted attributes; the first duplicate wins", () => {
  assert.deepEqual(attrsOf('<option\n    value="25"\n    selected data-name="A &amp; B > C" data-x=\'1\' data-y=2 VALUE="99">'), {
    value: "25",
    selected: "",
    "data-name": "A & B > C",
    "data-x": "1",
    "data-y": "2",
  });
  assert.deepEqual(attrsOf("<br/>"), {});
});

test("findTags pairs nested same-name tags and never reads markup inside scripts or comments", () => {
  const html = `<div id="a"><div id="b">x</div><script>const t = "<div id='fake'>";</script><!-- <div id="c"> --></div><div id="d">tail`;
  const divs = findTags(html, "div");
  assert.deepEqual(divs.map((d) => d.attrs.id), ["a", "b", "d"]);
  assert.ok(divs[0].inner.startsWith('<div id="b">x</div><script>'));
  assert.equal(divs[0].closed, true);
  assert.deepEqual({ inner: divs[2].inner, closed: divs[2].closed }, { inner: "tail", closed: false });
  assert.deepEqual(findTags(html, "div", (a) => a.id === "b").map((d) => d.inner), ["x"]);
  assert.deepEqual(findTags('<input name="q"><input name="r">', "input").map((i) => [i.attrs.name, i.inner]), [["q", ""], ["r", ""]]);

  // add-order.html builds cart rows from a JS template literal; only the static empty-cart cell is page markup.
  assert.deepEqual(findTags(ADD_ORDER, "td").map((td) => td.attrs.class), ["empty-cart"]);
  // stats.html builds an Excel export <table border="1"> in JS; it is not one of the page's tables.
  assert.deepEqual(findTags(STATS, "table").map((t) => t.attrs.id), ["productsTable", "ordersTable", "productOrdersExportTable"]);
});

test("tableRows reads header and body cells in order", () => {
  const rows = tableRows("<table><tr><th>a</th><th>b</th></tr><tr><td colspan='2'>x &amp; y</td></tr></table>");
  assert.deepEqual(rows.map((r) => r.cells), [["a", "b"], ["x & y"]]);
  assert.equal(rows[1].cellAttrs[0].colspan, "2");
});

test("fingerprints name landmarks only: no customer data or csrf from any fixture", () => {
  const fp = fingerprint(DASHBOARD);
  assert.equal(fp.bytes, Buffer.byteLength(DASHBOARD, "utf8"));
  assert.equal(fp.title, "Westore.ge - პირადი კაბინეტის მართვის პანელი");
  for (const marker of ["html", "status-select", "orders-table", "stat-card"]) assert.ok(fp.markers.includes(marker), marker);
  assert.deepEqual(fingerprint('{"cart":[]}'), { bytes: 11, title: null, markers: ["json"] });
  for (const page of [DASHBOARD, DASHBOARD_EMPTY, ADD_ORDER, VIEW_ORDER, STATS, STORAGE, INVOICES, LOGIN]) {
    assertNoSecrets(JSON.stringify(fingerprint(page)));
  }
  assert.ok(fingerprint(LOGIN).markers.includes("login-form"));
  assert.ok(!fingerprint(DASHBOARD).markers.includes("login-form"));
});

// ─── login and values ───────────────────────────────────────────────────────────────────────

test("isLoginPage spots the login form and nothing else", () => {
  assert.equal(isLoginPage(LOGIN), true);
  for (const page of [DASHBOARD, DASHBOARD_EMPTY, ADD_ORDER, VIEW_ORDER, STATS, STORAGE, INVOICES]) assert.equal(isLoginPage(page), false);
  assert.equal(isLoginPage('<form method="post"><input name="idnumber"><input type="password" name="password"></form>'), true);
});

test("loginErrorText reads Westore's refusal, and nothing from a clean login page", () => {
  assert.equal(loginErrorText(LOGIN), null);
  const refused = edit(LOGIN, '<div id="clientError" class="client-error"></div>', '<div id="clientError" class="client-error">პაროლი არ არის სწორი!</div>');
  assert.equal(loginErrorText(refused), "პაროლი არ არის სწორი!");
});

test("parseGel reads the cabinet's amounts and refuses anything ambiguous", () => {
  const cases: [string, number | null][] = [
    ["250.00 ₾", 250],
    ["11.89 ₾", 11.89],
    ["0.00 ₾", 0],
    ["1 234,50 ₾", 1234.5],
    ["1 234,50 ₾", 1234.5],
    ["1,234.50 ₾", 1234.5],
    ["1.234,50 ₾", 1234.5],
    ["1,234,567.89", 1234567.89],
    ["₾ 12,5", 12.5],
    ["250 GEL", 250],
    ["1234", 1234],
    ["-5.00 ₾", -5],
    ["-0.00 ₾", 0],
    ["1,234", null],
    ["1.234", null],
    ["1 23,00", null],
    ["250.", null],
    [".5", null],
    ["250.00 $", null],
    ["ჯამი: 250.00 ₾", null],
    ["", null],
    ["₾", null],
    ["-", null],
  ];
  for (const [text, want] of cases) assert.equal(parseGel(text), want, text);
});

test("parseTbilisiDateTime reads both cabinet formats as Tbilisi time (UTC+4, no DST)", () => {
  const at = (iso: string) => new Date(iso);
  assert.deepEqual(parseTbilisiDateTime("30 Oct, 2026 01:08"), at("2026-10-29T21:08:00Z"));
  assert.deepEqual(parseTbilisiDateTime("30 ოქტომბერი 2026 01:08"), at("2026-10-29T21:08:00Z"));
  assert.deepEqual(parseTbilisiDateTime(" 30  Oct,\n 2026   01:08 "), at("2026-10-29T21:08:00Z"));
  assert.deepEqual(parseTbilisiDateTime("2026-10-30 01:08:09"), at("2026-10-29T21:08:09Z"));
  assert.deepEqual(parseTbilisiDateTime("30.10.2026 01:08"), at("2026-10-29T21:08:00Z"));
  // Year and day boundaries fall at 04:00 Tbilisi; summer is still +4.
  assert.deepEqual(parseTbilisiDateTime("1 Jan, 2027 03:59"), at("2026-12-31T23:59:00Z"));
  assert.deepEqual(parseTbilisiDateTime("1 Jan, 2027 04:00"), at("2027-01-01T00:00:00Z"));
  assert.deepEqual(parseTbilisiDateTime("1 იანვარი 2027 00:00"), at("2026-12-31T20:00:00Z"));
  assert.deepEqual(parseTbilisiDateTime("30 Jun, 2026 12:00"), at("2026-06-30T08:00:00Z"));
  assert.deepEqual(parseTbilisiDateTime("29 Feb, 2028 12:00"), at("2028-02-29T08:00:00Z"));

  const georgian = ["იანვარი", "თებერვალი", "მარტი", "აპრილი", "მაისი", "ივნისი", "ივლისი", "აგვისტო", "სექტემბერი", "ოქტომბერი", "ნოემბერი", "დეკემბერი"];
  georgian.forEach((month, i) => assert.deepEqual(parseTbilisiDateTime(`15 ${month} 2026 04:30`), new Date(Date.UTC(2026, i, 15, 0, 30)), month));
  const english = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  english.forEach((month, i) => assert.deepEqual(parseTbilisiDateTime(`15 ${month}, 2026 04:30`), new Date(Date.UTC(2026, i, 15, 0, 30)), month));

  for (const bad of [
    "29 Feb, 2026 12:00",
    "31 Apr, 2026 10:00",
    "0 Oct, 2026 10:00",
    "30 Oct, 2026 24:00",
    "30 Oct, 2026 23:60",
    "30 Oct, 2026",
    "30 Okt, 2026 01:08",
    "30 constructor 2026 01:08",
    "30 Oct, 2026 01:08 · TNLU Security",
    "",
  ]) {
    assert.equal(parseTbilisiDateTime(bad), null, bad);
  }
});

// ─── add-order page ─────────────────────────────────────────────────────────────────────────

test("parseAddOrderPage reads csrf, company, debt flag, products, cities and shipping types", () => {
  const page = parseAddOrderPage(ADD_ORDER);
  assert.equal(page.csrf, CSRF);
  assert.equal(page.companyId, "179");
  assert.equal(page.debtBlocked, false);
  assert.deepEqual(page.products, [{ cabinetId: "2611", number: "2026102411543800", name: "HD Outdoor & Solar Smart Security Camera", qty: 8 }]);
  assert.equal(page.cities.length, 101);
  assert.deepEqual(page.cities[0], { id: "89", name: "აბაშა" });
  assert.deepEqual(page.cities.find((c) => c.id === "25"), { id: "25", name: "თბილისი" });
  assert.deepEqual(page.cities.at(-1), { id: "94", name: "ცაგერი" });
  assert.equal(new Set(page.cities.map((c) => c.id)).size, 101);
  assert.deepEqual(page.shippingTypes, [
    { id: "1", name: "სტანდარტული" },
    { id: "2", name: "სწრაფი" },
    { id: "3", name: "იმავე დღეს" },
    { id: "4", name: "საწყობიდან გატანა" },
  ]);
  assert.deepEqual([...page.formFields].sort(), [...SUBMIT_ORDER_FIELDS].sort());

  assert.equal(parseAddOrderPage(edit(ADD_ORDER, "const DEBT_BLOCKED = false;", "const DEBT_BLOCKED = true;")).debtBlocked, true);
});

test("parseAddOrderPage refuses a page whose csrf, constants, lists or form fields changed", () => {
  const otherToken = `const csrf = "${"d4".repeat(32)}"`;
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, /const csrf = "(?:c5)+"/, otherToken)), "add-order");
  assert.throws(() => parseAddOrderPage(edit(ADD_ORDER, /const csrf = "(?:c5)+"/, otherToken)), /csrf field and the page script disagree/);
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, "</body>", `<script>const csrf = "${CSRF}";</script></body>`)), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, 'name="csrf"', 'name="csrf_old"')), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, "const DEBT_BLOCKED = false;", "")), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, "const COMPANY_ID = 179;", "")), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, 'id="product-select"', 'id="product-picker"')), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, 'name="comment"', 'name="note"')), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, 'value="submit_order"', 'value="save_draft"')), "add-order");
  throwsLayout(() => parseAddOrderPage(edit(ADD_ORDER, 'data-qty="8"', 'data-qty="many"')), "add-order");
  throwsLayout(() => parseAddOrderPage(LOGIN), "add-order");
  throwsLayout(() => parseAddOrderPage(DASHBOARD), "add-order");
});

// ─── AJAX replies ───────────────────────────────────────────────────────────────────────────

test("parseCartReply: only an explicit empty cart list is empty", () => {
  assert.deepEqual(parseCartReply('{"cart":[]}'), { kind: "empty" });
  assert.deepEqual(
    parseCartReply('{"cart":[{"product_id":2611,"name":"HD Outdoor & Solar Smart Security Camera","number":"2026102411543800","qty":"1","available":"8"}]}'),
    { kind: "rows", rows: [{ cabinetId: "2611", number: "2026102411543800", name: "HD Outdoor & Solar Smart Security Camera", qty: 1, available: 8 }] },
  );
  assert.deepEqual(parseCartReply('{"success":true,"cart":[{"product_id":"7","name":"x","number":2026102411543800,"qty":2,"available":true}]}'), {
    kind: "rows",
    rows: [{ cabinetId: "7", number: "2026102411543800", name: "x", qty: 2, available: true }],
  });

  for (const bad of [
    '{"error":"csrf"}',
    '{"cart":null}',
    '{"cart":{}}',
    '{"success":false,"cart":[]}',
    '{"error":"Session expired","cart":[]}',
    "[]",
    "",
    LOGIN,
    '{"cart":[{"product_id":"x","number":"1","qty":1}]}',
    '{"cart":[{"product_id":1,"number":"","qty":1}]}',
    '{"cart":[{"product_id":1,"number":"1","qty":0}]}',
    '{"cart":[{"product_id":1,"number":90071992547409930,"qty":1}]}',
    '{"cart":[{"product_id":1,"number":"1","qty":1},{"product_id":1,"number":"1","qty":2}]}',
  ]) {
    throwsLayout(() => parseCartReply(bad), "cart");
  }
});

test("parseAjaxReply reads the usual JSON shapes; an error always wins; non-objects throw", () => {
  const cases: [string, { ok: boolean; message: string | null }][] = [
    ['{"success":true}', { ok: true, message: null }],
    ['{"success":false,"message":" არასაკმარისი\\n მარაგი "}', { ok: false, message: "არასაკმარისი მარაგი" }],
    ['{"success":1}', { ok: true, message: null }],
    ['{"success":null}', { ok: false, message: null }],
    ['{"status":"success","message":"დაემატა"}', { ok: true, message: "დაემატა" }],
    ['{"status":"error"}', { ok: false, message: null }],
    ['{"status":"pending"}', { ok: false, message: null }],
    ['{"status":200}', { ok: true, message: null }],
    ['{"status":0}', { ok: false, message: null }],
    ['{"error":"no stock"}', { ok: false, message: "no stock" }],
    ['{"success":true,"error":"x"}', { ok: false, message: "x" }],
    ['{"errors":{"quantity":["too many"]}}', { ok: false, message: null }],
    ['{"error":"","success":true}', { ok: true, message: null }],
    // No flag at all: Westore's own page treats it as done (its .done() handlers read no flag).
    ['{"message":"დაემატა"}', { ok: true, message: "დაემატა" }],
    ['{"cart":[]}', { ok: true, message: null }],
  ];
  for (const [text, want] of cases) assert.deepEqual(parseAjaxReply(text), want, text);
  for (const bad of ["<html>500</html>", "", '"ok"', "true", "[]", "null"]) throwsLayout(() => parseAjaxReply(bad), "ajax");
});

// ─── submit reply ───────────────────────────────────────────────────────────────────────────

const echoed = (html: string) =>
  edit(edit(html, /(name="fullname"\s+id="fullname"\s+value=")(")/, `$1${CUSTOMER.fullname}$2`), /(name="phone"\s+id="phone"\s+value=")(")/, `$1${CUSTOMER.phone}$2`);
const submit = (body: string, status = 200, location: string | null = null) => classifySubmitReply({ status, location, body }, CUSTOMER);

test("classifySubmitReply: redirects carry an id hint only from a view-order link; a login bounce is login", () => {
  assert.deepEqual(submit("", NO_SESSION.status, NO_SESSION.location), { kind: "login" });
  assert.deepEqual(submit("", LOGIN_REDIRECT.status, LOGIN_REDIRECT.location), { kind: "redirect", location: "/platform/dashboard.php", idHint: null });
  assert.deepEqual(submit("", 302, "view-order.php?id=18300"), { kind: "redirect", location: "view-order.php?id=18300", idHint: "18300" });
  assert.deepEqual(submit("", 303, "/platform/view-order.php?lang=ge&id=18300#top"), {
    kind: "redirect",
    location: "/platform/view-order.php?lang=ge&id=18300#top",
    idHint: "18300",
  });
  assert.equal((submit("", 302, "view-order.php?id=18300x") as { idHint: string | null }).idHint, null);
  assert.equal((submit("", 302, "edit-order.php?id=18300") as { idHint: string | null }).idHint, null);
  assert.deepEqual(submit("", 302, "https://westore.ge/login.php?next=add-order"), { kind: "login" });
  assert.deepEqual(submit(LOGIN), { kind: "login" });
});

test("classifySubmitReply: the untouched add-order page is never a form error", () => {
  assert.equal(submit(ADD_ORDER).kind, "other");
  assert.deepEqual(submit(echoed(ADD_ORDER)), { kind: "form_echo_no_error" });
  // The page's own Swal calls (TEXT.debt in an 'error' popup, a literal 'warning' confirm) are not
  // errors, and neither is a success popup or alert.
  const success = edit(ADD_ORDER, "</body>", "<script>Swal.fire({icon:'success', title:'შეკვეთა დამატებულია'});</script></body>");
  assert.equal(submit(success).kind, "other");
  const successAlert = edit(echoed(ADD_ORDER), '<div class="wizard-nav">', '<div class="alert alert-success">შეკვეთა დამატებულია</div><div class="wizard-nav">');
  assert.deepEqual(submit(successAlert), { kind: "form_echo_no_error" });
  // Westore's standing notices are alert-warning (invoices.php has one); a notice is not a refusal.
  const notice = edit(echoed(ADD_ORDER), '<div class="wizard-nav">', '<div class="alert alert-warning mt-3 mb-0">გადახდის დანიშნულებაში ჩაწერეთ ინვოისის ნომერი</div><div class="wizard-nav">');
  assert.deepEqual(submit(notice), { kind: "form_echo_no_error" });
  assert.ok(!fingerprint(INVOICES).markers.includes("error-alert"));
});

test("classifySubmitReply: Westore's validation message on the re-rendered form is a form error", () => {
  const alert = edit(echoed(ADD_ORDER), '<div class="wizard-nav">', '<div class="alert alert-danger">\n  მიუთითეთ <b>ქალაქი</b>\n</div><div class="wizard-nav">');
  assert.deepEqual(submit(alert), { kind: "form_error", message: "მიუთითეთ ქალაქი" });

  const swal = edit(
    echoed(ADD_ORDER),
    "</body>",
    `<script>document.addEventListener('DOMContentLoaded', function () { Swal.fire({ icon: 'error', title: "\\u10e5\\u10d0\\u10da\\u10d0\\u10e5\\u10d8 \\u10d0\\u10e0\\u10d0\\u10e1\\u10ec\\u10dd\\u10e0\\u10d8\\u10d0" }); });</script></body>`,
  );
  assert.deepEqual(submit(swal), { kind: "form_error", message: "ქალაქი არასწორია" });

  // An error without our values echoed is still Westore refusing the post.
  const bare = edit(ADD_ORDER, '<div class="wizard-nav">', '<div class="invalid-feedback">შეკვეთის შექმნა შეზღუდულია დავალიანების გამო.</div><div class="wizard-nav">');
  assert.deepEqual(submit(bare), { kind: "form_error", message: "შეკვეთის შექმნა შეზღუდულია დავალიანების გამო." });
});

test("classifySubmitReply: JSON replies and anything else", () => {
  assert.deepEqual(submit('{"success":true,"redirect":"view-order.php?id=18300"}'), { kind: "json", ok: true, message: null, idHint: "18300" });
  assert.deepEqual(submit('{"success":false,"message":"არასაკმარისი მარაგი"}'), { kind: "json", ok: false, message: "არასაკმარისი მარაგი", idHint: null });
  assert.deepEqual(submit('{"success":true,"id":18300}'), { kind: "json", ok: true, message: null, idHint: null });

  const other = submit("", 500);
  assert.deepEqual(other, { kind: "other", status: 500, fp: { bytes: 0, title: null, markers: [] } });
  assert.equal(submit("[1,2]").kind, "other");
  assert.equal(submit("{broken").kind, "other");
  assert.equal(submit(DASHBOARD).kind, "other");
  assert.equal(submit("", 302).kind, "other");
  assertNoSecrets(JSON.stringify(submit(DASHBOARD)));
});

// ─── orders list ────────────────────────────────────────────────────────────────────────────

const ROW_18224 = {
  westoreOrderId: "18224",
  createdAt: new Date("2026-10-29T21:08:00Z"),
  cityName: "ბათუმი",
  statusLabel: "ახალი",
  statusId: 1,
  deliveryType: "სტანდარტული",
  recipient: "ტესტ მომხმარებელი",
  phoneDigits: "555000001",
  codGel: 250,
  source: "Manual • Westore Dashboard",
};

test("parseOrdersList reads #18224, the finance header and the status filter", () => {
  const page = parseOrdersList(DASHBOARD);
  assert.deepEqual(page.result, { kind: "rows", rows: [ROW_18224] });
  assert.deepEqual(page.header, { warehouseDebtGel: 11.89, transportDebtGel: 0, monthCodGel: 0, monthNetGel: 0 });
  assert.equal(page.totalFound, 1);
  // view-order pages map labels with the built-in table; it must match what the live select lists.
  assert.deepEqual(page.statusOptions, CABINET_STATUS_OPTIONS);

  assert.deepEqual(parseOrdersList(DASHBOARD_Q_ID).result, { kind: "rows", rows: [ROW_18224] });
  // More found than listed: the rest is on later pages, which the caller must see.
  assert.equal(parseOrdersList(edit(DASHBOARD, /ნაპოვნია:\s*1/, "ნაპოვნია: 1 234")).totalFound, 1234);
});

test("parseOrdersList: the explicit empty state (and only it) is empty", () => {
  const page = parseOrdersList(DASHBOARD_EMPTY);
  assert.deepEqual(page.result, { kind: "empty" });
  assert.equal(page.totalFound, 0);
  assert.equal(page.header?.warehouseDebtGel, 11.89);

  throwsLayout(() => parseOrdersList(edit(DASHBOARD_EMPTY, /ნაპოვნია:\s*0/, "ნაპოვნია: 1")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD_EMPTY, "თქვენს მიერ მითითებული პარამეტრებით ვერ მოიძებნა", "დროებითი შეცდომა")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /<tbody>[\s\S]*?<\/tbody>/, "<tbody></tbody>")), "dashboard");
});

test("parseOrdersList refuses a changed or wrong page instead of reading no orders from it", () => {
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /<table[\s\S]*?<\/table>/, "")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /<select\s+name="status"[\s\S]*?<\/select>/, "")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /ნაპოვნია:\s*1/, "")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /ნაპოვნია:\s*1/, "ნაპოვნია: 0")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /(<th class="text-end">\s*)COD(\s*<\/th>)/, "$1Amount$2")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /#18224\s*<\/a>/, "#18225</a>")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, "555000001", "555***001")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, "250.00 ₾", "two hundred ₾")), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, "30 Oct, 2026", "30 Okt, 2026")), "dashboard");
  throwsLayout(() => parseOrdersList(LOGIN), "dashboard");
  throwsLayout(() => parseOrdersList(INVOICES), "dashboard");
  throwsLayout(() => parseOrdersList(VIEW_ORDER), "dashboard");
  throwsLayout(() => parseOrdersList(STATS), "dashboard");
});

test("parseOrdersList: an unlisted status label keeps its text with no id; the header never blocks rows", () => {
  const relabelled = parseOrdersList(edit(DASHBOARD, /(badge-soft-primary">\s*)ახალი/, "$1კურიერთან")).result;
  assert.equal(relabelled.kind, "rows");
  assert.deepEqual(relabelled.kind === "rows" && [relabelled.rows[0].statusLabel, relabelled.rows[0].statusId], ["კურიერთან", null]);

  const noHeader = parseOrdersList(DASHBOARD.replaceAll("stat-card", "x-card"));
  assert.equal(noHeader.header, null);
  assert.deepEqual(noHeader.result, { kind: "rows", rows: [ROW_18224] });

  const garbled = parseOrdersList(edit(DASHBOARD, "11.89 ₾", "11,890 ₾"));
  assert.deepEqual(garbled.header, { warehouseDebtGel: null, transportDebtGel: 0, monthCodGel: 0, monthNetGel: 0 });
});

/** Edits only the status filter: its option values repeat in the page's other selects. */
function editStatusSelect(html: string, change: (select: string) => string): string {
  const select = /<select\s+name="status"[\s\S]*?<\/select>/.exec(html)?.[0];
  assert.ok(select, "the fixture has a status filter");
  const changed = change(select);
  assert.notEqual(changed, select, "status filter edit did not apply");
  return html.replace(select, () => changed);
}

test("the parser's status table and statusMap's are one table, id for id", () => {
  assert.deepEqual(
    CABINET_STATUS_OPTIONS.map((o) => [o.id, o.label]),
    Object.entries(WESTORE_STATUSES).map(([id, s]) => [Number(id), s.label]),
  );
});

test("parseOrdersList refuses a status filter whose known ids and labels no longer agree", () => {
  // Swapped ids would read a new order (ახალი) as 6, and the sync delivers on 6.
  const swapped = editStatusSelect(DASHBOARD, (s) => s.replace('value="1"', 'value="X"').replace('value="6"', 'value="1"').replace('value="X"', 'value="6"'));
  throwsLayout(() => parseOrdersList(swapped), "dashboard");
  throwsLayout(() => parseOrdersList(editStatusSelect(DASHBOARD, (s) => s.replace(/(value="3"\s*>\s*)გაუქმებული/, "$1გაუქმდა"))), "dashboard");

  // A status Westore adds later, under a new id and a new label, is read; statusMap maps it to nothing.
  const added = editStatusSelect(edit(DASHBOARD, /(badge-soft-primary">\s*)ახალი/, "$1კურიერთან"), (s) =>
    s.replace("</select>", '<option value="9">კურიერთან</option></select>'),
  );
  const page = parseOrdersList(added);
  assert.deepEqual(page.statusOptions.at(-1), { id: 9, label: "კურიერთან" });
  assert.equal(page.result.kind === "rows" && page.result.rows[0].statusId, 9);
});

test("parseOrdersList refuses a recipient cell whose phone it can't find, rather than reading no phone", () => {
  // A renamed phone element would read as "", and the duplicate guard would pass over that customer's orders.
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, 'class="mini-info mono"', 'class="small-info mono"')), "dashboard");
  throwsLayout(() => parseOrdersList(edit(DASHBOARD, /<div class="fw-bold">\s*ტესტ მომხმარებელი\s*<\/div>/, "<div>ტესტ მომხმარებელი</div>")), "dashboard");
  // Only the name and nothing else (a partner pickup has no phone): a row without a phone.
  const nameOnly = parseOrdersList(edit(DASHBOARD, /<div class="mini-info mono">\s*555000001\s*<\/div>/, "")).result;
  assert.deepEqual(nameOnly.kind === "rows" && [nameOnly.rows[0].recipient, nameOnly.rows[0].phoneDigits], ["ტესტ მომხმარებელი", ""]);
});

// ─── one order ──────────────────────────────────────────────────────────────────────────────

test("parseOrderView reads #18224 in full, including the creation event", () => {
  assert.deepEqual(parseOrderView(VIEW_ORDER, "18224"), {
    westoreOrderId: "18224",
    statusLabel: "ახალი",
    statusId: 1,
    history: [{ label: "შეკვეთა შეიქმნა", statusId: null, at: new Date("2026-10-29T21:08:00Z") }],
    deliveryTariffGel: 0,
    trackingNumber: null,
    paymentMethod: "ნაღდი ანგარიშსწორება",
    items: [{ name: "HD Outdoor & Solar Smart Security Camera", number: "2026102411543800", qty: 1 }],
    comment: null,
    codGel: 250,
    recipient: "ტესტ მომხმარებელი",
    phoneDigits: "555000001",
    cityName: "ბათუმი",
    address: "ტესტის ქ. 1, სადარბაზო 2",
  });
});

test("parseOrderView only accepts the exact order it was asked for", () => {
  throwsLayout(() => parseOrderView(VIEW_ORDER, "18225"), "view-order");
  throwsLayout(() => parseOrderView(VIEW_ORDER, "1822"), "view-order");
  throwsLayout(() => parseOrderView(VIEW_ORDER, "182240"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, "<title>Westore.ge - შეკვეთა #18224</title>", "<title>Westore.ge - შეკვეთა #18225</title>"), "18224"), "view-order");
  // The dashboard carries both "#18224" and view-order.php?id=18224, and is still not that order's page.
  throwsLayout(() => parseOrderView(DASHBOARD, "18224"), "view-order");
  throwsLayout(() => parseOrderView(LOGIN, "18224"), "view-order");
  assert.throws(() => parseOrderView(VIEW_ORDER, "#18224"), /not a Westore order id/);
});

test("parseOrderView: the comment with TNLU's marker, a tracking number, and a completed history", () => {
  const withComment = edit(VIEW_ORDER, '<div class="text-muted">კომენტარი არ არის მითითებული.</div>', "<div>TNLU #151 · ადგილი: ხულო<br>დარეკეთ წინასწარ</div>");
  assert.equal(parseOrderView(withComment, "18224").comment, "TNLU #151 · ადგილი: ხულო დარეკეთ წინასწარ");
  const noPeriod = edit(VIEW_ORDER, "კომენტარი არ არის მითითებული.</div>", "კომენტარი არ არის მითითებული</div>");
  assert.equal(parseOrderView(noPeriod, "18224").comment, null);

  assert.equal(parseOrderView(edit(VIEW_ORDER, '<span class="mono">-</span>', '<span class="mono">WS-778812</span>'), "18224").trackingNumber, "WS-778812");

  const completedSlide =
    '<div class="swiper-slide"><div class="card pt-2 border-0 item-box text-center"><div class="timeline-content p-3 rounded">' +
    '<p class="fw-medium mb-0">დასრულებული</p></div><div class="time"><span class="badge badge-soft-secondary">31 ოქტომბერი 2026 15:42</span></div></div></div>';
  const completed = edit(
    edit(VIEW_ORDER, /(<div class="info-label">სტატუსი<\/div>\s*<div class="info-value">\s*<span class="badge badge-soft-primary">\s*)ახალი/, "$1დასრულებული"),
    /(<div class="swiper-wrapper">[\s\S]*?<\/div>\s*<\/div>\s*<\/div>\s*<\/div>)/,
    `$1${completedSlide}`,
  );
  const detail = parseOrderView(completed, "18224");
  assert.deepEqual([detail.statusLabel, detail.statusId], ["დასრულებული", 6]);
  assert.deepEqual(detail.history, [
    { label: "შეკვეთა შეიქმნა", statusId: null, at: new Date("2026-10-29T21:08:00Z") },
    { label: "დასრულებული", statusId: 6, at: new Date("2026-10-31T11:42:00Z") },
  ]);
});

test("parseOrderView refuses a page missing the parts that decide a link or a status", () => {
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, "კომენტარი / შენიშვნა", "შენიშვნები"), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, "horizontal-timeline", "x-timeline"), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, '<div class="info-label">სტატუსი</div>', '<div class="info-label">მდგომარეობა</div>'), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, /(badge-soft-secondary">\s*)30 ოქტომბერი 2026 01:08/, "$1ოქტომბერი"), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, '<th style="width:180px">კოდი</th>', '<th style="width:180px">SKU</th>'), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, '<div class="mono">555000001</div>', '<div class="mono">555***001</div>'), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, /(COD თანხა<\/div>\s*<div class="info-value text-danger">\s*)250\.00 ₾/, "$1ორასი"), "18224"), "view-order");
  // "No comment" only from the page's own words: an empty card, or a comment it can't see, is no answer.
  const noComment = '<div class="text-muted">კომენტარი არ არის მითითებული.</div>';
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, noComment, ""), "18224"), "view-order");
  throwsLayout(() => parseOrderView(edit(VIEW_ORDER, noComment, '<input class="form-control" value="TNLU #151" readonly>'), "18224"), "view-order");
});

// ─── finance and stock ──────────────────────────────────────────────────────────────────────

test("parseStats reads the period's COD, commission, payout, delivery cost and status split", () => {
  assert.deepEqual(parseStats(STATS), {
    from: "2026-10-01",
    to: "2026-10-30",
    totalOrders: 1,
    completedOrders: 0,
    codGel: 0,
    commissionPct: 3,
    commissionGel: 0,
    payoutGel: 0,
    deliveryCostGel: 0,
    statusSplit: { completed: 0, returned: 0, cancelled: 0, other: 1 },
  });
});

test("parseStats reads each figure from its own section (the fixture is mostly zeros)", () => {
  let html = edit(STATS, /(სულ COD<\/div>\s*<div class="mini-value">)0\.00 ₾/, "$11 234,50 ₾");
  html = edit(html, /(სხვა სტატუსები<\/div>\s*<div class="mini-value">)1/, "$17");
  html = edit(html, "Westore საკომისიო 3%", "Westore საკომისიო 2.5%");
  html = edit(html, /(მიწოდების ღირებულება<\/div>\s*<div class="mini-value">)0\.00 ₾/, "$112.40 ₾");
  html = edit(html, /(<div class="kpi-title">დასრულებული<\/div>\s*<div class="kpi-value">)0/, "$15");
  const stats = parseStats(html);
  assert.deepEqual(
    [stats.codGel, stats.statusSplit.other, stats.commissionPct, stats.deliveryCostGel, stats.completedOrders, stats.statusSplit.completed],
    [1234.5, 7, 2.5, 12.4, 5, 0],
  );
});

test("parseStats refuses a page with a figure missing", () => {
  throwsLayout(() => parseStats(edit(STATS, /(<div class="kpi-title">)სულ შეკვეთები/, "$1ყველა")), "stats");
  throwsLayout(() => parseStats(edit(STATS, "status-list", "x-list")), "stats");
  throwsLayout(() => parseStats(edit(STATS, "Westore საკომისიო 3%", "Westore საკომისიო")), "stats");
  throwsLayout(() => parseStats(edit(STATS, 'value="2026-10-01"', 'value=""')), "stats");
  throwsLayout(() => parseStats(edit(STATS, /(სულ COD<\/div>\s*<div class="mini-value">)0\.00 ₾/, "$1—")), "stats");
  throwsLayout(() => parseStats(DASHBOARD), "stats");
  throwsLayout(() => parseStats(LOGIN), "stats");
});

test("parseStorage reads stock per product, cross-checked with the page's product count", () => {
  assert.deepEqual(parseStorage(STORAGE), {
    kind: "rows",
    rows: [{ name: "HD Outdoor & Solar Smart Security Camera", number: "2026102411543800", qty: 8 }],
  });
  const none = edit(
    edit(STORAGE, /<tbody>[\s\S]*?<\/tbody>/, "<tbody></tbody>"),
    /(პროდუქტების რაოდენობა\s*<\/div>\s*<div class="stat-value">\s*)1/,
    "$10",
  );
  assert.deepEqual(parseStorage(none), { kind: "empty" });

  throwsLayout(() => parseStorage(edit(STORAGE, /(პროდუქტების რაოდენობა\s*<\/div>\s*<div class="stat-value">\s*)1/, "$12")), "storage");
  throwsLayout(() => parseStorage(edit(STORAGE, /<tbody>[\s\S]*?<\/tbody>/, "<tbody></tbody>")), "storage");
  throwsLayout(() => parseStorage(edit(STORAGE, 'id="stockTable"', 'id="inventory"')), "storage");
  throwsLayout(() => parseStorage(edit(STORAGE, /(qty-ok\s*"\s*>\s*)8/, "$1რვა")), "storage");
  throwsLayout(() => parseStorage(DASHBOARD), "storage");
});
