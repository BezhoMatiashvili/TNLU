import "dotenv/config";
import { prisma } from "../src/lib/db";
import { recordOrder } from "../src/lib/sales/orders";
import { saveStockFollowSwitch, prismaFollowStore, productionFollowDeps } from "../src/lib/westore/stockFollowDb";
import { runStockFollow, type FollowDeps } from "../src/lib/westore/stockFollow";
import { FOLLOW_ACTOR } from "../src/lib/westore/core/stockFollow";

/**
 * Database-level proof of "stock follows Westore" (lib/westore/stockFollow.ts + stockFollowDb.ts),
 * against a THROWAWAY database only: no Westore, no HTTP, a made-up shelf. What the unit tests can't
 * show is here: the REPEATABLE READ snapshot, the one-product-at-a-time deltas through applyStockDelta,
 * a booking that lands between the snapshot and the change, the ledger, and the state row.
 *
 * The database must be named tnlu_follow_verify (create it empty and run `prisma migrate deploy` on it):
 * the script writes products, orders and stock, and refuses anything else, the local dev database and
 * the production tunnel included.
 *
 * Usage:
 *   DATABASE_URL=postgresql://postgres:x@127.0.0.1:55998/tnlu_follow_verify npx tsx scripts/verify-stock-follow.ts
 */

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

function assertThrowawayDatabase() {
  let url: URL;
  try {
    url = new URL(process.env.DATABASE_URL ?? "");
  } catch {
    throw new Error("DATABASE_URL is missing or unreadable.");
  }
  if (url.pathname !== "/tnlu_follow_verify") {
    throw new Error(`verify-stock-follow runs only against a database named tnlu_follow_verify, not "${url.pathname.slice(1)}". Refusing.`);
  }
}

