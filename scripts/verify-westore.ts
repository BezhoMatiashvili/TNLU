import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db";
import { SalesError, deleteOrder, recordOrder, setOrderStatus } from "../src/lib/sales/orders";
import { setStockCount } from "../src/lib/sales/stock";
import { clearInFlight, holderFor, markInFlight } from "../src/lib/westore/boot";
import { idempotencyKeyFor } from "../src/lib/westore/core/idempotency";
import { flagShipmentAttention } from "../src/lib/westore/guard";
import { shipmentStore, type ClaimInput } from "../src/lib/westore/shipments";

/**
 * Database-level proof of the Westore send's guarantees, against the LOCAL database only: no
 * Westore, no HTTP. What it checks is what the unit tests can't — real transactions, locks and
 * UNIQUE indexes:
 *
 *  1. Concurrent claims of one order leave exactly one live shipment.
 *  2. While it is live, the order can't be amended (dashboard or bot), cancelled or deleted.
 *  3. setPhase/finalize are compare-and-sets on the holder.
 *  4. The sync's cancel (allowLiveShipment) restores stock exactly once, even raced.
 *  5. onlyFrom skips an order that is already delivered.
 *  6. A retry after "failed" reuses the shipment (same generation, same idempotency key); a COD
 *     change moves the order total inside the claim; a stale preview is "changed".
 *  7. Reaping: only dead holders, by phase; a send this process runs is never touched.
 *  8. allowResend, resolveUnknown and unlink are compare-and-sets; an unlinked id stays claimed
 *     for its order.
 * 10. A customer's request the bot flags on a live row survives every automatic write after it
 *     (finalize, reap, read-back, allow-resend, orphan flag); a retry of a keyless row gets a key.
 *
 * Fixture orders use conversationId "verify-westore:<uuid>" and are removed afterwards (with
 * their shipments) unless --keep; the product's stock is restored.
 *
 * Usage: npx tsx scripts/verify-westore.ts [--keep]
 */
const TEST_SKU = "solar-4g";
const START_STOCK = 10;
const KEEP = process.argv.includes("--keep");
const ACTOR = "verify-westore";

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

/** It writes orders, stock and shipments: never anywhere but the local copy. */
function assertLocalDatabase() {
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    throw new Error("DATABASE_URL is missing or unreadable; verify-westore runs only against the local database (localhost:5434).");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port || "5432";
  if (!["localhost", "127.0.0.1", "::1"].includes(host) || port !== "5434") {
    throw new Error(`verify-westore runs only against the local database (localhost:5434), not ${host}:${port}. Refusing.`);
  }
}

async function stockOf(productId: string): Promise<number> {
  return (await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { stockQty: true } })).stockQty;
}

async function refuses(fn: () => Promise<unknown>, pattern: RegExp): Promise<string> {
  try {
    await fn();
    return "did not refuse";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return err instanceof SalesError && pattern.test(message) ? "refused" : `threw something else: ${message}`;
  }
}

