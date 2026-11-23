import test from "node:test";
import assert from "node:assert/strict";

// The two guards at the safety net's re-read (commitmentCheck.ts), each pinned (T2-NET-1, R2-SILENT-RACE-1).
//
// The net reads the open order, waits on its classifier, and reads the open order again right before it writes.
//  - `if (openOrder && !latest) return null`: an order that was open at the first read and is gone at the second (the customer's
//    cancel_order, the owner's Cancel or Delete on the dashboard) was withdrawn while the classifier ran. The transcript still
//    carries the "yes" that produced it, and nothing before the re-read looked for a cancellation (`recentlyCancelled` is only read
//    when no order is open). Without the guard the net books a NEW order from that "yes" and takes the unit off the shelf again.
//    No test or script check noticed when this line was deleted.
//  - `stillCurrent`: the pass for a burst the owner answered runs detached with a transcript from before its classifier call; when
//    the customer has written since, the turn that answers them books, and the net writes nothing.
// Same stand-in as commitmentCheck.test.ts: a fake Prisma on globalThis.prisma before the module loads, the classifier's one fetch
// answered from a canned verdict. Nothing connects anywhere.

type Row = Record<string, unknown>;

const state = {
  /** What the first reads of "the open order" answer, in order; once drained, `after` answers. */
  reads: [] as (Row | null)[],
  after: null as Row | null,
  created: [] as Row[],
  updated: [] as Row[],
  fetches: 0,
  stockQty: 20,
};

const camera = () => ({
  id: "p1",
  sku: "ptz-cam",
  name: "PTZ camera",
  nameKa: "PTZ კამერა",
  aliases: [],
  category: "camera",
  description: null,
  salePriceGel: 180,
  stockQty: state.stockQty,
  isActive: true,
  kind: "item",
  freeDelivery: false,
  bundleComponents: [],
});

/** An open order with a phone and no address: why the net runs at all. */
const openOrder = (): Row => ({
  id: "o1",
  orderNumber: 7,
  status: "pending",
  conversationId: "c1",
  customerName: null,
  customerPhone: "555 12 34 56",
  deliveryAddress: null,
  notes: null,
  evidenceQuote: "ვიყიდი",
  rawToolCall: null,
  channel: "messenger",
  items: [{ quantity: 1, unitPriceGel: 180, productId: "p1", product: { sku: "ptz-cam", name: "PTZ camera" } }],
});

const fake: Record<string, unknown> = {
  appSetting: { findUnique: async () => null },
  product: {
    findMany: async () => [camera()],
    update: async ({ data }: { data: { stockQty: { increment: number } } }) => {
      state.stockQty += data.stockQty.increment;
      return { id: "p1", sku: "ptz-cam", name: "PTZ camera", stockQty: state.stockQty, kind: "item" };
    },
  },
  stockMovement: { create: async () => ({}) },
  westoreShipment: { findUnique: async () => null },
  bundleComponent: { findMany: async () => [] },
  order: {
    findFirst: async (args: { where?: { status?: string } }) => {
      if (args.where?.status === "pending") return state.reads.length > 0 ? state.reads.shift()! : state.after;
      return null; // no cancelled row, no lost row
    },
    create: async ({ data }: { data: Row }) => {
      const row = { id: "o2", orderNumber: 8, createdAt: new Date(), ...data };
      state.created.push(row);
      return row;
    },
    update: async ({ data }: { data: Row }) => {
      state.updated.push(data);
      return { id: "o1", orderNumber: 7, status: "pending", ...data };
    },
    updateMany: async () => ({ count: 0 }),
  },
  orderItem: { upsert: async () => ({}), deleteMany: async () => ({ count: 0 }) },
  $executeRaw: async () => 1,
  $queryRaw: async () => [],
  $transaction: async (fn: (tx: unknown) => unknown) => fn(fake),
};

