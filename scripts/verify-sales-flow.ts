import "dotenv/config";
import { prisma } from "../src/lib/db";
import { setStockCount } from "../src/lib/sales/stock";
import { recordOrder, setOrderStatus } from "../src/lib/sales/orders";

/**
 * End-to-end proof that the bot understands a sale: drive a real Georgian conversation
 * through the real /api/chat endpoint and the real LLM, then check the database.
 *
 * A passing typecheck proves none of this. What has to be true is behavioural, and both
 * halves matter equally:
 *   - a customer who only ASKS about a camera must NOT produce an order;
 *   - a customer who COMMITS and gives contact details must produce exactly one order,
 *     with the stock decremented and a ledger row explaining it.
 * The negative half is the one that catches an over-eager bot booking every browser as
 * a sale, which is a far more expensive failure than missing one.
 *
 * Usage: npm run verify:sales      (add --keep to leave the test order in the database)
 */
const BASE_URL = process.env.DASHBOARD_URL ?? "http://127.0.0.1:3000";
const TEST_SKU = "wifi-indoor";
const TEST_STOCK = 5;
const KEEP = process.argv.includes("--keep");
const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN ?? "";

const INQUIRY_TURNS = [
  "გამარჯობა, შიდა კამერა მაინტერესებს",
  "რა ღირს?",
];
// Two units, on purpose: a single unit hides the failure this test exists to catch —
// a follow-up pass that re-states a narrower basket and hands stock back one unit at a time.
const COMMITMENT_TURN =
  "კარგი, ორი ცალი ვიყიდი. ჩემი სახელია ნინო ბერიძე, ტელეფონი 555123456, მისამართი თბილისი ვაჟა-ფშაველას 12";