async function main() {
  assertLocalDatabase();
  const product = await prisma.product.findUnique({ where: { sku: TEST_SKU } });
  if (!product) throw new Error(`No product "${TEST_SKU}" in the local database.`);
  if (!product.isActive) throw new Error(`"${TEST_SKU}" is inactive locally — activate it before verifying.`);
  const originalStock = product.stockQty;
  const orderIds: string[] = [];
  const extraShipmentIds: string[] = [];
  const conversation = () => `verify-westore:${randomUUID()}`;

  const newOrder = async (conversationId = conversation()) => {
    const created = await recordOrder({
      items: [{ sku: TEST_SKU, quantity: 1 }],
      conversationId,
      channel: "messenger",
      source: "verify",
      customerName: "ტესტ მომხმარებელი",
      customerPhone: "555000001",
      deliveryAddress: "ბათუმი, ტესტის ქ. 1",
      actor: ACTOR,
    });
    orderIds.push(created.orderId);
    return { ...created, conversationId };
  };
  const updatedAtOf = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { updatedAt: true } })).updatedAt;
  const claimInput = async (orderId: string, holder: string, over: Partial<ClaimInput> = {}): Promise<ClaimInput> => ({
    orderId,
    expectedUpdatedAt: await updatedAtOf(orderId),
    holder,
    actor: ACTOR,
    source: "cabinet",
    phone: "555000001",
    codGel: 250,
    cashEnabled: true,
    cityId: "9",
    cityName: "ბათუმი",
    shippingType: "1",
    payload: { verify: true },
    ...over,
  });

  console.log(`\nWestore send guarantees · local database · ${product.name} (${TEST_SKU}), fixture stock ${START_STOCK}\n`);
  try {
    await prisma.$transaction((tx) =>
      setStockCount(tx, { productId: product.id, newQty: START_STOCK, actor: ACTOR, note: "verification fixture", reason: "initial_count" }),
    );

    console.log("1. Five concurrent claims of one order:");
    const a = await newOrder();
    const holders = Array.from({ length: 5 }, (_, i) => holderFor(`verify-claim-${i}`));
    holders.forEach(markInFlight);
    const inputs = await Promise.all(holders.map((h) => claimInput(a.orderId, h)));
    const claims = await Promise.all(inputs.map((input) => shipmentStore.claim(input)));
    const won = claims.filter((c) => c.kind === "claimed");
    check("exactly one claim wins", won.length === 1, claims.map((c) => c.kind).join(", "));
    check("the rest are busy", claims.filter((c) => c.kind === "busy").length === 4, "busy ×4");
    const live = await prisma.westoreShipment.count({ where: { activeOrderId: a.orderId } });
    const rowsA = await prisma.westoreShipment.count({ where: { orderId: a.orderId } });
    check("one live shipment, one row", live === 1 && rowsA === 1, `live=${live} rows=${rowsA}`);
    const shipment = won[0]?.kind === "claimed" ? won[0].shipment : null;
    if (!shipment) throw new Error("no claim won; can't go on");
    const holder = shipment.holder!;
    check(
      "claimed as sending/precheck with generation 1's key",
      shipment.state === "sending" && shipment.phase === "precheck" && shipment.idempotencyKey === idempotencyKeyFor(a.orderId, 1),
      `${shipment.state}/${shipment.phase} gen ${shipment.generation}`,
    );

    console.log("\n2. The order is locked while the shipment is live:");
    check(
      "dashboard edit refused",
      (await refuses(() => recordOrder({ orderId: a.orderId, items: [{ sku: TEST_SKU, quantity: 2 }], actor: ACTOR }), /Westore/)) === "refused",
      "recordOrder(orderId)",
    );
    check(
      "bot amendment refused",
      (await refuses(() => recordOrder({ conversationId: a.conversationId, items: [{ sku: TEST_SKU, quantity: 2 }], actor: ACTOR }), /Westore/)) ===
        "refused",
      "recordOrder(conversationId)",
    );
    check("manual cancel refused", (await refuses(() => setOrderStatus(a.orderId, "cancelled", ACTOR), /Westore/)) === "refused", "setOrderStatus");
    check("delete refused", (await refuses(() => deleteOrder(a.orderId), /Westore/)) === "refused", "deleteOrder");
    check("stock untouched by the refusals", (await stockOf(product.id)) === START_STOCK - 1, `stock ${await stockOf(product.id)}`);

    console.log("\n3. Phase and finalize are compare-and-sets on the holder:");
    check("a stranger can't move the phase", !(await shipmentStore.setPhase(shipment.id, "someone-else:x", "cart")), "setPhase → false");
    check("the holder can", await shipmentStore.setPhase(shipment.id, holder, "cart", { cartAdded: [{ cabinetId: "2611", qty: 1 }] }), "setPhase → true");
    const strangerFinal = await shipmentStore.finalize(shipment.id, "someone-else:x", { state: "failed", failReason: "x", outcomeMessage: "x", actor: ACTOR });
    check("a stranger can't finalize", strangerFinal.kind === "lost", strangerFinal.kind);
    const westoreId = `99${Date.now().toString().slice(-8)}`;
    const final = await shipmentStore.finalize(shipment.id, holder, {
      state: "sent",
      westoreOrderId: westoreId,
      westoreStatusId: 1,
      westoreStatus: "ახალი",
      outcomeMessage: "verify",
      cartAdded: null,
      actor: ACTOR,
    });
    const sent = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: shipment.id } });
    check("the holder finalizes to sent", final.kind === "applied" && sent.state === "sent" && sent.activeOrderId === a.orderId, `${final.kind}, ${sent.state}`);
    const again = await shipmentStore.finalize(shipment.id, holder, { state: "failed", failReason: "x", outcomeMessage: "x", actor: ACTOR });
    check("a second finalize is lost (no longer sending)", again.kind === "lost", again.kind);
    holders.forEach(clearInFlight);

    console.log("\n4. The sync's cancel restores stock exactly once, raced:");
    const raced = await Promise.all([
      setOrderStatus(a.orderId, "cancelled", "westore-sync", { onlyFrom: ["pending"], allowLiveShipment: true }),
      setOrderStatus(a.orderId, "cancelled", "westore-sync", { onlyFrom: ["pending"], allowLiveShipment: true }),
    ]);
    check("one of the two restored stock", raced.filter((r) => r.stockRestored).length === 1, raced.map((r) => `${r.status}/${r.stockRestored}`).join(", "));
    check("stock back to the fixture", (await stockOf(product.id)) === START_STOCK, `stock ${await stockOf(product.id)}`);
    const restores = await prisma.stockMovement.count({ where: { refId: a.orderId, reason: "cancel_restore" } });
    check("one cancel_restore movement", restores === 1, `${restores}`);

    console.log("\n5. onlyFrom leaves a delivered order alone:");
    const b = await newOrder();
    await setOrderStatus(b.orderId, "delivered", ACTOR);
    const stockBefore = await stockOf(product.id);
    const skipped = await setOrderStatus(b.orderId, "cancelled", "westore-sync", { onlyFrom: ["pending"], allowLiveShipment: true });
    check("skipped, still delivered", skipped.skipped === true && skipped.status === "delivered", `${skipped.status}, skipped=${skipped.skipped}`);
    check("stock unchanged", (await stockOf(product.id)) === stockBefore, `stock ${await stockOf(product.id)}`);

    console.log("\n6. Claim refusals, the retry's reuse and the COD change:");
    const c = await newOrder();
    const stale = await shipmentStore.claim({ ...(await claimInput(c.orderId, holderFor("verify-stale"))), expectedUpdatedAt: new Date(0) });
    check("a stale preview is changed", stale.kind === "changed", stale.kind);
    const delivered = await shipmentStore.claim(await claimInput(b.orderId, holderFor("verify-delivered")));
    check("a delivered order is blocked", delivered.kind === "blocked", delivered.kind);

    const h1 = holderFor("verify-retry-1");
    const first = await shipmentStore.claim(await claimInput(c.orderId, h1));
    if (first.kind !== "claimed") throw new Error(`claim of order C: ${first.kind}`);
    await shipmentStore.setPhase(first.shipment.id, h1, "cart", { cartAdded: [{ cabinetId: "2611", qty: 1 }] });
    await shipmentStore.finalize(first.shipment.id, h1, { state: "failed", failReason: "cart_mismatch", outcomeMessage: "x", actor: ACTOR });
    const h2 = holderFor("verify-retry-2");
    const totalBefore = Number((await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })).totalGel);
    const retry = await shipmentStore.claim(await claimInput(c.orderId, h2, { codGel: totalBefore + 5, setOrderTotalGel: totalBefore + 5 }));
    check(
      "the retry reuses the failed row, generation and key",
      retry.kind === "claimed" && retry.reused && retry.shipment.id === first.shipment.id && retry.shipment.idempotencyKey === first.shipment.idempotencyKey,
      retry.kind === "claimed" ? `reused=${retry.reused} gen ${retry.shipment.generation}` : retry.kind,
    );
    check(
      "it hands back the cart lines the failed attempt recorded",
      retry.kind === "claimed" && JSON.stringify(retry.previousCartAdded) === JSON.stringify([{ cabinetId: "2611", qty: 1 }]),
      JSON.stringify(retry.kind === "claimed" ? retry.previousCartAdded : null),
    );
    const totalAfter = Number((await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })).totalGel);
    check("the COD change became the order total", totalAfter === totalBefore + 5, `${totalBefore} → ${totalAfter}`);

    console.log("\n7. Reaping: dead holders only, by phase:");
    const phases: (string | null)[] = ["precheck", "cart", "submitting", "readback", null];
    const reapRows = [];
    for (const [i, phase] of phases.entries()) {
      const fake = `verify-westore-reap-${randomUUID()}`;
      reapRows.push(
        await prisma.westoreShipment.create({
          data: { orderId: fake, orderNumber: 0, activeOrderId: fake, state: "sending", phase, holder: `dead-boot-${i}:r`, source: "cabinet", phone: "555000001", codGel: 1, actor: ACTOR },
        }),
      );
    }
    const aliveHolder = holderFor("verify-alive");
    const orphanHolder = holderFor("verify-orphaned");
    markInFlight(aliveHolder);
    const aliveId = `verify-westore-reap-${randomUUID()}`;
    const orphanId = `verify-westore-reap-${randomUUID()}`;
    const alive = await prisma.westoreShipment.create({
      data: { orderId: aliveId, orderNumber: 0, activeOrderId: aliveId, state: "sending", phase: "submitting", holder: aliveHolder, source: "cabinet", phone: "555000001", codGel: 1, actor: ACTOR },
    });
    const orphan = await prisma.westoreShipment.create({
      data: { orderId: orphanId, orderNumber: 0, activeOrderId: orphanId, state: "sending", phase: "readback", holder: orphanHolder, source: "cabinet", phone: "555000001", codGel: 1, actor: ACTOR },
    });
    extraShipmentIds.push(...reapRows.map((r) => r.id), alive.id, orphan.id);
    const reaped = await shipmentStore.reapDeadBoots({ shipmentIds: extraShipmentIds });
    clearInFlight(aliveHolder);
    const after = new Map((await prisma.westoreShipment.findMany({ where: { id: { in: extraShipmentIds } } })).map((r) => [r.id, r]));
    const states = reapRows.map((r) => after.get(r.id)!.state);
    check("six reaped (five dead boots + this boot's orphan)", reaped === 6, `${reaped}`);
    check("precheck/cart → failed, submitting/readback/none → unknown", states.join(",") === "failed,failed,unknown,unknown,unknown", states.join(","));
    check("failed rows are unlocked, unknown rows stay locked", after.get(reapRows[0].id)!.activeOrderId === null && after.get(reapRows[2].id)!.activeOrderId !== null, "activeOrderId");
    check("an interrupted cart is flagged", after.get(reapRows[1].id)!.attention === "cart_leftovers", `${after.get(reapRows[1].id)!.attention}`);
    check("a send this process runs is never reaped", after.get(alive.id)!.state === "sending", after.get(alive.id)!.state);
    check("this boot's row with no send running is reaped", after.get(orphan.id)!.state === "unknown", after.get(orphan.id)!.state);

    console.log("\n8. The owner's corrections are compare-and-sets:");
    const unknownRow = reapRows[2];
    const resolveId = `98${Date.now().toString().slice(-8)}`;
    const resolved = await shipmentStore.resolveUnknown(unknownRow.id, {
      westoreOrderId: resolveId,
      actor: ACTOR,
      source: "manual-link",
      westoreStatusId: 1,
      westoreStatus: "ახალი",
      westoreStatusAt: null,
    });
    check("unknown → sent with the Westore id", resolved.kind === "linked" && resolved.shipment.state === "sent", resolved.kind);
    const resolvedTwice = await shipmentStore.resolveUnknown(unknownRow.id, {
      westoreOrderId: resolveId,
      actor: ACTOR,
      source: "manual-link",
      westoreStatusId: 1,
      westoreStatus: "ახალი",
      westoreStatusAt: null,
    });
    check("a second resolve is lost", resolvedTwice.kind === "lost", resolvedTwice.kind);
    const allowed = await shipmentStore.allowResend(reapRows[3].id, ACTOR);
    const allowedRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: reapRows[3].id } });
    check("allowResend: unknown → failed, unlocked", allowed && allowedRow.state === "failed" && allowedRow.activeOrderId === null, allowedRow.state);
    check("allowResend refuses a row that isn't unknown", !(await shipmentStore.allowResend(alive.id, ACTOR)), "sending row");
    const unlinked = await shipmentStore.unlink(unknownRow.id, resolveId, "verify: wrong link", ACTOR);
    const unlinkedRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: unknownRow.id } });
    check("unlink frees the id and the lock", unlinked && unlinkedRow.state === "unlinked" && unlinkedRow.westoreOrderId === null && unlinkedRow.activeOrderId === null, unlinkedRow.state);
    const claimedIds = await shipmentStore.claimedWestoreIds(unknownRow.orderId);
    check("the unlinked id stays claimed for its own order", claimedIds.has(resolveId), `${claimedIds.has(resolveId)}`);
    const taken = await shipmentStore.resolveUnknown(reapRows[4].id, {
      westoreOrderId: westoreId,
      actor: ACTOR,
      source: "manual-link",
      westoreStatusId: 1,
      westoreStatus: "ახალი",
      westoreStatusAt: null,
    });
    check("a Westore id held by another shipment can't be linked twice", taken.kind === "taken", taken.kind);

    const d = await newOrder();
    const linkId = `97${Date.now().toString().slice(-8)}`;
    const link = {
      orderId: d.orderId,
      westoreOrderId: linkId,
      actor: ACTOR,
      source: "manual-link",
      westoreStatusId: 1,
      westoreStatus: "ახალი",
      westoreStatusAt: null,
      phone: "555000001",
      codGel: 250,
      cityName: "ბათუმი",
    };
    const linkedNew = await shipmentStore.linkNew(link);
    check(
      "linkNew: a live sent row, no idempotency key",
      linkedNew.kind === "linked" && linkedNew.shipment.activeOrderId === d.orderId && linkedNew.shipment.idempotencyKey === null,
      linkedNew.kind,
    );
    const linkedTwice = await shipmentStore.linkNew({ ...link, westoreOrderId: `${linkId}1` });
    check("linkNew refuses an order that already has a live shipment", linkedTwice.kind === "blocked", linkedTwice.kind);
    const latest = await shipmentStore.latestShipment(d.orderId);
    check("latestShipment is the link", latest?.westoreOrderId === linkId, `${latest?.westoreOrderId}`);
    const events = await shipmentStore.events(d.orderId);
    check("the link is in the order's history", events.some((e) => e.kind === "link" && e.toValue === linkId), events.map((e) => e.kind).join(","));

    console.log("\n9. The first sender's record keeps an order it covered from going again:");
    const legacyKey = "westore_sent_orders";
    if (await prisma.appSetting.findUnique({ where: { key: legacyKey } })) {
      console.log("  (skipped: this database has a real westore_sent_orders key)");
    } else {
      const e = await newOrder();
      await prisma.appSetting.create({ data: { key: legacyKey, value: { [e.orderId]: { orderNumber: e.orderNumber, outcome: "unknown" } } } });
      try {
        const legacy = await shipmentStore.claim(await claimInput(e.orderId, holderFor("verify-legacy")));
        check("a legacy-listed order with no shipment row is blocked", legacy.kind === "blocked", legacy.kind);
      } finally {
        await prisma.appSetting.delete({ where: { key: legacyKey } });
      }
    }

    console.log("\n10. A customer's request outlives every automatic write; a keyless retry gets a key:");
    const f = await newOrder();
    const hF = holderFor("verify-customer");
    markInFlight(hF);
    const fClaim = await shipmentStore.claim(await claimInput(f.orderId, hF));
    if (fClaim.kind !== "claimed") throw new Error(`claim of order F: ${fClaim.kind}`);
    // The bot's cancel_order on the live row, mid-send (lib/bot/tools.ts → guard.ts).
    await flagShipmentAttention(prisma, fClaim.shipment.id, "customer_cancel_request", ACTOR, { reason: "verify" });
    const fFinal = await shipmentStore.finalize(fClaim.shipment.id, hF, {
      state: "failed",
      failReason: "cart_mismatch",
      outcomeMessage: "verify",
      attention: "cart_leftovers",
      cartAdded: [{ cabinetId: "2611", qty: 1 }],
      actor: ACTOR,
    });
    clearInFlight(hF);
    const fRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: fClaim.shipment.id } });
    check(
      "finalize applies its outcome but keeps the request",
      fFinal.kind === "applied" && fRow.state === "failed" && fRow.activeOrderId === null && fRow.attention === "customer_cancel_request",
      `${fFinal.kind}, ${fRow.state}, ${fRow.attention}`,
    );
    check("…and still records its own code in the history", (await shipmentStore.events(f.orderId)).some((e) => e.kind === "attention" && e.toValue === "cart_leftovers"), "attention event");

    const sticky = async (over: { state: string; phase?: string | null; holder?: string | null; attention: string }) => {
      const fake = `verify-westore-customer-${randomUUID()}`;
      const row = await prisma.westoreShipment.create({
        data: { orderId: fake, orderNumber: 0, activeOrderId: fake, source: "cabinet", phone: "555000001", codGel: 1, actor: ACTOR, ...over },
      });
      extraShipmentIds.push(row.id);
      return row;
    };
    const reapMe = await sticky({ state: "sending", phase: "cart", holder: "dead-boot-customer:r", attention: "customer_change_request" });
    await shipmentStore.reapDeadBoots({ shipmentIds: [reapMe.id] });
    const reapedRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: reapMe.id } });
    check("a reap to failed keeps it", reapedRow.state === "failed" && reapedRow.attention === "customer_change_request", `${reapedRow.state}, ${reapedRow.attention}`);

    const findMe = await sticky({ state: "unknown", attention: "customer_cancel_request" });
    const foundId = `96${Date.now().toString().slice(-8)}`;
    const found = await shipmentStore.resolveUnknown(findMe.id, { westoreOrderId: foundId, actor: ACTOR, source: "cabinet", westoreStatusId: 1, westoreStatus: "ახალი", westoreStatusAt: null });
    const foundRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: findMe.id } });
    check("a read-back finding the order keeps it", found.kind === "linked" && foundRow.state === "sent" && foundRow.attention === "customer_cancel_request", `${found.kind}, ${foundRow.attention}`);
    const answered = await sticky({ state: "unknown", attention: "needs_owner" });
    await shipmentStore.resolveUnknown(answered.id, { westoreOrderId: `${foundId}1`, actor: ACTOR, source: "cabinet", westoreStatusId: 1, westoreStatus: "ახალი", westoreStatusAt: null });
    const answeredRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: answered.id } });
    check("…while the send's own needs_owner is answered", answeredRow.state === "sent" && answeredRow.attention === null, `${answeredRow.attention}`);

    const resendMe = await sticky({ state: "unknown", attention: "customer_change_request" });
    const resendOk = await shipmentStore.allowResend(resendMe.id, ACTOR);
    const resendRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: resendMe.id } });
    check("allowResend keeps it", resendOk && resendRow.state === "failed" && resendRow.attention === "customer_change_request", `${resendRow.state}, ${resendRow.attention}`);

    const orphanMe = await sticky({ state: "unknown", attention: "customer_cancel_request" });
    await shipmentStore.flagAttention(orphanMe.id, "orphan_outcome", { kind: "orphan_outcome", actor: ACTOR, detail: { posted: true } });
    const orphanRow = await prisma.westoreShipment.findUniqueOrThrow({ where: { id: orphanMe.id } });
    const orphanEvents = await prisma.westoreShipmentEvent.count({ where: { shipmentId: orphanMe.id, kind: "orphan_outcome" } });
    check("an orphan flag keeps it, its event still lands", orphanRow.attention === "customer_cancel_request" && orphanEvents === 1, `${orphanRow.attention}, events ${orphanEvents}`);

    const g = await newOrder();
    await prisma.westoreShipment.create({
      data: { orderId: g.orderId, orderNumber: g.orderNumber, state: "failed", source: "legacy-api", generation: 1, phone: "555000001", codGel: 250, actor: "migration" },
    });
    const keyless = await shipmentStore.claim(await claimInput(g.orderId, holderFor("verify-keyless")));
    check(
      "a keyless failed row is reused with its generation's key",
      keyless.kind === "claimed" && keyless.reused && keyless.shipment.idempotencyKey === idempotencyKeyFor(g.orderId, 1),
      keyless.kind === "claimed" ? `reused=${keyless.reused} key ${keyless.shipment.idempotencyKey?.slice(0, 8)}…` : keyless.kind,
    );
  } finally {
    if (!KEEP) {
      // Shipments first (their events cascade), so the orders are no longer locked.
      await prisma.westoreShipment.deleteMany({ where: { OR: [{ orderId: { in: orderIds } }, { id: { in: extraShipmentIds } }] } });
      for (const orderId of orderIds) {
        try {
          const row = await prisma.order.findUnique({ where: { id: orderId } });
          if (row?.status === "pending" || row?.status === "delivered") await setOrderStatus(orderId, "cancelled", ACTOR);
          if (row) await deleteOrder(orderId);
        } catch (err) {
          console.log(`  (cleanup of order ${orderId} failed: ${err instanceof Error ? err.message : err})`);
        }
      }
    }
    await prisma.$transaction((tx) =>
      setStockCount(tx, { productId: product.id, newQty: originalStock, actor: ACTOR, note: "restore stock after verification", reason: "adjustment" }),
    );
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
