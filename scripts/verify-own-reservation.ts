import "dotenv/config";
import { prisma } from "../src/lib/db";
import { setStockCount } from "../src/lib/sales/stock";
import { recordOrder, setOrderStatus } from "../src/lib/sales/orders";
import { formatCatalogForPrompt, listActiveProducts, listAllProducts } from "../src/lib/sales/catalog";
import { mentionsOutOfStockPrice } from "../src/lib/bot/reply";
import { salesTools } from "../src/lib/bot/tools";
import { buildSystemPrompt } from "../src/lib/bot/context";
import { createOffer } from "../src/lib/offers/offers";
import { recordSaleIfMissed } from "../src/lib/sales/commitmentCheck";
import { attachmentPlaceholder } from "../src/lib/bot/webhookInbox";

/**
 * "Sold, then told the customer it's gone" — orders #156, #157 and #159 (1–3 Nov 2026): the
 * bot booked the LAST 4G mains camera, the shelf went to 0, and on the very next turn every
 * signal it had (the prompt catalog, check_stock, the price backstop) said "out of stock" —
 * so it told each buyer the camera they had just ordered was no longer available, then
 * cancelled one order and swapped another. What has to hold now:
 *   - the buyer's own booked units count as available TO THEM, everywhere the bot looks;
 *   - everybody else still sees the shelf as it is (no unit is promised twice);
 *   - restating / completing the order at stock 0 keeps working and saves the new details;
 *   - a delivery wish is saved on the order (appended, never duplicated);
 *   - the safety net does not rebook a commitment right after that order was cancelled.
 * No LLM, no running app. Everything it creates is tagged "verify-res" and deleted at the end.
 * Usage: npx tsx scripts/verify-own-reservation.ts   (point DATABASE_URL at a TEST database)
 */
