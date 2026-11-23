import { test } from "node:test";
import assert from "node:assert/strict";
import type { FollowProduct, LiveShipmentInput, PendingOrderInput } from "@/lib/westore/core/stockFollow";
import { readFollowState, runStockFollow, type FollowDeps, type FollowSnapshot, type FollowState, type FollowStore } from "./stockFollow";

/** An in-memory store: the pass talks only to this, so the whole round runs without a database. */
class FakeStore implements FollowStore {
  products = new Map<string, FollowProduct>([
    ["cam", { id: "cam", sku: "solar-4g", kind: "item", archived: false, stockQty: 2 }],
    ["card", { id: "card", sku: "sd-64gb", kind: "item", archived: false, stockQty: 2 }],
    ["kit", { id: "kit", sku: "kit", kind: "bundle", archived: false, stockQty: 0 }],
  ]);
  links: FollowSnapshot["links"] = { cam: { mode: "product", number: "W1" }, card: { mode: "inside", hostProductId: "cam" } };
  pending: PendingOrderInput[] = [];
  live: LiveShipmentInput[] = [];
  state: FollowState | null = null;
  ledger: { productId: string; delta: number; note: string }[] = [];
  failFor: string | null = null;

  async liveShipments() {
    return [...this.live];
  }
  async snapshot(): Promise<FollowSnapshot> {
    return {
      links: this.links,
      products: new Map([...this.products].map(([id, p]) => [id, { ...p }])),
      bundleContents: new Map([["kit", [{ productId: "cam", quantity: 1 }, { productId: "card", quantity: 1 }]]]),
      pending: this.pending,
      liveShipments: [...this.live],
    };
  }
  async applyDelta(productId: string, delta: number, note: string) {
    if (this.failFor === productId) throw new Error("boom");
    const product = this.products.get(productId)!;
    product.stockQty += delta;
    this.ledger.push({ productId, delta, note });
    return product.stockQty;
  }
  async readState() {
    return this.state;
  }
  async writeState(state: FollowState) {
    this.state = state;
  }
  stock = (id: string) => this.products.get(id)!.stockQty;
}

function rig(shelf: number | Error = 2, enabled = true) {
  const store = new FakeStore();
  const clock = { at: new Date("2026-11-06T18:00:00Z") };
  const shelfNow: { value: number | Error; during?: () => void } = { value: shelf };
  const logs: string[] = [];
  const deps: FollowDeps = {
    now: () => clock.at,
    enabled: async () => enabled,
    readShelf: async () => {
      shelfNow.during?.();
      if (shelfNow.value instanceof Error) throw shelfNow.value;
      return new Map([["W1", shelfNow.value]]);
    },
    store,
    log: (m) => logs.push(m),
  };
  const tick = (minutes = 10) => {
    clock.at = new Date(clock.at.getTime() + minutes * 60_000);
  };
  return { store, deps, shelfNow, tick, logs, ctx: { cabinetRows: [], unlinkedLive: 0 } };
}

const kitOrder = (id = "o1", number = 201): PendingOrderInput => ({
  id,
  orderNumber: number,
  createdAt: new Date("2026-11-05T10:00:00Z"),
  phone: "599000111",
  notes: null,
  lines: [{ productId: "kit", quantity: 1, bundleContents: null }],
});

test("with the switch off it plans and records, and changes no stock", async () => {
  const r = rig(1, false);
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.outcome, "dry_run");
  assert.equal(r.store.stock("cam"), 2);
  assert.equal(r.store.ledger.length, 0);
  assert.equal(r.store.state?.mode, "dry_run");
  const cam = r.store.state!.items.find((i) => i.sku === "solar-4g")!;
  assert.deepEqual({ shelf: cam.shelf, target: cam.target, status: cam.status, applied: cam.applied }, { shelf: 1, target: 1, status: "ok", applied: false });
});

test("a lower shelf lowers the stock once, with a ledger note, and the next round has nothing to do", async () => {
  const r = rig(1);
  const first = await runStockFollow(r.deps, r.ctx);
  assert.equal(first.outcome, "applied");
  assert.equal(first.changed, 2, "the camera and the card in its box");
  assert.equal(r.store.stock("cam"), 1);
  assert.equal(r.store.stock("card"), 1);
  assert.equal(r.store.ledger.length, 2);
  assert.match(r.store.ledger[0].note, /^Westore-თან დასინქრონება: თაროზე 1/);
  r.tick();
  const second = await runStockFollow(r.deps, r.ctx);
  assert.equal(second.outcome, "nothing");
  assert.equal(r.store.ledger.length, 2);
});

test("a higher shelf raises the stock only on the second round that computes it", async () => {
  const r = rig(3);
  assert.equal((await runStockFollow(r.deps, r.ctx)).outcome, "nothing");
  assert.equal(r.store.stock("cam"), 2, "the first sighting only waits");
  assert.equal(r.store.state!.items.find((i) => i.sku === "solar-4g")!.status, "await_confirmation");
  r.tick();
  const second = await runStockFollow(r.deps, r.ctx);
  assert.equal(second.outcome, "applied");
  assert.equal(r.store.stock("cam"), 3);
  assert.equal(r.store.stock("card"), 3);
});

