// A one-off look at the Westore merchant cabinet, run by hand on the droplet (the only machine
// with WESTORE_CABINET=1 and the owner's login), at a quiet time and with the owner's OK. It
// answers what the parsers and the send flow still assume, and prints a short report:
//
//   - each page the app reads (orders list, one order, add-order, stats, storage): its
//     fingerprint (size, title, landmarks — never content) and whether TNLU's parser reads it;
//   - the list's time zone (its time vs the order page's creation time), phone masking, what
//     `q=<id>` finds, the add-order form's fields against what a send posts;
//   - with --cart-roundtrip: add ONE unit to the cart, read it, read it from a second fresh
//     session (is the cart the account's or the session's? does a second login end the first?),
//     then remove exactly that line. submit_order is never sent: no order is created.
//
// Nothing personal is printed: no names, phones, addresses or comments (only whether a comment
// carries a TNLU marker), and never the password, cookies or csrf.
//
// Usage (on the droplet, in the app's directory):
//   WESTORE_CABINET=1 npx tsx scripts/westore-probe.ts [--order <westoreId>] [--cart-roundtrip [--product <number>]]
import "dotenv/config";
import { prisma } from "../src/lib/db";
import { readCabinetCredentials, readWestoreAccount } from "../src/lib/westore/account";
import { addToCart, getCart, loadAddOrderPage, removeFromCart } from "../src/lib/westore/cabinet/actions";
import { fingerprint } from "../src/lib/westore/cabinet/html";
import {
  ADD_ORDER_PATH,
  DASHBOARD_PATH,
  STATS_PATH,
  STORAGE_PATH,
  VIEW_ORDER_PATH,
  cabinetEnabled,
  isCabinetError,
  sanitize,
} from "../src/lib/westore/cabinet/http";
import {
  CABINET_STATUS_OPTIONS,
  SUBMIT_ORDER_FIELDS,
  parseAddOrderPage,
  parseOrderView,
  parseOrdersList,
  parseStats,
  parseStorage,
  type CartLine,
  type Parsed,
  type WestoreOrderRow,
} from "../src/lib/westore/cabinet/parse";
import { WestoreCabinet, withCabinet } from "../src/lib/westore/cabinet/session";
import { markersIn } from "../src/lib/westore/core/matching";

const args = process.argv.slice(2);
const argValue = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? (args[at + 1] ?? null) : null;
};
const ORDER_ID = argValue("--order");
const CART_ROUNDTRIP = args.includes("--cart-roundtrip");
const PRODUCT_NUMBER = argValue("--product");

const out = (line = "") => console.log(line);

/** Fixed wording and sanitized text only: layout errors carry a fingerprint, cabinet errors are pre-sanitized. */
function describe(err: unknown): string {
  if (err instanceof Error && (err.name === "CabinetLayoutError" || isCabinetError(err))) return err.message;
  return err instanceof Error ? sanitize(`${err.name}: ${err.message}`) : "non-error thrown";
}

function langOf(html: string): string | null {
  return /<html\b[^>]*\blang\s*=\s*["']([^"']*)["']/i.exec(html)?.[1] ?? null;
}

/** GET one page, print its fingerprint, then what TNLU's parser makes of it. */
async function probePage(name: string, load: () => Promise<string>, summarize: (html: string) => string[]): Promise<string | null> {
  let html: string;
  try {
    html = await load();
  } catch (err) {
    out(`✗ ${name}: ${describe(err)}`);
    return null;
  }
  const fp = fingerprint(html);
  out(`• ${name}: ${fp.bytes} bytes, title ${JSON.stringify(fp.title)}, lang ${langOf(html) ?? "?"}, landmarks [${fp.markers.join(", ")}]`);
  try {
    for (const line of summarize(html)) out(`    ${line}`);
  } catch (err) {
    out(`    ✗ TNLU's parser refuses it: ${describe(err)}`);
  }
  return html;
}