const PREFIX = "verify-res";
const CAM = `${PREFIX}-cam`;
const CARD = `${PREFIX}-card`;
const KIT = `${PREFIX}-kit`;
const CAM_PRICE = 173; // unique prices, so the price backstop can only match these products
const KIT_PRICE = 287;
const A = `${PREFIX}-conv-A`; // buys the last loose camera
const B = `${PREFIX}-conv-B`; // a different customer, at the same time
const C = `${PREFIX}-conv-C`; // buys the last kit
const D = `${PREFIX}-conv-D`; // books, then cancels: the safety net must not rebook
const E = `${PREFIX}-conv-E`; // control: no order at all, the safety net may book

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail: string) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "✅" : "❌"} ${label} — ${detail}`);
}

async function stockOf(sku: string): Promise<number> {
  return (await prisma.product.findUniqueOrThrow({ where: { sku }, select: { stockQty: true } })).stockQty;
}

async function threw(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The catalog block split into its IN STOCK part and its OUT OF STOCK part. */
function catalogSections(text: string): { inStock: string; outOfStock: string } {
  const at = text.indexOf("OUT OF STOCK —");
  return at < 0 ? { inStock: text, outOfStock: "" } : { inStock: text.slice(0, at), outOfStock: text.slice(at) };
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

async function book(conversationId: string, sku: string, quantity = 1) {
  return recordOrder({
    items: [{ sku, quantity }],
    conversationId,
    channel: "messenger",
    source: "bot",
    actor: "verify-script",
    customerName: "ტესტი",
    customerPhone: "555000000",
    deliveryAddress: "თბილისი",
  });
}

const tool = (conversationId: string, name: string) =>
  salesTools({ conversationId, channel: "messenger", actor: "verify-script" }).find((t) => t.name === name)!;

type Match = { sku: string; available: boolean; priceGel?: number; sufficientForQuantity?: boolean; inThisCustomersOrder?: number };
async function checkStock(conversationId: string, query: string, quantity?: number) {
  const result = await tool(conversationId, "check_stock").execute({ query, ...(quantity ? { quantity } : {}) });
  const content = result.content as { matches: Match[]; reserved?: string };
  return { match: content.matches.find((m) => m.sku === query), reserved: content.reserved };
}

function attachmentChecks() {
  console.log("\n0. A message with only a photo / voice note / link is answered, a sticker is not");
  const photo = attachmentPlaceholder([{ type: "image", payload: { url: "https://x/1.jpg" } }]);
  check("photo -> placeholder the bot can answer, never naming the bot", Boolean(photo?.includes("ფოტო") && photo.includes("შინაარსი არ ჩანს") && !photo.includes("ბოტი")), photo ?? "null");
  const voice = attachmentPlaceholder([{ type: "audio", payload: { url: "https://x/a.mp4" } }]);
  check("voice note -> placeholder", Boolean(voice?.includes("ხმოვანი შეტყობინება")), voice ?? "null");
  const like = attachmentPlaceholder([{ type: "image", payload: { url: "https://x/like.png", sticker_id: 369239263222822 } }]);
  check("thumbs-up sticker -> no reply", like === null, String(like));
  const link = attachmentPlaceholder([{ type: "fallback", title: "Temu camera", payload: { url: "https://temu.com/x" } }]);
  check("shared link -> placeholder with its title", Boolean(link?.includes("ბმული") && link.includes("Temu camera")), link ?? "null");
  check("nothing attached -> null", attachmentPlaceholder(undefined) === null && attachmentPlaceholder([]) === null, "null");
}

async function main() {
  attachmentChecks();
  // A test database only: production has thousands of customer messages after the 24 Oct
  // cutover, a test copy has none. Refuse rather than write tagged rows into real data.
  const recent = await prisma.message.count({ where: { createdTime: { gt: new Date("2026-10-25T00:00:00Z") } } });
  if (recent > 0) throw new Error(`DATABASE_URL looks like production (${recent} messages after 25 Oct) — point it at a test database`);

  await cleanup();
  const cam = await prisma.product.create({
    data: { sku: CAM, name: "Verify reserve camera", nameKa: "ტესტ რეზერვ კამერა", salePriceGel: CAM_PRICE },
  });
  const card = await prisma.product.create({ data: { sku: CARD, name: "Verify reserve card", salePriceGel: 31, isActive: false } });
  await prisma.$transaction((tx) => setStockCount(tx, { productId: cam.id, newQty: 1, actor: "verify-script" }));
  await prisma.$transaction((tx) => setStockCount(tx, { productId: card.id, newQty: 1, actor: "verify-script" }));
  await createOffer({
    sku: KIT,
    name: "Verify reserve kit",
    nameKa: "ტესტ რეზერვ კამერა + ბარათი",
    description: null,
    salePriceGel: KIT_PRICE,
    aliases: [],
    isActive: true,
    freeDelivery: true,
    parts: [
      { productId: cam.id, quantity: 1 },
      { productId: card.id, quantity: 1 },
    ],
  });

  console.log("\n1. The buyer of the LAST unit still sees it as theirs");
  const orderA = await book(A, CAM);
  check("booking the last camera empties the shelf", (await stockOf(CAM)) === 0, `stock ${await stockOf(CAM)}`);
  const forA = (await listActiveProducts({ conversationId: A })).find((p) => p.sku === CAM)!;
  check(
    "catalog FOR the buyer: still available, marked reserved",
    forA.stockQty === 1 && forA.reservedQty === 1 && forA.reservedOrderNumber === orderA.orderNumber,
    `stockQty ${forA.stockQty}, reservedQty ${forA.reservedQty}, order #${forA.reservedOrderNumber}`,
  );
  const plain = (await listActiveProducts()).find((p) => p.sku === CAM)!;
  const forB = (await listActiveProducts({ conversationId: B })).find((p) => p.sku === CAM)!;
  check("catalog with no conversation: shelf as it is", plain.stockQty === 0 && !plain.reservedQty, `stockQty ${plain.stockQty}`);
  check("catalog for ANOTHER customer: out of stock", forB.stockQty === 0 && !forB.reservedQty, `stockQty ${forB.stockQty}`);

  const promptA = catalogSections(formatCatalogForPrompt(await listActiveProducts({ conversationId: A })));
  const promptB = catalogSections(formatCatalogForPrompt(await listActiveProducts({ conversationId: B })));
  check(
    "prompt catalog for the buyer: IN STOCK with its price and a RESERVED mark",
    promptA.inStock.includes(`{sku: ${CAM}}`) && promptA.inStock.includes(`${CAM_PRICE} ₾`) &&
      promptA.inStock.includes(`RESERVED for this customer: 1 already in their order #${orderA.orderNumber}`) &&
      !promptA.outOfStock.includes(`{sku: ${CAM}}`),
    promptA.inStock.split("\n").find((l) => l.includes(`{sku: ${CAM}}`)) ?? "(not in IN STOCK)",
  );
  check(
    "prompt catalog for the buyer: says reserved units are never 'unavailable'",
    promptA.inStock.includes("Never tell this customer that") && promptA.inStock.includes("anything in their own order is out of stock"),
    "rule present",
  );
  check(
    "prompt catalog for another customer: OUT OF STOCK, no price",
    promptB.outOfStock.includes(`{sku: ${CAM}}`) && !promptB.inStock.includes(`{sku: ${CAM}}`) && !promptB.inStock.includes("RESERVED"),
    "listed under OUT OF STOCK only",
  );

  const csA = await checkStock(A, CAM);
  check(
    "check_stock for the buyer: available, priced, inThisCustomersOrder",
    csA.match?.available === true && csA.match?.priceGel === CAM_PRICE && csA.match?.inThisCustomersOrder === 1 && Boolean(csA.reserved),
    JSON.stringify(csA.match),
  );
  const csA1 = await checkStock(A, CAM, 1);
  const csA2 = await checkStock(A, CAM, 2);
  check("check_stock for the buyer: their 1 is fulfillable", csA1.match?.sufficientForQuantity === true, `qty 1 -> ${csA1.match?.sufficientForQuantity}`);
  check("check_stock for the buyer: a 2nd unit is not", csA2.match?.sufficientForQuantity === false, `qty 2 -> ${csA2.match?.sufficientForQuantity}`);
  const csB = await checkStock(B, CAM);
  check(
    "check_stock for another customer: unavailable, no price, no reservation",
    csB.match?.available === false && csB.match?.priceGel === undefined && csB.match?.inThisCustomersOrder === undefined,
    JSON.stringify(csB.match),
  );

  const confirmation = `შეკვეთა მიღებულია: ტესტ რეზერვ კამერა — ${CAM_PRICE} ₾, გადახდა კურიერთან.`;
  check(
    "price backstop for the buyer: confirming their own order passes",
    !mentionsOutOfStockPrice(confirmation, await listAllProducts({ conversationId: A })),
    "not flagged",
  );
  check(
    "price backstop for another customer: the same price is still blocked",
    mentionsOutOfStockPrice(confirmation, await listAllProducts({ conversationId: B })),
    "flagged",
  );

  const systemPrompt = await buildSystemPrompt("", { sales: true, conversationId: A });
  check(
    "system prompt: the ALREADY RECORDED block says the units are reserved",
    systemPrompt.includes(`order #${orderA.orderNumber}`) && systemPrompt.includes("Its units are RESERVED for this customer") &&
      systemPrompt.includes("never cancel or change it because of") && systemPrompt.includes("COMPLETE basket as it should now be") &&
      systemPrompt.includes("Never open a second order") && systemPrompt.includes('Saved on it: name "ტესტი", phone "555000000", address "თბილისი"') &&
      systemPrompt.includes("want nothing at all"),
    "reservation, complete-basket and saved-details rules present",
  );
  check(
    "system prompt: the 'earlier message proves nothing' rule has the own-order exception",
    systemPrompt.includes("The one exception is an order ALREADY"),
    "exception present",
  );
  check("system prompt: no website link is handed to the bot", !systemPrompt.includes("Website:"), "no 'Website:' line");
  const commentPrompt = await buildSystemPrompt("", { catalog: true, singleShot: true });
  check(
    "comment reply: ends with a soft invitation, never a name/phone ask or a callback promise",
    commentPrompt.includes("თუ დაგაინტერესებთ, მოგვწერეთ აქ") && !commentPrompt.includes("so a colleague can call them back") &&
      commentPrompt.includes("never promise that you or a colleague will"),
    "rules present",
  );

  console.log("\n2. Completing the order at stock 0 saves the new details");
  const movementsBefore = await prisma.stockMovement.count({ where: { productId: cam.id } });
  const recordTool = tool(A, "record_order");
  const r1 = (await recordTool.execute({
    items: [{ sku: CAM, quantity: 1 }],
    deliveryAddress: "თბილისი, ვაჟა-ფშაველას 10, ბინა 5",
    deliveryNote: "მიტანა 5 ნოემბერს",
  })).content as { ok: boolean; updatedExistingOrder: boolean; orderNumber: number };
  const r2 = (await recordTool.execute({ items: [{ sku: CAM, quantity: 1 }], deliveryNote: "მეორე ნომერი 599000000" })).content as { ok: boolean; instruction: string };
  check("a detail-only update says “noted”, not “confirm the total”", r2.instruction.includes("do not restate the total") && !r2.instruction.includes("Confirm the total"), r2.instruction);
  const r3 = (await recordTool.execute({ items: [{ sku: CAM, quantity: 1 }], deliveryNote: "მიტანა 5 ნოემბერს" })).content as { ok: boolean };
  const after = await prisma.order.findUniqueOrThrow({ where: { id: orderA.orderId } });
  check(
    "restating the basket at stock 0 updates the same order",
    r1.ok && r1.updatedExistingOrder && r1.orderNumber === orderA.orderNumber && r2.ok && r3.ok,
    `order #${r1.orderNumber}, updatedExisting ${r1.updatedExistingOrder}`,
  );
  check("the fuller address is saved", after.deliveryAddress === "თბილისი, ვაჟა-ფშაველას 10, ბინა 5", `address "${after.deliveryAddress}"`);
  check(
    "delivery wishes are appended to the notes, each once",
    (after.notes ?? "").includes("Customer: მიტანა 5 ნოემბერს") && (after.notes ?? "").includes("Customer: მეორე ნომერი 599000000") &&
      (after.notes ?? "").split("მიტანა 5 ნოემბერს").length === 2,
    JSON.stringify(after.notes),
  );
  check(
    "no stock moved and the phone stayed",
    (await stockOf(CAM)) === 0 && (await prisma.stockMovement.count({ where: { productId: cam.id } })) === movementsBefore && after.customerPhone === "555000000",
    `stock ${await stockOf(CAM)}, phone ${after.customerPhone}`,
  );
  const refusedB = await threw(() => book(B, CAM));
  check("another customer still cannot book the reserved unit", Boolean(refusedB?.includes("out of stock")), refusedB ?? "booked!");
  const refusedA2 = await threw(() => book(A, CAM, 2));
  check("the buyer cannot grow the order past the shelf", Boolean(refusedA2?.includes("out of stock")), refusedA2 ?? "booked!");

  console.log("\n3. The last KIT: its parts stay available to its buyer");
  await setOrderStatus(orderA.orderId, "cancelled", "verify-script");
  const orderC = await book(C, KIT);
  check("booking the last kit empties camera and card", (await stockOf(CAM)) === 0 && (await stockOf(CARD)) === 0, `cam ${await stockOf(CAM)}, card ${await stockOf(CARD)}`);
  const forC = await listActiveProducts({ conversationId: C });
  const kitC = forC.find((p) => p.sku === KIT)!;
  const camC = forC.find((p) => p.sku === CAM)!;
  check(
    "for the kit's buyer: the kit is available and reserved",
    kitC.stockQty === 1 && kitC.reservedQty === 1 && kitC.reservedOrderNumber === orderC.orderNumber,
    `kit stockQty ${kitC.stockQty}, reservedQty ${kitC.reservedQty}`,
  );
  check("for the kit's buyer: the loose camera shows the real shelf (no extra unit to promise)", camC.stockQty === 0 && !camC.reservedQty, `camera stockQty ${camC.stockQty}`);
  const kitB = (await listActiveProducts({ conversationId: B })).find((p) => p.sku === KIT)!;
  check("for another customer: the kit is out of stock", kitB.stockQty === 0, `kit stockQty ${kitB.stockQty}`);
  const csC = await checkStock(C, KIT);
  check("check_stock for the kit's buyer: available, reserved", csC.match?.available === true && csC.match?.inThisCustomersOrder === 1, JSON.stringify(csC.match));
  const kitConfirmation = `შეკვეთა მიღებულია: ტესტ რეზერვ კამერა + ბარათი — ${KIT_PRICE} ₾.`;
  check(
    "price backstop: the kit's buyer may confirm its price, others may not",
    !mentionsOutOfStockPrice(kitConfirmation, await listAllProducts({ conversationId: C })) &&
      mentionsOutOfStockPrice(kitConfirmation, await listAllProducts({ conversationId: B })),
    "buyer passes, other flagged",
  );

  console.log("\n4. The safety net does not rebook a cancelled order");
  await setOrderStatus(orderC.orderId, "cancelled", "verify-script");
  const orderD = await book(D, CAM);
  await setOrderStatus(orderD.orderId, "cancelled", "verify-script");
  const realFetch = globalThis.fetch;
  let classifierCalls = 0;
  // The stub classifier says "committed" only if the transcript still contains the old "yes" —
  // after a cancellation the safety net must classify the latest exchange alone.
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    classifierCalls += 1;
    // Only the transcript (the user message) counts — the classifier's own system prompt lists
    // "ვიყიდი" as an example commitment word.
    const sent = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content: string }[] };
    const committed = (sent.messages ?? []).filter((m) => m.role === "user").some((m) => m.content.includes("ვიყიდი"));
    const verdict = { committed, sku: CAM, quantity: 1, customerName: "ტესტი", customerPhone: "555000000", deliveryAddress: "თბილისი", evidenceQuote: "ვიყიდი", confidence: 0.99 };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }), { status: 200 });
  }) as typeof fetch;
  const history = [{ role: "user" as const, content: "ვიყიდი, 555000000, თბილისი" }];
  try {
    const rebooked = await recordSaleIfMissed({ conversationId: D, channel: "messenger", history, userMessage: "კარგი", botReply: "გასაგებია 😊" });
    const openD = await prisma.order.count({ where: { conversationId: D, status: "pending" } });
    check("after a cancellation: the old “yes” is not re-booked", rebooked === null && openD === 0, `result ${rebooked ? "#" + rebooked.orderNumber : "null"}, calls ${classifierCalls}, open ${openD}`);
    const fresh = await recordSaleIfMissed({ conversationId: D, channel: "messenger", history, userMessage: "კარგი, მაინც ვიყიდი", botReply: "გასაგებია 😊" });
    check("after a cancellation: a NEW “yes” in the latest message is still caught", fresh !== null, `result ${fresh ? "#" + fresh.orderNumber : "null"}`);
    if (fresh) await setOrderStatus(fresh.orderId, "cancelled", "verify-script"); // the camera back on the shelf
    const booked = await recordSaleIfMissed({ conversationId: E, channel: "messenger", history, userMessage: "კარგი", botReply: "გასაგებია 😊" });
    check("control — no prior order: the old “yes” IS booked", booked !== null, `result ${booked ? "#" + booked.orderNumber : "null"}`);
    if (booked) await setOrderStatus(booked.orderId, "cancelled", "verify-script");
    // The safety net completing details must keep a delivery wish the bot saved.
    const F = `${PREFIX}-conv-F`;
    const orderF = await recordOrder({ items: [{ sku: CAM, quantity: 1 }], conversationId: F, channel: "messenger", source: "bot", actor: "verify-script", customerName: "ტესტი", customerPhone: "555000000", notes: "Customer: მიტანა შაბათს" });
    await recordSaleIfMissed({ conversationId: F, channel: "messenger", history, userMessage: "მისამართი თბილისი", botReply: "გასაგებია 😊" });
    const afterF = await prisma.order.findUniqueOrThrow({ where: { id: orderF.orderId } });
    check("safety net appends its note instead of wiping the delivery wish", (afterF.notes ?? "").includes("Customer: მიტანა შაბათს") && (afterF.notes ?? "").includes("safety net"), JSON.stringify(afterF.notes));
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n5. Ledger integrity");
  for (const sku of [CAM, CARD]) {
    const product = await prisma.product.findUniqueOrThrow({ where: { sku }, select: { id: true, stockQty: true } });
    const sum = await prisma.stockMovement.aggregate({ where: { productId: product.id }, _sum: { delta: true } });
    check(`${sku}: SUM(delta) == stockQty`, (sum._sum.delta ?? 0) === product.stockQty, `${sum._sum.delta} vs ${product.stockQty}`);
  }
}

main()
  .catch((err) => {
    failed += 1;
    console.error("verification could not run:", err instanceof Error ? err.message : err);
  })
  .finally(async () => {
    await cleanup().catch((err) => console.error("cleanup failed:", err));
    await prisma.$disconnect();
    console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