async function main() {
  assertThrowawayDatabase();

  // ── fixtures ──
  const cam = await prisma.product.create({ data: { sku: "solar-4g", name: "Solar camera", salePriceGel: 250, stockQty: 0 } });
  const card = await prisma.product.create({ data: { sku: "sd-64gb", name: "64GB card", salePriceGel: 30, stockQty: 0 } });
  const wifi = await prisma.product.create({ data: { sku: "wifi-indoor", name: "WiFi camera", salePriceGel: 150, stockQty: 4 } });
  const kit = await prisma.product.create({
    data: {
      sku: "solar-4g-sd64-kit",
      name: "Solar kit",
      salePriceGel: 250,
      kind: "bundle",
      bundleComponents: { create: [{ productId: cam.id, quantity: 1 }, { productId: card.id, quantity: 1 }] },
    },
  });
  await prisma.appSetting.create({
    data: {
      key: "westore_product_links",
      value: { [cam.id]: { mode: "product", number: "W1", weightKg: 0.8 }, [card.id]: { mode: "inside", hostProductId: cam.id } },
    },
  });
  await prisma.$transaction(async (tx) => {
    const { applyStockDelta } = await import("../src/lib/sales/stock");
    for (const p of [cam, card]) await applyStockDelta(tx, { productId: p.id, delta: 3, reason: "initial_count", actor: "verify" });
  });

  const stock = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id }, select: { stockQty: true } })).stockQty;
  const ledgerSum = async (id: string) => Number((await prisma.stockMovement.aggregate({ where: { productId: id }, _sum: { delta: true } }))._sum.delta ?? 0);
  const followRows = (id: string) => prisma.stockMovement.findMany({ where: { productId: id, actor: FOLLOW_ACTOR }, orderBy: { createdAt: "asc" } });
  const book = (items: { sku: string; quantity: number }[], n: number) =>
    recordOrder({ items, conversationId: `verify-follow:${n}`, channel: "messenger", source: "verify", customerName: "ტესტი", customerPhone: `55500000${n}`, deliveryAddress: "ბათუმი", actor: "verify" });

  const clock = { at: new Date("2026-11-06T18:00:00Z") };
  const tick = (minutes = 10) => (clock.at = new Date(clock.at.getTime() + minutes * 60_000));
  let shelf = 3;
  let duringRead: (() => Promise<void>) | null = null;
  const deps = (over: Partial<FollowDeps> = {}): FollowDeps =>
    productionFollowDeps(
      async () => {
        await duringRead?.();
        return new Map([["W1", shelf]]);
      },
      { now: () => clock.at, log: () => {}, ...over },
    );
  const ctx = { cabinetRows: [], unlinkedLive: 0 };

  console.log("1. a kit order is booked: stock follows when the shelf agrees");
  await book([{ sku: "solar-4g-sd64-kit", quantity: 1 }], 1);
  check("booking took one camera and one card", (await stock(cam.id)) === 2 && (await stock(card.id)) === 2, `camera ${await stock(cam.id)}, card ${await stock(card.id)}`);
  let result = await runStockFollow(deps(), ctx);
  check("shelf 3 − one unsent order = 2: nothing to change, switch off → dry run", result.outcome === "dry_run" && (await followRows(cam.id)).length === 0, `${result.outcome}`);

  console.log("2. the switch is off: a lower shelf is only recorded");
  shelf = 2;
  tick();
  result = await runStockFollow(deps(), ctx);
  const dry = await prismaFollowStore.readState();
  const dryCam = dry?.items.find((i) => i.sku === "solar-4g");
  check("stock untouched", (await stock(cam.id)) === 2, `camera ${await stock(cam.id)}`);
  check("the plan says what it would do", dryCam?.target === 1 && dryCam.status === "ok" && !dryCam.applied && dry?.mode === "dry_run", JSON.stringify(dryCam));

  console.log("3. switched on: the decrease is applied, with ledger rows");
  await saveStockFollowSwitch(true, "verify");
  tick();
  result = await runStockFollow(deps(), ctx);
  check("camera and card lowered by one", (await stock(cam.id)) === 1 && (await stock(card.id)) === 1, `camera ${await stock(cam.id)}, card ${await stock(card.id)}`);
  const rows = await followRows(cam.id);
  check("one ledger row, actor westore-follow, reason adjustment, Georgian note", rows.length === 1 && rows[0].delta === -1 && rows[0].reason === "adjustment" && /^Westore-თან დასინქრონება/.test(rows[0].note ?? ""), `${rows[0]?.delta} ${rows[0]?.note}`);
  check("the ledger still adds up to the stock", (await ledgerSum(cam.id)) === (await stock(cam.id)) && (await ledgerSum(card.id)) === (await stock(card.id)), `camera ${await ledgerSum(cam.id)}/${await stock(cam.id)}`);
  check("a product with no Westore link is never touched", (await stock(wifi.id)) === 4, `wifi ${await stock(wifi.id)}`);
  tick();
  result = await runStockFollow(deps(), ctx);
  check("the next round has nothing to do", result.outcome === "nothing" && (await followRows(cam.id)).length === 1, `${result.outcome}`);

  console.log("4. a booking that lands between the snapshot and the change is not erased");
  // Stock 1, shelf 2, one unsent kit order (A): free = 2 − 1 = 1, so a lower shelf is needed to force a delta.
  shelf = 1;
  tick();
  const store = { ...prismaFollowStore };
  store.snapshot = async () => {
    const snap = await prismaFollowStore.snapshot();
    // The bot books a camera right after the follower's snapshot (stock 1 → 0).
    await book([{ sku: "solar-4g", quantity: 1 }], 2);
    return snap;
  };
  result = await runStockFollow(deps({ store }), ctx);
  check("the follower's own delta (1 → 0) was applied on top of the booking (1 → 0): −2 in all, never above the truth", (await stock(cam.id)) === -1, `camera ${await stock(cam.id)} (shelf 1, two orders not at Westore = −1)`);
  check("the ledger still adds up", (await ledgerSum(cam.id)) === (await stock(cam.id)), `${await ledgerSum(cam.id)}/${await stock(cam.id)}`);

  console.log("5. an increase waits for a second round with the same target");
  // A round with the shelf as it was: the follower now knows both orders (A kit, B camera) and settles on them.
  tick();
  await runStockFollow(deps(), ctx);
  check("settled on both unsent orders: camera −1, card −1", (await stock(cam.id)) === -1 && (await stock(card.id)) === -1, `camera ${await stock(cam.id)}, card ${await stock(card.id)}`);
  shelf = 5; // free = 5 − 2 orders = 3
  tick();
  result = await runStockFollow(deps(), ctx);
  check("first sighting: no change, state says it waits", (await stock(cam.id)) === -1 && (await prismaFollowStore.readState())?.items.find((i) => i.sku === "solar-4g")?.status === "await_confirmation", `camera ${await stock(cam.id)}`);
  tick();
  result = await runStockFollow(deps(), ctx);
  check("second round: raised to the target", (await stock(cam.id)) === 3, `camera ${await stock(cam.id)}`);
  check("the ledger still adds up", (await ledgerSum(cam.id)) === (await stock(cam.id)) && (await ledgerSum(card.id)) === (await stock(card.id)), `${await ledgerSum(cam.id)}/${await stock(cam.id)}`);

  console.log("6. a send or link while the shelf is read, or a send in flight, skips the round");
  const orderA = await prisma.order.findFirstOrThrow({ where: { conversationId: "verify-follow:1" } });
  tick();
  duringRead = async () => {
    await prisma.westoreShipment.create({
      data: { orderId: orderA.id, orderNumber: orderA.orderNumber, activeOrderId: orderA.id, state: "sent", source: "manual-link", westoreOrderId: "18999", westoreStatusId: 4, phone: "555000001", codGel: 250, actor: "verify" },
    });
  };
  shelf = 1;
  result = await runStockFollow(deps(), ctx);
  check("changed_during_read, stock unchanged", result.reason === "changed_during_read" && (await stock(cam.id)) === 3, `${result.reason}, camera ${await stock(cam.id)}`);
  duringRead = null;
  await prisma.westoreShipment.updateMany({ where: { orderId: orderA.id }, data: { state: "sending", phase: "cart" } });
  tick();
  result = await runStockFollow(deps(), ctx);
  check("send_in_flight, stock unchanged", result.reason === "send_in_flight" && (await stock(cam.id)) === 3, `${result.reason}`);
  await prisma.westoreShipment.updateMany({ where: { orderId: orderA.id }, data: { state: "sent", phase: null } });

  console.log("7. an order Westore has is not subtracted again");
  tick();
  shelf = 2; // A is at Westore (sent): free = 2 − B(1) = 1 ... stock 3, so this is a decrease to 1
  result = await runStockFollow(deps(), ctx);
  check("camera follows shelf 2 minus the one order Westore doesn't have", (await stock(cam.id)) === 1 && (await stock(card.id)) === 1, `camera ${await stock(cam.id)}, card ${await stock(card.id)}`);
  const state = await prismaFollowStore.readState();
  check("the state row says which order is Westore's", JSON.stringify(state?.atWestore) === JSON.stringify([orderA.orderNumber]), JSON.stringify(state?.atWestore));

  console.log("8. a shelf that can't be read changes nothing");
  tick();
  result = await runStockFollow(deps({ readShelf: async () => { throw new Error("cabinet down"); } }), ctx);
  check("skipped, stock unchanged, the last plan kept", result.reason === "shelf_unreadable" && (await stock(cam.id)) === 1 && (await prismaFollowStore.readState())?.items.length === 2, `${result.reason}`);

  void kit;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