function describeCart(cart: Parsed<CartLine>): string {
  if (cart.kind === "empty") return "empty";
  return `${cart.rows.length} line(s): ${cart.rows.map((r) => `${r.cabinetId}×${r.qty}`).join(", ")}`;
}

const minutesApart = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / 60_000);

async function main() {
  if (!cabinetEnabled()) {
    out('WESTORE_CABINET is not "1": this machine may not talk to the Westore cabinet. Run it on the droplet:');
    out("  WESTORE_CABINET=1 npx tsx scripts/westore-probe.ts [--order <westoreId>] [--cart-roundtrip]");
    process.exitCode = 1;
    return;
  }
  const account = await readWestoreAccount();
  const credentials = await readCabinetCredentials();
  if (!account || !credentials) {
    out("Westore isn't connected in this database (Settings → Westore). Nothing to probe.");
    process.exitCode = 1;
    return;
  }
  // Our login may end the app's session; a send caught mid-cart or mid-submit would be cut off.
  const sending = await prisma.westoreShipment.count({ where: { state: "sending" } });
  if (sending > 0) {
    out(`${sending} order(s) are being sent to Westore right now. Run the probe again in a minute.`);
    process.exitCode = 1;
    return;
  }

  out(`Westore cabinet probe — read-only${CART_ROUNDTRIP ? ", plus one cart round-trip (no order is submitted)" : ""}`);
  out("Note: this logs in as a separate session; if Westore allows one session per account, the app's next request logs in again.");
  out();

  await withCabinet(async (a) => {
    // ── the orders list ──
    let listed: WestoreOrderRow | null = null;
    await probePage("dashboard.php (orders list)", () => a.get(DASHBOARD_PATH, { per_page: 25 }), (html) => {
      const page = parseOrdersList(html);
      const rows = page.result.kind === "rows" ? page.result.rows : [];
      const known = CABINET_STATUS_OPTIONS.map((o) => `${o.id}:${o.label}`).join("|");
      const shown = page.statusOptions.map((o) => `${o.id}:${o.label}`).join("|");
      listed = (ORDER_ID ? rows.find((r) => r.westoreOrderId === ORDER_ID) : rows[0]) ?? null;
      const header = page.header;
      return [
        `${rows.length} row(s) listed, ${page.totalFound} found${rows.length < page.totalFound ? " (more on later pages)" : ""}; phones are unmasked (the parser refuses masked ones)`,
        `status filter ${shown === known ? "matches the 8 known statuses" : `DIFFERS from the known one: ${page.statusOptions.map((o) => `${o.id}:${o.label}`).join(", ")}`}`,
        `header: ${header ? Object.entries(header).map(([k, v]) => `${k} ${v === null ? "unreadable" : v}`).join(", ") : "unreadable"}`,
        listed ? `order #${listed.westoreOrderId}: listed at ${listed.createdAt.toISOString()} (read as Tbilisi time), status ${listed.statusId ?? "?"}` : "no order to look at further",
      ];
    });

    const orderId = ORDER_ID ?? (listed as WestoreOrderRow | null)?.westoreOrderId ?? null;
    if (orderId && /^\d+$/.test(orderId)) {
      await probePage(`dashboard.php?q=${orderId} (search by id)`, () => a.get(DASHBOARD_PATH, { q: orderId, per_page: 25 }), (html) => {
        const page = parseOrdersList(html);
        const rows = page.result.kind === "rows" ? page.result.rows : [];
        const exact = rows.find((r) => r.westoreOrderId === orderId);
        return [`${rows.length} row(s); the exact id is ${exact ? "among them" : "NOT among them"}${rows.length > 1 ? " (q also matches other text)" : ""}`];
      });

      // ── one order ──
      await probePage(`view-order.php?id=${orderId}`, () => a.get(VIEW_ORDER_PATH, { id: orderId }), (html) => {
        const order = parseOrderView(html, orderId);
        const first = order.history[0];
        const listedRow = listed as WestoreOrderRow | null;
        const lines = [
          `status: ${order.statusLabel} (id ${order.statusId ?? "unknown"})`,
          `timeline: ${order.history.map((h) => `${h.label} @ ${h.at.toISOString()}`).join(" → ")}`,
          `comment: ${order.comment === null ? "none" : `present, ${markersIn(order.comment).length ? `TNLU marker(s) ${markersIn(order.comment).join(", ")}` : "no TNLU marker"}`}`,
          `tariff: ${order.deliveryTariffGel ?? "—"}, tracking: ${order.trackingNumber ? "present" : "none"}, payment: ${order.paymentMethod ?? "—"}, ${order.items.length} item line(s)`,
        ];
        if (listedRow && listedRow.westoreOrderId === orderId && first) {
          const apart = minutesApart(first.at, listedRow.createdAt);
          lines.push(
            apart === 0
              ? "time zone: the list's time and the order page's creation time agree (both read as Tbilisi time)"
              : `time zone: the list and the order page DISAGREE by ${apart} min — check which one is Tbilisi time`,
          );
        }
        return lines;
      });
    }

    // ── the add-order form (a GET: nothing is posted) ──
    await probePage("add-order.php (order form)", () => a.get(ADD_ORDER_PATH), (html) => {
      const page = parseAddOrderPage(html);
      const missing = SUBMIT_ORDER_FIELDS.filter((f) => !page.formFields.includes(f));
      const extra = page.formFields.filter((f) => !(SUBMIT_ORDER_FIELDS as readonly string[]).includes(f));
      return [
        `company ${page.companyId} — ${page.companyId === String(account.westoreId) ? "matches" : `DOES NOT match the stored Westore id ${account.westoreId}`}; ${page.debtBlocked ? "DEBT-BLOCKED (new orders refused)" : "not debt-blocked"}`,
        `${page.products.length} product(s): ${page.products.map((p) => `${p.number}×${p.qty}`).join(", ") || "none"}`,
        `${page.cities.length} cities, shipping types ${page.shippingTypes.map((t) => t.id).join("/") || "?"}`,
        `form fields: ${missing.length || extra.length ? `missing [${missing.join(", ")}], extra [${extra.join(", ")}]` : "exactly what a send posts"}`,
      ];
    });

    // ── finance and stock ──
    await probePage("stats.php (this month)", () => a.get(STATS_PATH), (html) => {
      const s = parseStats(html);
      return [
        `period ${s.from} … ${s.to}: ${s.totalOrders} orders, ${s.completedOrders} completed; COD ${s.codGel}, commission ${s.commissionPct}% = ${s.commissionGel}, payout ${s.payoutGel}, delivery ${s.deliveryCostGel}`,
      ];
    });
    await probePage("storage.php (stock)", () => a.get(STORAGE_PATH), (html) => {
      const stock = parseStorage(html);
      return [stock.kind === "empty" ? "no products in stock" : stock.rows.map((r) => `${r.number}×${r.qty}`).join(", ")];
    });

    if (CART_ROUNDTRIP) {
      out();
      await cartRoundTrip(a, credentials);
    }
  });

  out();
  out("Nothing was submitted to Westore; no order was created.");
}

