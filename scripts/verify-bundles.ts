import "dotenv/config";
import { prisma } from "../src/lib/db";
import { applyStockDelta, setStockCount } from "../src/lib/sales/stock";
import { recordLostSale, recordOrder, SalesError, setOrderStatus, listOrderFormProducts } from "../src/lib/sales/orders";
import { formatCatalogForPrompt, listActiveProducts, listAllProducts, searchProducts } from "../src/lib/sales/catalog";
import { mentionsOutOfStockPrice } from "../src/lib/bot/reply";
import { listActiveProductsWithImages } from "../src/lib/inventory/images";
import { createOffer, deleteOffer, getOffer, listOffers, OfferError, updateOffer } from "../src/lib/offers/offers";
import { listProducts } from "../src/lib/inventory/products";

/**
 * Offers (bundles) end to end against the service layer — no LLM, no running app, so it
 * is deterministic and takes a couple of seconds. What has to hold:
 *   - an offer holds no stock, its contents do, and selling it moves theirs;
 *   - the order line is the offer at the offer's price;
 *   - restating a basket moves nothing; cancelling hands the contents back;
 *   - the scarcest part decides availability, everywhere the bot looks;
 *   - SUM(stock_movement.delta) == stockQty for every product afterwards.
 *
 * Everything it creates is tagged "verify-bundle" and deleted at the end, pass or fail.
 * Usage: npm run verify:bundles
 */
const PREFIX = "verify-bundle";
const CAM = `${PREFIX}-cam`;
const CARD = `${PREFIX}-card`;
const KIT = `${PREFIX}-kit`;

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

async function stockOf(sku: string): Promise<number> {
  return (await prisma.product.findUniqueOrThrow({ where: { sku }, select: { stockQty: true } })).stockQty;
}

async function expectSalesError(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof SalesError || err instanceof OfferError || err instanceof Error ? err.message : String(err);
  }
}

async function cleanup() {
  const products = await prisma.product.findMany({ where: { sku: { startsWith: PREFIX } }, select: { id: true } });
  const ids = products.map((p) => p.id);
  const orderIds = (
    await prisma.orderItem.findMany({ where: { productId: { in: ids } }, select: { orderId: true } })
  ).map((row) => row.orderId);
  await prisma.stockMovement.deleteMany({ where: { productId: { in: ids } } });
  await prisma.order.deleteMany({ where: { OR: [{ id: { in: orderIds } }, { conversationId: { startsWith: PREFIX } }] } });
  await prisma.bundleComponent.deleteMany({ where: { OR: [{ bundleId: { in: ids } }, { productId: { in: ids } }] } });
  await prisma.product.deleteMany({ where: { id: { in: ids } } });
}

