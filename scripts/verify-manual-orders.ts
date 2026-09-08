import "dotenv/config";
import { prisma } from "../src/lib/db";
import { listActiveProducts } from "../src/lib/sales/catalog";
import { deleteOrder, recordOrder, setOrderStatus } from "../src/lib/sales/orders";
import { setStockCount } from "../src/lib/sales/stock";

/**
 * Proof that a dashboard-booked sale moves the same stock the bot reads.
 *
 * No LLM, no HTTP: recordOrder / setOrderStatus are the functions behind
 * POST /api/sales/orders. If this passes, a walk-in create/amend/cancel cannot
 * disagree with check_stock or the catalog prompt.
 *
 * Usage: npm run verify:manual-orders
 */
const TEST_SKU = "wifi-indoor";
const START_STOCK = 8;
const KEEP = process.argv.includes("--keep");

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

async function stockOf(productId: string): Promise<number> {
  const row = await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { stockQty: true } });
  return row.stockQty;
}

async function catalogQty(sku: string): Promise<number | null> {
  const catalog = await listActiveProducts();
  return catalog.find((p) => p.sku === sku)?.stockQty ?? null;
}

async function main() {
  const product = await prisma.product.findUnique({ where: { sku: TEST_SKU } });
  if (!product) throw new Error(`No product "${TEST_SKU}" — run: npx tsx scripts/seed-products.ts`);
  if (!product.isActive) throw new Error(`"${TEST_SKU}" is inactive — activate it before verifying.`);

  const originalStock = product.stockQty;
  let orderId: string | null = null;

  console.log(`\nDashboard CRUD stock path · ${product.name} (${TEST_SKU}), fixture stock ${START_STOCK}\n`);

  try {
    await prisma.$transaction((tx) =>
      setStockCount(tx, {
        productId: product.id,
        newQty: START_STOCK,
        actor: "verify-manual-orders",
        note: "verification fixture",
        reason: "initial_count",
      }),
    );

    console.log("1. Create a walk-in order (no conversation):");
    const created = await recordOrder({
      items: [{ sku: TEST_SKU, quantity: 1 }],
      channel: "walk-in",
      source: "dashboard",
      customerName: "Verify Walk-in",
      customerPhone: "555000111",
      deliveryAddress: "Tbilisi",
      actor: "verify-manual-orders",
      replaceCustomerDetails: true,
    });
    orderId = created.orderId;
    check("created a new order", created.updatedExisting === false, `order #${created.orderNumber}`);
    check("stock decremented by 1", (await stockOf(product.id)) === START_STOCK - 1, `stock ${await stockOf(product.id)}`);
    check(
      "bot catalog sees the same qty",
      (await catalogQty(TEST_SKU)) === START_STOCK - 1,
      `listActiveProducts stockQty=${await catalogQty(TEST_SKU)}`,
    );

    console.log("\n2. Amend the basket to 2 units via orderId:");
    const amended = await recordOrder({
      orderId,
      items: [{ sku: TEST_SKU, quantity: 2, unitPriceGel: 99 }],
      actor: "verify-manual-orders",
      replaceCustomerDetails: true,
      customerName: "Verify Walk-in",
      customerPhone: "555000111",
      deliveryAddress: "Tbilisi",
    });
    check("updated the same order", amended.updatedExisting === true && amended.orderId === orderId, `order #${amended.orderNumber}`);
    check("quantity is 2", amended.lines[0]?.quantity === 2, `qty=${amended.lines[0]?.quantity}`);
    check("human price override stuck", amended.lines[0]?.unitPriceGel === 99, `unit=${amended.lines[0]?.unitPriceGel}`);
    check("stock decremented by the difference", (await stockOf(product.id)) === START_STOCK - 2, `stock ${await stockOf(product.id)}`);
    check(
      "bot catalog follows the amend",
      (await catalogQty(TEST_SKU)) === START_STOCK - 2,
      `listActiveProducts stockQty=${await catalogQty(TEST_SKU)}`,
    );

    console.log("\n3. Cancel restores stock the bot can sell:");
    const cancelled = await setOrderStatus(orderId, "cancelled", "verify-manual-orders");
    check("stock restored on cancel", cancelled.stockRestored === true, `status=${cancelled.status}`);
    check("shelf is back to fixture", (await stockOf(product.id)) === START_STOCK, `stock ${await stockOf(product.id)}`);
    check(
      "bot catalog offers the restored units",
      (await catalogQty(TEST_SKU)) === START_STOCK,
      `listActiveProducts stockQty=${await catalogQty(TEST_SKU)}`,
    );

    console.log("\n4. Pending/delivered cannot be hard-deleted; cancelled can:");
    let pendingDeleteThrew = false;
    const pending = await recordOrder({
      items: [{ sku: TEST_SKU, quantity: 1 }],
      channel: "phone",
      source: "dashboard",
      actor: "verify-manual-orders",
    });
    try {
      await deleteOrder(pending.orderId);
    } catch {
      pendingDeleteThrew = true;
    }
    check("refuses to delete a pending order", pendingDeleteThrew, "SalesError as expected");
    await setOrderStatus(pending.orderId, "cancelled", "verify-manual-orders");
    await deleteOrder(pending.orderId);
    const gone = await prisma.order.findUnique({ where: { id: pending.orderId } });
    check("deletes a cancelled order", gone == null, gone ? "row still present" : "row removed");

    if (!KEEP && orderId) {
      await deleteOrder(orderId);
      orderId = null;
    }
  } finally {
    if (!KEEP && orderId) {
      const row = await prisma.order.findUnique({ where: { id: orderId } });
      if (row?.status === "pending" || row?.status === "delivered") {
        await setOrderStatus(orderId, "cancelled", "verify-manual-orders");
      }
      if (row) {
        try {
          await deleteOrder(orderId);
        } catch {
          // leftover fixture is worse than a noisy cleanup
        }
      }
    }
    await prisma.$transaction((tx) =>
      setStockCount(tx, {
        productId: product.id,
        newQty: originalStock,
        actor: "verify-manual-orders",
        note: "restore stock after verification",
        reason: "adjustment",
      }),
    );
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