/** Removes exactly our one unit, through whichever session still works. */
async function removeOurLine(c: WestoreCabinet, csrf: string | null, cabinetId: string): Promise<string> {
  const page = csrf ? { csrf } : await loadAddOrderPage(c);
  const cart = await getCart(c, page.csrf);
  const line = cart.kind === "rows" ? cart.rows.find((r) => r.cabinetId === cabinetId) : undefined;
  if (!line) return "absent";
  // Someone added the same product meanwhile: removing the line would take theirs too.
  if (line.qty !== 1) return `left alone (the line now has ${line.qty} units — someone else added to it)`;
  const reply = await removeFromCart(c, page.csrf, cabinetId);
  const after = await getCart(c, page.csrf);
  const still = after.kind === "rows" && after.rows.some((r) => r.cabinetId === cabinetId);
  return still ? `NOT removed (${reply.ok ? "Westore said ok" : `Westore said: ${sanitize(reply.message ?? "no reason")}`})` : "removed";
}

async function cartRoundTrip(a: WestoreCabinet, credentials: { idnumber: string; password: string }) {
  out("Cart round-trip (session A adds 1 unit; a fresh session B reads the cart; A removes the unit):");
  const pageA = await loadAddOrderPage(a);
  const before = await getCart(a, pageA.csrf);
  if (before.kind !== "empty") {
    out(`  ✗ the cart already holds ${before.rows.length} line(s) — someone may be building an order in the cabinet. Nothing was touched.`);
    return;
  }
  const product = PRODUCT_NUMBER ? pageA.products.find((p) => p.number === PRODUCT_NUMBER) : pageA.products.find((p) => p.qty >= 1);
  if (!product) {
    out(`  ✗ ${PRODUCT_NUMBER ? `product ${PRODUCT_NUMBER} isn't on the order form` : "no product with stock to try with"}; nothing was touched.`);
    return;
  }
  out(`  product ${product.number} (cart id ${product.cabinetId}), ${product.qty} at Westore`);

  let inCart = false;
  let result = "not added";
  let b: WestoreCabinet | null = null;
  let csrfB: string | null = null;
  let bSees = false;
  let aAlive = true;
  try {
    const add = await addToCart(a, pageA.csrf, product.cabinetId, 1);
    out(`  add_to_cart: ${add.ok ? "ok" : "refused"}${add.message ? ` — "${sanitize(add.message)}"` : ""}`);
    // What the cart shows decides, not the reply.
    const afterAdd = await getCart(a, pageA.csrf);
    const ours = afterAdd.kind === "rows" ? afterAdd.rows.find((r) => r.cabinetId === product.cabinetId) : undefined;
    inCart = Boolean(ours);
    out(`  get_cart, session A: ${describeCart(afterAdd)}${ours ? ` (our line: qty ${ours.qty}, available ${String(ours.available)})` : ""}`);
    if (!inCart) return;

    try {
      b = new WestoreCabinet(credentials);
      const pageB = await loadAddOrderPage(b);
      csrfB = pageB.csrf;
      const cartB = await getCart(b, pageB.csrf);
      bSees = cartB.kind === "rows" && cartB.rows.some((r) => r.cabinetId === product.cabinetId);
      out(`  get_cart, fresh session B: ${describeCart(cartB)} → the cart is ${bSees ? "the ACCOUNT's (every session sees it)" : "the SESSION's"}`);
    } catch (err) {
      out(`  ✗ session B: ${describe(err)}`);
      b = null;
    }

    try {
      const again = await getCart(a, pageA.csrf);
      out(`  get_cart, session A again: ${describeCart(again)} → a second login did NOT end the first session`);
    } catch (err) {
      aAlive = false;
      out(`  get_cart, session A again: ${describe(err)}`);
      out(`    → ${isCabinetError(err, "session") ? "a second login ENDED the first session (one session per account)" : "unclear whether session A survived"}`);
    }
  } finally {
    if (inCart) {
      try {
        if (aAlive) result = await removeOurLine(a, pageA.csrf, product.cabinetId);
        else if (b && bSees) result = await removeOurLine(b, csrfB, product.cabinetId);
        // Session A is gone and B never saw the line: log A in again and look.
        else result = await removeOurLine(a, null, product.cabinetId);
      } catch (err) {
        result = `NOT removed: ${describe(err)}`;
      }
      out(`  remove_from_cart: ${result}`);
      if (result !== "removed" && result !== "absent") {
        out(`  ⚠ Remove product ${product.number} from the cart in the cabinet by hand before the next send.`);
      }
    }
  }
}

main()
  .catch((err) => {
    out(`✗ probe stopped: ${describe(err)}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
