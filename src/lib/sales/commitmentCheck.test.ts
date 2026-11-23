import test from "node:test";
import assert from "node:assert/strict";
import { ownerArrangedNote } from "./ownerTerms";

// The sale safety net, without a database. Two kinds of test:
//  - planNetBooking is pure: what the net writes when it restates or completes an order (the prices it keeps,
//    the details it fills, the basket it takes), for ORDER-RACE-1, OFFER-7, MUT-2 and PT-10;
//  - the lost-sale branch runs through the real recordSaleIfMissed on a stand-in for the Prisma client installed
//    on globalThis.prisma BEFORE the module is loaded (src/lib/db.ts reads it first), with the classifier's one
//    fetch answered from a canned verdict: nothing connects anywhere (MUT-9).

type Row = Record<string, unknown>;

const state = {
  stockQty: 0,
  lost: null as Row | null,
  created: [] as Row[],
  verdict: {} as Record<string, unknown>,
  fetches: 0,
};

const productRow = () => ({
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

const fake: Record<string, unknown> = {
  appSetting: { findUnique: async () => null },
  product: { findMany: async () => [productRow()] },
  order: {
    findFirst: async (args: { where?: { status?: unknown } }) => {
      if (args.where?.status === "lost") return state.lost ? { ...state.lost, items: state.lost.items ?? [] } : null;
      return null; // no pending order, no cancelled one, no dismissed lost row
    },
    create: async ({ data }: { data: Row }) => {
      const row = { id: "o1", orderNumber: 1, items: [], createdAt: new Date(), ...data };
      state.created.push(row);
      state.lost = row;
      return row;
    },
    update: async ({ data }: { data: Row }) => {
      state.lost = { ...state.lost!, ...data };
      return state.lost;
    },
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
  return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(state.verdict) } }] }) };
}) as unknown as typeof fetch;

const VOICE = "მინდა ის PTZ კამერა, ჩემი ნომერია 555 12 34 56";
const WARNING = "heard only in a voice message";

function reset(stock: number) {
  state.stockQty = stock;
  state.lost = null;
  state.created.length = 0;
  state.fetches = 0;
  state.verdict = {
    committed: true,
    sku: "ptz-cam",
    quantity: 1,
    customerName: null,
    customerPhone: "555 12 34 56",
    deliveryAddress: null,
    evidenceQuote: "მინდა ის PTZ კამერა",
    confidence: 0.99,
  };
}

async function modules() {
  const commitment = await import("./commitmentCheck");
  const tools = await import("@/lib/bot/tools");
  // The construction reply.ts uses, not a copy of it: phoneGateOf.
  const gateOf = (context: { voiceTexts: string[]; writtenText: string }) => tools.phoneGateOf(tools.voiceGateOf(context));
  return { commitment, gateOf };
}

const args = (extra: Record<string, unknown> = {}) => ({
  conversationId: "c1",
  channel: "messenger",
  history: [],
  userMessage: `(voice message, auto-transcribed) ${VOICE}`,
  botReply: "სამწუხაროდ ახლა არ გვაქვს",
  ...extra,
});

const notesOfLost = () => String(state.lost?.notes ?? "");

// --- the lost sale's voice note (MUT-9) ------------------------------------------------------------

test("stock 0, the phone only in a voice message: the lost row is written, with the warning", async () => {
  const { commitment, gateOf } = await modules();
  reset(0);
  const out = await commitment.recordSaleIfMissed(args({ phoneGate: gateOf({ voiceTexts: [VOICE], writtenText: "" }) }));
  assert.equal(out, null, "the lost branch always answers null");
  assert.equal(state.created.length, 1, "a lost row is created");
  assert.equal(state.created[0].status, "lost");
  assert.equal(state.created[0].customerPhone, "555 12 34 56");
  assert.ok(notesOfLost().includes(WARNING), notesOfLost());
});

test("stock 0, the same number typed earlier in the chat: the lost row has no warning", async () => {
  const { commitment, gateOf } = await modules();
  reset(0);
  await commitment.recordSaleIfMissed(args({ phoneGate: gateOf({ voiceTexts: [VOICE], writtenText: "ნომერი 555 12 34 56" }) }));
  assert.equal(state.created.length, 1);
  assert.ok(!notesOfLost().includes(WARNING), notesOfLost());
});

test("stock 0, a chat with no voice message (no gate at all): no warning", async () => {
  const { commitment, gateOf } = await modules();
  reset(0);
  assert.equal(gateOf({ voiceTexts: [], writtenText: "" }), undefined);
  await commitment.recordSaleIfMissed(args());
  assert.equal(state.created.length, 1);
  assert.ok(!notesOfLost().includes(WARNING), notesOfLost());
});

test("the warning follows the gate: on a later turn it is written over the same row, not appended", async () => {
  const { commitment, gateOf } = await modules();
  reset(0);
  await commitment.recordSaleIfMissed(args({ phoneGate: gateOf({ voiceTexts: [VOICE], writtenText: "" }) }));
  assert.ok(notesOfLost().includes(WARNING));
  await commitment.recordSaleIfMissed(args({ phoneGate: gateOf({ voiceTexts: [VOICE], writtenText: "კი, 555123456" }), userMessage: "კი, 555123456" }));
  assert.equal(state.created.length, 1, "still one row");
  assert.ok(!notesOfLost().includes(WARNING), notesOfLost());
});