async function main() {
  await cleanup();

  const cam = await prisma.product.create({
    data: { sku: CAM, name: "Verify camera", nameKa: "ტესტ კამერა", aliases: ["verifycamalias"], salePriceGel: 249 },
  });
  const card = await prisma.product.create({
    data: { sku: CARD, name: "Verify card", salePriceGel: 49, isActive: false },
  });
  await prisma.$transaction((tx) => setStockCount(tx, { productId: cam.id, newQty: 5, actor: "verify-script" }));
  await prisma.$transaction((tx) => setStockCount(tx, { productId: card.id, newQty: 2, actor: "verify-script" }));

  console.log("\n1. Creating an offer");
  const kit = await createOffer({
    sku: KIT,
    name: "Verify kit",
    nameKa: "ტესტ კამერა + ბარათი",
    description: "ბარათი საჩუქრად.",
    salePriceGel: 249,
    aliases: [],
    isActive: true,
    freeDelivery: true,
    parts: [
      { productId: card.id, quantity: 1 },
      { productId: cam.id, quantity: 1 },
    ],
  });
  check("offer created with its parts", kit.parts.length === 2, kit.parts.map((p) => p.sku).join(" + "));
  check("most valuable part listed first", kit.parts[0].sku === CAM, `first part ${kit.parts[0].sku}`);
  check("availability = scarcest part (card)", kit.availableSets === 2, `camera 5, card 2 -> ${kit.availableSets} sets`);
  const nested = await expectSalesError(() =>
    createOffer({ ...{ sku: `${PREFIX}-nested`, name: "Nested", nameKa: null, description: null, salePriceGel: 1, aliases: [], isActive: true, freeDelivery: false }, parts: [{ productId: kit.id, quantity: 1 }] }),
  );
  check("an offer cannot contain an offer", Boolean(nested?.includes("itself an offer")), nested ?? "accepted");

  console.log("\n2. What the bot sees");
  const active = await listActiveProducts();
  const kitRow = active.find((p) => p.sku === KIT)!;
  check("catalog computes the offer's stock", kitRow.stockQty === 2 && kitRow.kind === "bundle", `stockQty ${kitRow.stockQty}`);
  check("the card (not sold alone) is not in the active catalog", !active.some((p) => p.sku === CARD), "inactive part hidden");
  const prompt = formatCatalogForPrompt(active);
  check(
    "prompt lists it under OFFERS with contents and free delivery",
    prompt.includes("OFFERS") && prompt.includes("includes: ტესტ კამერა + Verify card — free delivery") && prompt.includes(`{sku: ${KIT}}`),
    prompt.split("\n").find((l) => l.includes(KIT)) ?? "(no line)",
  );
  const found = await searchProducts("verifycamalias");
  check("searching a part's alias finds the offer first", found[0]?.sku === KIT && found.some((p) => p.sku === CAM), found.map((p) => p.sku).join(", "));
  const form = await listOrderFormProducts();
  check("manual order form shows the computed sets", form.find((p) => p.sku === KIT)?.stockQty === 2, "2 sets");
  const inventory = await listProducts({ q: PREFIX, pageSize: 50 });
  check("inventory list shows items only", inventory.products.every((p) => p.sku !== KIT), inventory.products.map((p) => p.sku).join(", "));

  console.log("\n3. Selling the offer");
  const conv = `${PREFIX}-conv-1`;
  const sale = await recordOrder({ items: [{ sku: KIT, quantity: 1 }], conversationId: conv, channel: "website", actor: "verify-script" });
  check("order line is the offer at the offer's price", sale.lines.length === 1 && sale.lines[0].sku === KIT && sale.totalGel === 249, `${sale.lines[0]?.sku} total ${sale.totalGel}`);
  check("both parts left the shelf", (await stockOf(CAM)) === 4 && (await stockOf(CARD)) === 1, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  check("the offer itself holds no stock", (await stockOf(KIT)) === 0, `kit stockQty ${await stockOf(KIT)}`);
  check("line reports the remaining sets", sale.lines[0].stockAfter === 1, `stockAfter ${sale.lines[0].stockAfter}`);

  const before = await prisma.stockMovement.count({ where: { refId: sale.orderId } });
  await recordOrder({ items: [{ sku: KIT, quantity: 1 }], conversationId: conv, channel: "website", actor: "verify-script" });
  const after = await prisma.stockMovement.count({ where: { refId: sale.orderId } });
  check("restating the same basket moves nothing", before === after, `${before} -> ${after} movements`);

  console.log("\n4. Offer + the loose item in one basket");
  const mixed = await recordOrder({
    items: [
      { sku: KIT, quantity: 1 },
      { sku: CAM, quantity: 2 },
    ],
    conversationId: conv,
    channel: "website",
    actor: "verify-script",
  });
  check("both lines booked", mixed.lines.length === 2 && mixed.totalGel === 249 * 3, `total ${mixed.totalGel}`);
  check("camera went 4 -> 2 (kit's already counted)", (await stockOf(CAM)) === 2 && (await stockOf(CARD)) === 1, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);

  console.log("\n5. More offers than the scarcest part allows");
  const refused = await expectSalesError(() =>
    recordOrder({ items: [{ sku: KIT, quantity: 3 }, { sku: CAM, quantity: 2 }], conversationId: conv, channel: "website", actor: "verify-script" }),
  );
  check("refused, naming the offer", Boolean(refused?.includes(KIT) && refused.includes("out of stock")), refused ?? "accepted");
  check("nothing moved on refusal", (await stockOf(CAM)) === 2 && (await stockOf(CARD)) === 1, "stock unchanged");

  console.log("\n6. Two customers racing for the last card");
  const racers = await Promise.allSettled(
    [2, 3].map((n) =>
      recordOrder({ items: [{ sku: KIT, quantity: 1 }], conversationId: `${PREFIX}-conv-${n}`, channel: "website", actor: "verify-script" }),
    ),
  );
  const won = racers.filter((r) => r.status === "fulfilled").length;
  check("exactly one gets it", won === 1, `${won} booked`);
  check("the card never goes negative", (await stockOf(CARD)) === 0, `card ${await stockOf(CARD)}`);
  const allProducts = await listAllProducts();
  check("sold-out offer now reads 0 sets", allProducts.find((p) => p.sku === KIT)?.stockQty === 0, "0");
  check(
    "a sold-out offer does not block the camera's identical 249 ₾",
    !mentionsOutOfStockPrice("ტესტ კამერა — 249 ₾", allProducts.filter((p) => p.sku.startsWith(PREFIX))),
    "camera still in stock at 249",
  );

  console.log("\n7. Cancelling hands the parts back");
  const camBefore = await stockOf(CAM);
  const cancelled = await setOrderStatus(sale.orderId, "cancelled", "verify-script");
  check("cancel restores camera ×3 (kit + 2 loose) and card ×1", (await stockOf(CAM)) === camBefore + 3 && (await stockOf(CARD)) === 1, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  check("reported as restored", cancelled.stockRestored, String(cancelled.stockRestored));
  await setOrderStatus(sale.orderId, "pending", "verify-script");
  check("un-cancelling takes them again", (await stockOf(CAM)) === camBefore && (await stockOf(CARD)) === 0, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  await setOrderStatus(sale.orderId, "cancelled", "verify-script");

  console.log("\n8. An offer's stock can never be written directly");
  const direct = await expectSalesError(() => prisma.$transaction((tx) => applyStockDelta(tx, { productId: kit.id, delta: 5, reason: "adjustment", actor: "verify-script" })));
  check("applyStockDelta refuses an offer", Boolean(direct?.includes("is an offer")), direct ?? "accepted");
  const count = await expectSalesError(() => prisma.$transaction((tx) => setStockCount(tx, { productId: kit.id, newQty: 0, actor: "verify-script" })));
  check("setStockCount refuses an offer, even to 0", Boolean(count?.includes("is an offer")), count ?? "accepted");
  check("offer stockQty still 0", (await stockOf(KIT)) === 0, "0");

  console.log("\n9. Photos");
  const img = await prisma.productImage.create({
    data: { productId: cam.id, data: Buffer.from([1]), thumbData: Buffer.from([1]), width: 1, height: 1, sizeBytes: 1 },
  });
  const withImages = await listActiveProductsWithImages();
  const kitPhotos = withImages.find((p) => p.sku === KIT);
  check("an offer with no photos of its own shows its camera's", kitPhotos?.images[0]?.id === img.id, kitPhotos ? `${kitPhotos.images.length} photo(s)` : "not listed");
  await prisma.$transaction((tx) => setStockCount(tx, { productId: card.id, newQty: 0, actor: "verify-script" }));
  const afterSellOut = await listActiveProductsWithImages();
  check("a sold-out offer leaves the photo catalog", !afterSellOut.some((p) => p.sku === KIT) && afterSellOut.some((p) => p.sku === CAM), "kit gone, camera stays");

  console.log("\n10. A lost sale for an offer moves nothing");
  const camLost = await stockOf(CAM);
  const lost = await recordLostSale({ items: [{ sku: KIT, quantity: 5 }], conversationId: `${PREFIX}-conv-lost`, channel: "website" });
  check("recorded as lost, no stock moved", Boolean(lost) && (await stockOf(CAM)) === camLost, `order #${lost?.orderNumber}`);
  const lostLine = await prisma.orderItem.findFirst({ where: { orderId: lost!.orderId } });
  check("the lost line carries its contents snapshot", Array.isArray(lostLine?.bundleContents) && (lostLine!.bundleContents as unknown[]).length === 2, JSON.stringify(lostLine?.bundleContents));

  console.log("\n11. Editing an offer that has already been sold");
  await prisma.$transaction((tx) => setStockCount(tx, { productId: card.id, newQty: 1, actor: "verify-script" }));
  const winner = await prisma.order.findFirstOrThrow({
    where: { conversationId: { in: [`${PREFIX}-conv-2`, `${PREFIX}-conv-3`] }, status: "pending" },
  });
  const edited = await updateOffer(kit.id, { salePriceGel: 259, parts: [{ productId: cam.id, quantity: 1 }] });
  check("contents and price change even though it was ordered", edited.parts.length === 1 && edited.salePriceGel === 259, edited.parts.map((p) => p.sku).join(" + "));
  const [camA, cardA] = [await stockOf(CAM), await stockOf(CARD)];
  const newSale = await recordOrder({ items: [{ sku: KIT, quantity: 1 }], conversationId: `${PREFIX}-conv-4`, channel: "website", actor: "verify-script" });
  check("a new order takes the NEW contents (camera only)", (await stockOf(CAM)) === camA - 1 && (await stockOf(CARD)) === cardA, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  check("at the new price", newSale.totalGel === 259, `${newSale.totalGel}`);
  const [camB, cardB] = [await stockOf(CAM), await stockOf(CARD)];
  await setOrderStatus(winner.id, "cancelled", "verify-script");
  check("cancelling an OLD order returns the OLD set (camera + card)", (await stockOf(CAM)) === camB + 1 && (await stockOf(CARD)) === cardB + 1, `camera ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  await updateOffer(kit.id, { parts: [{ productId: cam.id, quantity: 1 }, { productId: card.id, quantity: 1 }] });
  const moves = await prisma.stockMovement.count({ where: { refId: newSale.orderId } });
  await recordOrder({ items: [{ sku: KIT, quantity: 1 }], conversationId: `${PREFIX}-conv-4`, channel: "website", actor: "verify-script" });
  check("restating a booked line after another edit moves nothing", (await prisma.stockMovement.count({ where: { refId: newSale.orderId } })) === moves, "line keeps its snapshot");

  console.log("\n12. Deleting offers");
  const spare = await createOffer({
    sku: `${PREFIX}-spare`, name: "Spare", nameKa: null, description: null, salePriceGel: 10, aliases: [], isActive: true,
    freeDelivery: false, parts: [{ productId: cam.id, quantity: 2 }],
  });
  const spareDeleted = await deleteOffer(spare.id);
  check("a never-ordered offer is deleted for real", !spareDeleted.archived && !(await prisma.product.findUnique({ where: { id: spare.id } })), "row gone");
  const camC = await stockOf(CAM);
  const kitDeleted = await deleteOffer(kit.id);
  const archivedRow = await prisma.product.findUniqueOrThrow({ where: { id: kit.id } });
  check("an ordered offer is archived, not blocked", kitDeleted.archived && archivedRow.archivedAt !== null && !archivedRow.isActive, archivedRow.sku);
  check("it disappears from the Offers page and the bot", !(await listOffers()).some((o) => o.id === kit.id) && !(await getOffer(kit.id)) && !(await listActiveProducts()).some((p) => p.id === kit.id), "hidden");
  const reused = await createOffer({
    sku: KIT, name: "Verify kit v2", nameKa: null, description: null, salePriceGel: 249, aliases: [], isActive: false,
    freeDelivery: true, parts: [{ productId: cam.id, quantity: 1 }],
  });
  check("its sku is free for a new offer", reused.sku === KIT, reused.sku);
  await setOrderStatus(newSale.orderId, "cancelled", "verify-script");
  check("cancelling an order of the deleted offer still restores its set", (await stockOf(CAM)) === camC + 1, `camera ${camC} -> ${await stockOf(CAM)}`);

  console.log("\n13. Ledger integrity");
  const ours = await prisma.product.findMany({ where: { sku: { startsWith: PREFIX } }, select: { id: true, sku: true, stockQty: true } });
  const sums = await prisma.stockMovement.groupBy({ by: ["productId"], where: { productId: { in: ours.map((p) => p.id) } }, _sum: { delta: true } });
  const sumBy = new Map(sums.map((row) => [row.productId, row._sum.delta ?? 0]));
  const drift = ours.filter((p) => (sumBy.get(p.id) ?? 0) !== p.stockQty);
  check("SUM(delta) == stockQty for every test product", drift.length === 0, drift.length ? drift.map((p) => p.sku).join(", ") : ours.map((p) => `${p.sku}=${p.stockQty}`).join(", "));
}

main()
  .catch((err) => {
    failed += 1;
    console.error("\n💥", err);
  })
  .finally(async () => {
    await cleanup();
    console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed`);
    await prisma.$disconnect();
    process.exit(failed === 0 ? 0 : 1);
  });