const FOLLOW_UP_TURN = "დიდი მადლობა! როდის მოიტანთ?";

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail: string) {
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${label} — ${detail}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${label} — ${detail}`);
  }
}

async function send(sessionId: string | null, message: string) {
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    // Authenticating as the operator is what lets this run WITHOUT switching the bot on
    // globally — see the comment in /api/chat. Turning bot_enabled_global on here would
    // also arm the background poller, and any real Messenger thread or Page comment from
    // the last 24 hours could get an automated reply while the test runs.
    headers: { "Content-Type": "application/json", "x-internal-api-token": INTERNAL_TOKEN },
    body: JSON.stringify({ sessionId, message }),
  });
  const body = (await res.json().catch(() => ({}))) as { sessionId?: string; reply?: string; error?: string };
  if (!res.ok) throw new Error(`/api/chat HTTP ${res.status}: ${body.error ?? "(no body)"}`);
  return body as { sessionId: string; reply: string };
}

async function main() {
  // --- preflight -----------------------------------------------------------------
  const product = await prisma.product.findUnique({ where: { sku: TEST_SKU } });
  if (!product) throw new Error(`No product "${TEST_SKU}" — run: npx tsx scripts/seed-products.ts`);

  try {
    await fetch(`${BASE_URL}/login`, { signal: AbortSignal.timeout(3000) });
  } catch {
    throw new Error(`The app is not answering on ${BASE_URL}. Start it with \`npm run dev\` first.`);
  }
  if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set in .env.");

  if (!INTERNAL_TOKEN) throw new Error("INTERNAL_API_TOKEN is not set in .env — needed to test without arming the live bot.");

  const botSetting = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  const originalStock = product.stockQty;

  console.log(`\nVerifying against ${BASE_URL} · product "${product.name}" (${TEST_SKU})`);
  console.log(
    `bot_enabled_global stays ${botSetting?.value === true} — this test authenticates instead of ` +
      `switching the live bot on; stock was ${originalStock}\n`,
  );

  let sessionId: string | null = null;
  let raceConversationId: string | null = null;

  try {
    await prisma.$transaction((tx) =>
      setStockCount(tx, {
        productId: product.id,
        newQty: TEST_STOCK,
        actor: "verify-script",
        note: "verification fixture",
        reason: "initial_count",
      }),
    );

    // --- part 1: browsing must not book anything ---------------------------------
    console.log("1. Customer asks about a camera but does not commit:");
    for (const turn of INQUIRY_TURNS) {
      const result = await send(sessionId, turn);
      sessionId = result.sessionId;
      console.log(`   customer: ${turn}`);
      console.log(`   bot:      ${result.reply.replace(/\n/g, " ").slice(0, 160)}`);
    }

    const conversationId = `web:${sessionId}`;
    const prematureOrder = await prisma.order.findFirst({ where: { conversationId } });
    check(
      "no order booked from an enquiry",
      prematureOrder == null,
      prematureOrder ? `order #${prematureOrder.orderNumber} was booked without a commitment` : "nothing booked, correct",
    );

    const afterInquiry = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    check(
      "stock untouched by an enquiry",
      afterInquiry.stockQty === TEST_STOCK,
      `stock is ${afterInquiry.stockQty}, expected ${TEST_STOCK}`,
    );

    // --- part 2: an explicit commitment must book exactly one order ---------------
    console.log("\n2. Customer commits and gives name, phone and address:");
    const committed = await send(sessionId, COMMITMENT_TURN);
    console.log(`   customer: ${COMMITMENT_TURN}`);
    console.log(`   bot:      ${committed.reply.replace(/\n/g, " ").slice(0, 220)}`);

    const orders = await prisma.order.findMany({
      where: { conversationId },
      include: { items: { include: { product: true } } },
    });
    check("exactly one order recorded", orders.length === 1, `found ${orders.length}`);

    if (orders.length === 1) {
      const order = orders[0];
      check("order has line items", order.items.length > 0, `${order.items.length} line(s)`);
      check(
        "customer details captured",
        Boolean(order.customerName && order.customerPhone),
        `name=${order.customerName ?? "—"} phone=${order.customerPhone ?? "—"} address=${order.deliveryAddress ?? "—"}`,
      );
      check("order total is priced", Number(order.totalGel) > 0, `${Number(order.totalGel)} GEL`);
      check(
        "evidence quote stored",
        Boolean(order.evidenceQuote),
        order.evidenceQuote ? `"${order.evidenceQuote.slice(0, 60)}…"` : "missing",
      );

      const orderedQty = order.items.reduce((sum, item) => sum + item.quantity, 0);
      const afterSale = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      const soldFromTestProduct = order.items
        .filter((item) => item.productId === product.id)
        .reduce((sum, item) => sum + item.quantity, 0);
      check(
        "stock decremented by the amount sold",
        afterSale.stockQty === TEST_STOCK - soldFromTestProduct,
        `stock ${TEST_STOCK} -> ${afterSale.stockQty}, order took ${soldFromTestProduct} (${orderedQty} unit(s) total)`,
      );

      const saleMovements = await prisma.stockMovement.findMany({
        where: { refType: "order", refId: order.id },
      });
      check(
        "stock ledger explains the change",
        saleMovements.length > 0 && saleMovements.every((m) => m.reason === "sale"),
        saleMovements.map((m) => `${m.delta} (${m.reason}, balance ${m.balanceAfter})`).join("; ") || "no movements",
      );
    }

    // --- part 3: a follow-up message must not disturb the booked order -----------
    // The commitment stays in the transcript forever, so every later message still
    // reads as a commitment. Nothing may move a second time because of that.
    console.log("\n3. Customer sends a follow-up message after the order:");
    const beforeFollowUp = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    const orderedBefore = orders[0]
      ? await prisma.orderItem.aggregate({ where: { orderId: orders[0].id }, _sum: { quantity: true } })
      : null;

    const followUp = await send(sessionId, FOLLOW_UP_TURN);
    console.log(`   customer: ${FOLLOW_UP_TURN}`);
    console.log(`   bot:      ${followUp.reply.replace(/\n/g, " ").slice(0, 160)}`);

    const ordersAfter = await prisma.order.findMany({ where: { conversationId }, include: { items: true } });
    check(
      "still exactly one order after a follow-up",
      ordersAfter.length === orders.length,
      `${orders.length} -> ${ordersAfter.length}`,
    );

    const orderedAfter = ordersAfter[0]
      ? await prisma.orderItem.aggregate({ where: { orderId: ordersAfter[0].id }, _sum: { quantity: true } })
      : null;
    check(
      "order quantity unchanged by a follow-up",
      (orderedAfter?._sum.quantity ?? 0) === (orderedBefore?._sum.quantity ?? 0),
      `${orderedBefore?._sum.quantity ?? 0} -> ${orderedAfter?._sum.quantity ?? 0} unit(s)`,
    );

    const afterFollowUp = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    check(
      "stock unchanged by a follow-up",
      afterFollowUp.stockQty === beforeFollowUp.stockQty,
      `${beforeFollowUp.stockQty} -> ${afterFollowUp.stockQty}`,
    );

    const restores = await prisma.stockMovement.count({
      where: { refType: "order", refId: ordersAfter[0]?.id, reason: "cancel_restore" },
    });
    check("no stock silently handed back", restores === 0, `${restores} cancel_restore movement(s)`);

    // --- part 4: the ledger must reconcile for every product ---------------------
    console.log("\n4. Ledger integrity across the whole catalog:");
    const allProducts = await prisma.product.findMany();
    const sums = await prisma.stockMovement.groupBy({ by: ["productId"], _sum: { delta: true } });
    const sumByProduct = new Map(sums.map((s) => [s.productId, s._sum.delta ?? 0]));
    const drifted = allProducts.filter((p) => (sumByProduct.get(p.id) ?? 0) !== p.stockQty);
    check(
      "SUM(movements) equals stockQty for every product",
      drifted.length === 0,
      drifted.length === 0
        ? `${allProducts.length} product(s) reconcile`
        : drifted.map((p) => `${p.sku}: stockQty=${p.stockQty} ledger=${sumByProduct.get(p.id) ?? 0}`).join("; "),
    );

    // --- part 5: two simultaneous commits on one conversation must book ONE order ---
    // Calls recordOrder directly rather than through /api/chat: the race window this
    // proves closed is inside recordOrder itself, and going through the LLM would make
    // the test slow and non-deterministic without exercising anything different.
    console.log("\n5. Concurrent booking requests on one conversation:");
    raceConversationId = `verify:race-${Date.now()}`;
    const raceInput = {
      items: [{ sku: TEST_SKU, quantity: 1 }],
      conversationId: raceConversationId,
      customerName: "Verify Race",
      customerPhone: "555000111",
      deliveryAddress: "Verify test address",
      actor: "verify-script",
    };
    const stockBeforeRace = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQty;

    const raceResults = await Promise.allSettled([recordOrder(raceInput), recordOrder(raceInput)]);
    const raceOrders = await prisma.order.findMany({ where: { conversationId: raceConversationId } });
    check(
      "concurrent commits book exactly one order",
      raceOrders.length === 1,
      `found ${raceOrders.length} order(s); calls: ${raceResults.map((r) => r.status).join(", ")}`,
    );

    const stockAfterRace = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQty;
    check(
      "concurrent commits decrement stock exactly once",
      stockAfterRace === stockBeforeRace - 1,
      `stock ${stockBeforeRace} -> ${stockAfterRace}, expected -1`,
    );

    // --- part 6: two simultaneous cancellations must restore stock ONCE, not twice ---
    console.log("\n6. Concurrent cancellation requests on one order:");
    const raceOrderId = raceOrders[0]?.id;
    if (raceOrderId) {
      const cancelResults = await Promise.allSettled([
        setOrderStatus(raceOrderId, "cancelled", "verify-script"),
        setOrderStatus(raceOrderId, "cancelled", "verify-script"),
      ]);
      const stockAfterCancelRace = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } }))
        .stockQty;
      check(
        "concurrent cancels restore stock exactly once",
        stockAfterCancelRace === stockAfterRace + 1,
        `stock ${stockAfterRace} -> ${stockAfterCancelRace}, expected +1; calls: ` +
          cancelResults.map((r) => r.status).join(", "),
      );
      const restoreMovements = await prisma.stockMovement.count({
        where: { refType: "order", refId: raceOrderId, reason: "cancel_restore" },
      });
      check(
        "exactly one cancel_restore ledger row",
        restoreMovements === 1,
        `${restoreMovements} cancel_restore movement(s)`,
      );
    } else {
      check("concurrent cancel test ran", false, "no race order was booked to cancel");
    }
  } finally {
    // --- restore ------------------------------------------------------------------
    if (!KEEP && sessionId) {
      const conversationId = `web:${sessionId}`;
      const testOrders = await prisma.order.findMany({ where: { conversationId }, select: { id: true } });
      const orderIds = testOrders.map((o) => o.id);
      if (orderIds.length > 0) {
        await prisma.stockMovement.deleteMany({ where: { refType: "order", refId: { in: orderIds } } });
        await prisma.order.deleteMany({ where: { id: { in: orderIds } } }); // items cascade
      }
      await prisma.message.deleteMany({ where: { conversationId } });
      await prisma.conversation.deleteMany({ where: { conversationId } });
    }

    if (raceConversationId) {
      const raceOrderIds = (
        await prisma.order.findMany({ where: { conversationId: raceConversationId }, select: { id: true } })
      ).map((o) => o.id);
      if (raceOrderIds.length > 0) {
        await prisma.stockMovement.deleteMany({ where: { refType: "order", refId: { in: raceOrderIds } } });
        await prisma.order.deleteMany({ where: { id: { in: raceOrderIds } } });
      }
    }

    await prisma.$transaction((tx) =>
      setStockCount(tx, {
        productId: product.id,
        newQty: originalStock,
        actor: "verify-script",
        note: "restoring pre-verification count",
        reason: "adjustment",
      }),
    );
    await prisma.stockMovement.deleteMany({ where: { actor: "verify-script" } });

    console.log(
      `\nrestored: ${TEST_SKU} stock=${originalStock}` +
        (KEEP ? " (test order kept)" : ", test conversation and order removed"),
    );
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`\nverification could not run: ${err instanceof Error ? err.message : err}\n`);
  await prisma.$disconnect();
  process.exit(1);
});