test("stock 20: the booking path's gate answers null, and the lost branch and its note are never reached", async () => {
  const { commitment, gateOf } = await modules();
  reset(20);
  state.verdict = { ...state.verdict, customerName: "ნინო", deliveryAddress: "თბილისი" };
  const out = await commitment.recordSaleIfMissed(args({ phoneGate: gateOf({ voiceTexts: [VOICE], writtenText: "" }) }));
  assert.equal(out, null);
  assert.equal(state.created.length, 0, "no lost row at stock 20");
});

// --- what the net writes when it restates or completes an order -------------------------------------

type Plan = ReturnType<Awaited<typeof import("./commitmentCheck")>["planNetBooking"]>;

const LINE = (sku: string, quantity: number, unitPriceGel: number) => ({ product: { sku }, quantity, unitPriceGel });
const order = (over: Record<string, unknown> = {}) => ({
  customerName: null as string | null,
  customerPhone: "555000111" as string | null,
  deliveryAddress: null as string | null,
  notes: null as string | null,
  items: [LINE("solar-kit", 1, 250)],
  ...over,
});
const verdict = { customerName: "ნინო", customerPhone: "555000999", deliveryAddress: "თბილისი, ტესტის 1" };

async function plan(args: { latest: ReturnType<typeof order> | null; product?: { sku: string }; quantity?: number }): Promise<NonNullable<Plan>> {
  const { commitment } = await modules();
  const result = commitment.planNetBooking({ latest: args.latest, verdict, product: args.product, quantity: args.quantity ?? 1 });
  assert.ok(result, "a plan");
  return result;
}

test("an order that carries the owner's arrangement is restated at the prices it stands at, so an active offer cannot take them", async () => {
  // OFFER-7 / MUT-2: recordOrder puts an active personal offer ahead of the price a line has, so a restate with no
  // price turned the owner's 200 into the offer's 220. A price passed explicitly is the one thing that beats it.
  const arranged = order({ notes: ownerArrangedNote("200-ად მოგცემთ"), items: [LINE("solar-kit", 1, 200), LINE("sd-64gb", 1, 0)] });
  const restated = await plan({ latest: arranged });
  assert.deepEqual(restated.items, [
    { sku: "solar-kit", quantity: 1, unitPriceGel: 200 },
    { sku: "sd-64gb", quantity: 1, unitPriceGel: 0 },
  ]);
  // No arrangement: restated exactly as before, with no price, so an offer still applies.
  const plain = await plan({ latest: order({ notes: "Booked by the safety net — x" }) });
  assert.deepEqual(plain.items, [{ sku: "solar-kit", quantity: 1 }]);
});

test("the basket is the one read right before the write, never the classifier's: a booking the turn made meanwhile is kept", async () => {
  // ORDER-RACE-1: the net read "no order", waited on the classifier, and restated [camera] over the turn's [camera, card].
  const turn = order({ items: [LINE("solar-kit", 1, 250), LINE("sd-64gb", 2, 30)] });
  const restated = await plan({ latest: turn, product: { sku: "solar-kit" }, quantity: 1 });
  assert.deepEqual(restated.items, [
    { sku: "solar-kit", quantity: 1 },
    { sku: "sd-64gb", quantity: 2 },
  ]);
  // With nothing booked, the classifier's reading is the basket.
  const fresh = await plan({ latest: null, product: { sku: "solar-kit" }, quantity: 2 });
  assert.deepEqual(fresh.items, [{ sku: "solar-kit", quantity: 2 }]);
});

test("details are filled, never replaced: what the turn saved (a corrected phone, a fuller address) survives an older reading", async () => {
  const saved = await plan({ latest: order({ customerName: "გიორგი", customerPhone: "555000888", deliveryAddress: "თბილისი, ვაკე, ტესტის 7" }) });
  assert.deepEqual([saved.customerName, saved.customerPhone, saved.deliveryAddress], [null, null, null]);
  const partial = await plan({ latest: order() });
  assert.deepEqual([partial.customerName, partial.customerPhone, partial.deliveryAddress], ["ნინო", null, "თბილისი, ტესტის 1"], "only the address (and the name) the order lacks");
  const blank = await plan({ latest: order({ customerPhone: "  ", deliveryAddress: "" }) });
  assert.deepEqual([blank.customerPhone, blank.deliveryAddress], ["555000999", "თბილისი, ტესტის 1"], "a blank detail is a missing one");
  const fresh = await plan({ latest: null, product: { sku: "solar-kit" } });
  assert.deepEqual([fresh.customerName, fresh.customerPhone, fresh.deliveryAddress], ["ნინო", "555000999", "თბილისი, ტესტის 1"]);
});

test("the provenance line says whether the net booked the order or only completed it", async () => {
  assert.match((await plan({ latest: order() })).note, /^Details completed by the safety net/);
  assert.match((await plan({ latest: null, product: { sku: "solar-kit" } })).note, /^Booked by the safety net/);
});

test("nothing to restate and nothing the classifier named: no plan", async () => {
  const { commitment } = await modules();
  assert.equal(commitment.planNetBooking({ latest: null, verdict, product: undefined, quantity: 1 }), null);
});