(globalThis as unknown as { prisma: unknown }).prisma = fake;
process.env.OPENROUTER_API_KEY = "test-key-not-used";
globalThis.fetch = (async () => {
  state.fetches += 1;
  const verdict = {
    committed: true,
    sku: "ptz-cam",
    quantity: 1,
    customerName: null,
    customerPhone: "555 12 34 56",
    deliveryAddress: "თბილისი, ტესტის 1",
    evidenceQuote: "ვიყიდი",
    confidence: 0.99,
  };
  return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(verdict) } }] }) };
}) as unknown as typeof fetch;

const args = {
  conversationId: "c1",
  channel: "messenger",
  history: [
    { role: "user" as const, content: "ვიყიდი, ნომერი 555 12 34 56" },
    { role: "assistant" as const, content: "შეკვეთა მიღებულია, მისამართი მომწერეთ" },
  ],
  userMessage: "თბილისი, ტესტის 1",
  botReply: "გმადლობთ",
};

function reset(reads: (Row | null)[], after: Row | null) {
  state.reads = reads;
  state.after = after;
  state.created.length = 0;
  state.updated.length = 0;
  state.fetches = 0;
  state.stockQty = 20;
}

test("an order cancelled while the classifier ran is not re-booked from the 'yes' it came from", async () => {
  const { recordSaleIfMissed } = await import("./commitmentCheck");
  // first read: the open order; re-read after the classifier: gone
  reset([openOrder(), null], null);
  const out = await recordSaleIfMissed(args);
  assert.equal(state.fetches, 1, "the classifier ran once, on the first read");
  assert.equal(out, null, "the net writes nothing");
  assert.equal(state.created.length, 0, "no new order row");
  assert.equal(state.stockQty, 20, "and nothing taken off the shelf");
});

test("control: the same order still open at the re-read is completed in place, not blocked", async () => {
  const { recordSaleIfMissed } = await import("./commitmentCheck");
  reset([openOrder(), openOrder()], openOrder());
  const out = await recordSaleIfMissed(args);
  assert.ok(out, "the net completed the order");
  assert.equal(out.orderNumber, 7, "the existing order, not a new one");
  assert.equal(state.created.length, 0, "no second row");
  assert.equal(state.updated.at(-1)?.deliveryAddress, "თბილისი, ტესტის 1", "the missing address is filled");
});

test("stillCurrent false (the customer wrote again while the classifier ran): nothing is written, and the classifier was still asked once", async () => {
  const { recordSaleIfMissed } = await import("./commitmentCheck");
  reset([openOrder(), openOrder()], openOrder());
  let asked = 0;
  const out = await recordSaleIfMissed({
    ...args,
    stillCurrent: async () => {
      asked += 1;
      return false;
    },
  });
  assert.equal(out, null);
  assert.equal(asked, 1, "asked once, after the re-read");
  assert.equal(state.fetches, 1);
  assert.equal(state.updated.length, 0, "the order is not touched");
  assert.equal(state.created.length, 0);
});

test("stillCurrent true, or no stillCurrent at all: the pass books exactly as before", async () => {
  const { recordSaleIfMissed } = await import("./commitmentCheck");
  reset([openOrder(), openOrder()], openOrder());
  assert.ok(await recordSaleIfMissed({ ...args, stillCurrent: async () => true }), "completed");
  assert.equal(state.updated.at(-1)?.deliveryAddress, "თბილისი, ტესტის 1");
  reset([openOrder(), openOrder()], openOrder());
  assert.ok(await recordSaleIfMissed(args), "completed with no check at all");
});

test("stillCurrent is asked only when the pass is about to write: not for a complete order, not before the re-read", async () => {
  const { recordSaleIfMissed } = await import("./commitmentCheck");
  let asked = 0;
  const count = async () => {
    asked += 1;
    return true;
  };
  reset([{ ...openOrder(), deliveryAddress: "თბილისი" }, { ...openOrder(), deliveryAddress: "თბილისი" }], null);
  assert.equal(await recordSaleIfMissed({ ...args, stillCurrent: count }), null, "an order that has phone and address needs nothing");
  assert.equal(asked, 0);
  reset([openOrder(), null], null);
  await recordSaleIfMissed({ ...args, stillCurrent: count });
  assert.equal(asked, 0, "an order that vanished is stopped by its own guard first");
});