test("a shelf that goes back down before the second round raises nothing", async () => {
  const r = rig(3);
  await runStockFollow(r.deps, r.ctx);
  r.tick();
  r.shelfNow.value = 2;
  assert.equal((await runStockFollow(r.deps, r.ctx)).outcome, "nothing");
  assert.equal(r.store.stock("cam"), 2);
});

test("a shelf that can't be read leaves the stock and the last plan alone", async () => {
  const r = rig(1);
  await runStockFollow(r.deps, r.ctx);
  const planned = r.store.state!.computedAt;
  r.tick();
  r.shelfNow.value = new Error("cabinet down");
  const result = await runStockFollow(r.deps, r.ctx);
  assert.deepEqual({ outcome: result.outcome, reason: result.reason, changed: result.changed }, { outcome: "skipped", reason: "shelf_unreadable", changed: 0 });
  assert.deepEqual(result.warnings, ["stock_follow_shelf_unreadable"]);
  assert.equal(r.store.state!.computedAt, planned);
  assert.equal(r.store.state!.items.length, 2);
  assert.match(r.logs.join("\n"), /cabinet down/);
});

test("a send or link that happens while the shelf is being read skips the round", async () => {
  const r = rig(1);
  r.shelfNow.during = () => r.store.live.push({ orderId: "o9", state: "sent", westoreStatusId: 1 });
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.reason, "changed_during_read");
  assert.equal(r.store.stock("cam"), 2);
  assert.equal(r.store.ledger.length, 0);
});

test("a send in flight skips the round", async () => {
  const r = rig(1);
  r.store.live.push({ orderId: "o9", state: "sending", westoreStatusId: null });
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.reason, "send_in_flight");
  assert.equal(r.store.stock("cam"), 2);
});

test("a pending order that Westore doesn't have yet is held back from the shelf", async () => {
  const r = rig(2);
  r.store.pending = [kitOrder()];
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.outcome, "applied");
  assert.equal(r.store.stock("cam"), 1);
  assert.deepEqual(r.store.state!.reservedOrders, [201]);
  r.store.live.push({ orderId: "o1", state: "sent", westoreStatusId: 4 });
  r.tick();
  await runStockFollow(r.deps, r.ctx);
  assert.equal(r.store.stock("cam"), 1, "once Westore has the order the shelf is lower by it and so the target is the same");
});

test("an order typed by hand and matched by phone is not subtracted a second time", async () => {
  const r = rig(2);
  r.store.pending = [kitOrder()];
  const ctx = { cabinetRows: [{ westoreOrderId: "18500", createdAt: new Date("2026-11-06T10:00:00Z"), statusId: 6, phoneDigits: "599000111" }], unlinkedLive: 0 };
  const result = await runStockFollow(r.deps, ctx);
  assert.equal(result.outcome, "nothing");
  assert.equal(r.store.stock("cam"), 2);
  assert.deepEqual(r.store.state!.probable, [{ orderNumber: 201, westoreOrderId: "18500" }]);
});

test("one product failing to change does not stop the others, and is reported", async () => {
  const r = rig(1);
  r.store.failFor = "cam";
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.changed, 1);
  assert.deepEqual(result.warnings, ["stock_follow_apply_failed:solar-4g"]);
  assert.equal(r.store.stock("card"), 1);
  assert.deepEqual(r.store.state!.errors, ["apply:solar-4g"]);
});

test("an offer without contents skips the round and says so", async () => {
  const r = rig(2);
  r.store.pending = [kitOrder()];
  const snapshot = r.store.snapshot.bind(r.store);
  r.store.snapshot = async () => ({ ...(await snapshot()), bundleContents: new Map() });
  const result = await runStockFollow(r.deps, r.ctx);
  assert.equal(result.reason, "offer_contents_missing");
  assert.equal(r.store.stock("cam"), 2);
});

test("a stored state is read back, and a damaged one is no state at all", () => {
  const stored = {
    v: 1,
    at: "2026-11-06T18:00:00.000Z",
    mode: "apply",
    outcome: "nothing",
    reason: null,
    computedAt: "2026-11-06T18:00:00.000Z",
    targets: { cam: 2, bad: "x" },
    items: [],
    unlinkedLive: 1,
  };
  const state = readFollowState(stored);
  assert.deepEqual(state?.targets, { cam: 2 });
  assert.equal(state?.unlinkedLive, 1);
  assert.deepEqual(state?.probable, []);
  assert.equal(readFollowState({ ...stored, v: 2 }), null);
  assert.equal(readFollowState("nope"), null);
  assert.equal(readFollowState(null), null);
});
