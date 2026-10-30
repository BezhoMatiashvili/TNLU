import { test } from "node:test";
import assert from "node:assert/strict";
import type { SubmitOrderFields, SubmitResult, OrdersFilter } from "./cabinet/actions";
import { WestoreCabinetError } from "./cabinet/http";
import { CabinetLayoutError, type AddOrderPage, type CartLine, type OrdersListPage, type Parsed, type WestoreOrderDetail, type WestoreOrderRow } from "./cabinet/parse";
import { idempotencyKeyFor } from "./core/idempotency";
import { reapDecision } from "./core/outcome";
import { isCustomerRequest } from "./core/statusMap";
import { BOOT_ID, holderFor, isDeadHolder, markInFlight, clearInFlight } from "./boot";
import { PASSED_OVER_KEY } from "./readback";
import {
  allowResend,
  clearWestoreAttention,
  linkWestoreOrder,
  previewWestoreSend,
  sendOrderToWestore,
  type CabinetOps,
  type SendDeps,
  type SendResult,
  type WestorePreview,
} from "./send";
import type {
  CartRef,
  ClaimInput,
  ClaimResult,
  ClearAttentionResult,
  FinalizeInput,
  FinalizeResult,
  LinkInput,
  LinkResult,
  SendOrderData,
  ShipmentEventInput,
  ShipmentEventRecord,
  ShipmentRecord,
  ShipmentStore,
} from "./shipments";

// The send flow against an in-memory store (the database's compare-and-sets, emulated) and a
// scripted Westore cabinet. Nothing here touches the network or a database: send.ts takes both as
// dependencies, and loading it pulls no Prisma (it imports shipments.ts for types only).

const ORDER_ID = "0b6c1d2e-0000-4000-8000-000000000151";
const PHONE = "555000001";
const SOLAR = "p-solar";
const CARD = "p-card";
const KIT = "p-kit";
const SOLAR_NUMBER = "2026102411543800";
const WIFI_NUMBER = "2026102411543999";
const KIT_CONTENTS = [
  { productId: SOLAR, quantity: 1 },
  { productId: CARD, quantity: 1 },
];
const LINKS = {
  [SOLAR]: { mode: "product", number: SOLAR_NUMBER, weightKg: 0.8 },
  [CARD]: { mode: "inside", hostProductId: SOLAR },
};
const DAY = 86_400_000;

// ─── a clock ────────────────────────────────────────────────────────────────────────────────

class Clock {
  t = new Date("2026-10-30T10:00:00Z").getTime();
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}

// ─── the store ──────────────────────────────────────────────────────────────────────────────

function orderData(clock: Clock, over: Partial<SendOrderData["order"]> = {}): SendOrderData {
  return {
    order: {
      id: ORDER_ID,
      orderNumber: 151,
      status: "pending",
      customerName: "ტესტ მომხმარებელი",
      customerPhone: "+995 555 00 00 01",
      deliveryAddress: "ბათუმი, ტესტის ქ. 1",
      totalGel: 250,
      createdAt: new Date(clock.t - 2 * 3_600_000),
      updatedAt: new Date(clock.t - 3_600_000),
      conversationId: "t_conv_151",
      ...over,
    },
    lines: [{ productId: KIT, quantity: 1, kind: "bundle", bundleContents: KIT_CONTENTS }],
    bundleContents: new Map([[KIT, KIT_CONTENTS]]),
    products: {
      [SOLAR]: { name: "Solar 4G camera", sku: "solar-4g" },
      [CARD]: { name: "64GB card", sku: "sd-64gb" },
      [KIT]: { name: "Solar kit", sku: "solar-4g-sd64-kit" },
    },
    participantName: null,
  };
}

class FakeStore implements ShipmentStore {
  orders = new Map<string, SendOrderData>();
  rows: ShipmentRecord[] = [];
  log: ShipmentEventRecord[] = [];
  /** Runs before setPhase's compare-and-set: lets a test take the row away mid-send. */
  onSetPhase?: (row: ShipmentRecord, phase: string) => void;
  /** Runs between clearAttention's read and its compare-and-set: lets a test raise a flag in between. */
  onClearAttention?: (row: ShipmentRecord) => void;
  /** Off: a reused row without an idempotency key keeps none (to prove send.ts checks it itself). */
  keyOnReuse = true;
  #seq = 0;

  constructor(readonly clock: Clock) {}

  row(): ShipmentRecord {
    assert.equal(this.rows.length, 1, "expected exactly one shipment row");
    return this.rows[0];
  }

  eventKinds(): string[] {
    return this.log.map((e) => e.kind);
  }

  #event(shipmentId: string, e: ShipmentEventInput) {
    this.log.push({
      id: `ev-${++this.#seq}`,
      shipmentId,
      at: this.clock.now(),
      kind: e.kind,
      fromValue: e.fromValue ?? null,
      toValue: e.toValue ?? null,
      actor: e.actor,
      detail: e.detail ?? null,
    });
  }

  #touch(row: ShipmentRecord) {
    row.updatedAt = this.clock.now();
  }

  async loadOrder(orderId: string) {
    const data = this.orders.get(orderId);
    return data ? structuredClone(data) : null;
  }

  async orderExists(orderId: string) {
    return this.orders.has(orderId);
  }

  async liveShipment(orderId: string) {
    return this.rows.find((r) => r.activeOrderId === orderId) ?? null;
  }

  async latestShipment(orderId: string) {
    const mine = this.rows.filter((r) => r.orderId === orderId).sort((a, b) => b.generation - a.generation);
    return mine[0] ?? null;
  }

  async events(orderId: string) {
    const ids = new Set(this.rows.filter((r) => r.orderId === orderId).map((r) => r.id));
    return this.log.filter((e) => ids.has(e.shipmentId)).reverse();
  }

  async claimedWestoreIds(orderId: string, exceptShipmentId: string | null = null) {
    const held = this.rows.filter((r) => r.westoreOrderId && r.id !== exceptShipmentId).map((r) => r.westoreOrderId!);
    const mine = new Set(this.rows.filter((r) => r.orderId === orderId).map((r) => r.id));
    const unlinked = this.log.filter((e) => e.kind === "unlink" && mine.has(e.shipmentId) && e.fromValue).map((e) => e.fromValue!);
    return new Set([...held, ...unlinked]);
  }

  async claim(input: ClaimInput): Promise<ClaimResult> {
    // One yield: two claims interleave like two transactions would, then each runs atomically.
    await Promise.resolve();
    const data = this.orders.get(input.orderId);
    if (!data) return { kind: "blocked", message: "missing" };
    if (data.order.status !== "pending") return { kind: "blocked", message: "not pending" };
    const live = this.rows.find((r) => r.activeOrderId === input.orderId);
    if (live) return { kind: live.state === "sending" ? "busy" : "blocked", message: "live" };
    if (data.order.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) return { kind: "changed", message: "changed" };

    const latest = this.rows.filter((r) => r.orderId === input.orderId).sort((a, b) => b.generation - a.generation)[0];
    const now = this.clock.now();
    const sending = {
      state: "sending",
      phase: "precheck",
      holder: input.holder,
      activeOrderId: input.orderId,
      source: input.source,
      phone: input.phone,
      codGel: input.codGel,
      cashEnabled: input.cashEnabled,
      cityId: input.cityId,
      cityName: input.cityName,
      shippingType: input.shippingType,
      payload: input.payload,
      outcomeMessage: null,
      failReason: null,
      attention: null,
      sendStartedAt: now,
      actor: input.actor,
      updatedAt: now,
    };
    let row: ShipmentRecord;
    let previousCartAdded: CartRef[] | null = null;
    const reused = latest?.state === "failed";
    if (latest && reused) {
      previousCartAdded = latest.cartAdded;
      Object.assign(latest, sending);
      // Like shipments.ts: a row without a key (carried over from the first sender) gets its generation's.
      if (!latest.idempotencyKey && this.keyOnReuse) latest.idempotencyKey = idempotencyKeyFor(input.orderId, latest.generation);
      row = latest;
    } else {
      const generation = (latest?.generation ?? 0) + 1;
      row = {
        ...sending,
        id: `ship-${++this.#seq}`,
        orderId: input.orderId,
        orderNumber: data.order.orderNumber,
        generation,
        idempotencyKey: idempotencyKeyFor(input.orderId, generation),
        westoreOrderId: null,
        westoreStatusId: null,
        westoreStatus: null,
        westoreStatusAt: null,
        returning: false,
        trackingNumber: null,
        deliveryTariffGel: null,
        cartAdded: null,
        resolveAttempts: 0,
        lastCheckedAt: null,
        tnluStatusApplied: null,
        createdAt: now,
      };
      this.rows.push(row);
    }
    this.#event(row.id, { kind: "state", fromValue: reused ? "failed" : null, toValue: "sending", actor: input.actor });
    if (input.setOrderTotalGel != null && Math.round(input.setOrderTotalGel * 100) !== Math.round(data.order.totalGel * 100)) {
      this.#event(row.id, { kind: "note", actor: input.actor, detail: { orderTotalFromGel: data.order.totalGel, orderTotalToGel: input.setOrderTotalGel } });
      data.order.totalGel = input.setOrderTotalGel;
      data.order.updatedAt = now;
    }
    return { kind: "claimed", shipment: { ...row }, reused, previousCartAdded };
  }

  async setPhase(id: string, holder: string, phase: string, patch: { cartAdded?: CartRef[] | null } = {}) {
    const row = this.rows.find((r) => r.id === id);
    if (row) this.onSetPhase?.(row, phase);
    if (!row || row.state !== "sending" || row.holder !== holder) return false;
    row.phase = phase;
    if (patch.cartAdded !== undefined) row.cartAdded = patch.cartAdded;
    this.#touch(row);
    return true;
  }

  async finalize(id: string, holder: string, input: FinalizeInput): Promise<FinalizeResult> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.state !== "sending" || row.holder !== holder) return { kind: "lost" };
    if (input.state === "sent" && this.rows.some((r) => r.id !== id && r.westoreOrderId === input.westoreOrderId)) {
      return { kind: "westore_id_taken" };
    }
    row.state = input.state;
    row.outcomeMessage = input.outcomeMessage;
    // Like shipments.ts: a customer's request the bot flagged meanwhile stays.
    if (!isCustomerRequest(row.attention)) row.attention = input.attention ?? null;
    if (input.cartAdded !== undefined) row.cartAdded = input.cartAdded;
    if (input.state === "sent") {
      row.phase = null;
      row.westoreOrderId = input.westoreOrderId;
      row.failReason = null;
      if (input.source) row.source = input.source;
      if (input.westoreStatusId !== undefined) row.westoreStatusId = input.westoreStatusId;
      if (input.westoreStatus !== undefined) row.westoreStatus = input.westoreStatus;
    } else {
      row.failReason = input.failReason;
      if (input.state === "failed") {
        row.phase = null;
        row.activeOrderId = null;
      }
    }
    this.#touch(row);
    this.#event(id, { kind: "state", fromValue: "sending", toValue: input.state, actor: input.actor, detail: input.detail ?? null });
    return { kind: "applied" };
  }

  async addEvent(shipmentId: string, event: ShipmentEventInput) {
    this.#event(shipmentId, event);
  }

  async flagAttention(shipmentId: string, code: string, event: ShipmentEventInput) {
    const row = this.rows.find((r) => r.id === shipmentId)!;
    if (!isCustomerRequest(row.attention)) row.attention = code;
    this.#event(shipmentId, event);
  }

  async reapDeadBoots(filter: { orderId?: string; shipmentIds?: string[] } = {}) {
    let reaped = 0;
    for (const row of this.rows) {
      if (row.state !== "sending" || (filter.orderId && row.orderId !== filter.orderId)) continue;
      if (!isDeadHolder(row.holder)) continue;
      const to = reapDecision(row.phase);
      row.state = to;
      if (to === "failed") {
        row.activeOrderId = null;
        row.failReason = "interrupted_before_submit";
        if (!isCustomerRequest(row.attention)) row.attention = row.phase === "cart" ? "cart_leftovers" : null;
      } else {
        row.failReason = "interrupted_after_submit";
      }
      this.#event(row.id, { kind: "state", fromValue: "sending", toValue: to, actor: "westore-reaper" });
      reaped += 1;
    }
    return reaped;
  }

  async linkNew(input: LinkInput): Promise<LinkResult> {
    if (this.rows.some((r) => r.westoreOrderId === input.westoreOrderId)) return { kind: "taken", message: "taken" };
    throw new Error(`linkNew is not exercised here (${input.orderId})`);
  }

  async resolveUnknown(id: string, input: Omit<LinkInput, "orderId" | "phone" | "codGel" | "cityName">): Promise<LinkResult> {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.state !== "unknown") return { kind: "lost", message: "lost" };
    if (this.rows.some((r) => r.id !== id && r.westoreOrderId === input.westoreOrderId)) return { kind: "taken", message: "taken" };
    Object.assign(row, {
      state: "sent",
      westoreOrderId: input.westoreOrderId,
      westoreStatusId: input.westoreStatusId,
      westoreStatus: input.westoreStatus,
      failReason: null,
      attention: isCustomerRequest(row.attention) ? row.attention : null,
    });
    this.#event(id, { kind: "link", fromValue: "unknown", toValue: input.westoreOrderId, actor: input.actor });
    return { kind: "linked", shipment: { ...row } };
  }

  async allowResend(id: string, actor: string) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.state !== "unknown") return false;
    Object.assign(row, {
      state: "failed",
      activeOrderId: null,
      failReason: "owner_attested_not_in_westore",
      attention: isCustomerRequest(row.attention) ? row.attention : null,
    });
    this.#event(id, { kind: "state", fromValue: "unknown", toValue: "failed", actor });
    return true;
  }

  async unlink(): Promise<boolean> {
    throw new Error("unlink is not exercised here");
  }

  async clearAttention(orderId: string, code: string, actor: string, note: string | null = null): Promise<ClearAttentionResult> {
    // Like shipments.ts: the order's newest flagged row, then a plain compare-and-set on the code
    // (no keeping a customer's request: this is the owner answering it).
    const flagged = this.rows.filter((r) => r.orderId === orderId && r.attention).sort((a, b) => b.generation - a.generation)[0];
    if (!flagged) return { kind: "none" };
    if (flagged.attention !== code) return { kind: "changed" };
    this.onClearAttention?.(flagged);
    if (flagged.attention !== code) return { kind: "changed" };
    flagged.attention = null;
    this.#touch(flagged);
    this.#event(flagged.id, { kind: "attention", fromValue: code, toValue: null, actor, detail: { note } });
    return { kind: "cleared", shipment: { ...flagged } };
  }
}

// ─── Westore ────────────────────────────────────────────────────────────────────────────────

type FakeOrder = { id: string; createdAt: Date; statusId: number; phone: string; codGel: number; comment: string | null; recipient: string };

const tbilisiDay = (d: Date) => new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);

/** A scripted cabinet: one account cart, an order list, and what submit_order does this time. */
class FakeWestore implements CabinetOps {
  companyId = "179";
  debtBlocked = false;
  products = [
    { cabinetId: "2611", number: SOLAR_NUMBER, name: "HD Solar Camera", qty: 8 },
    { cabinetId: "2612", number: WIFI_NUMBER, name: "WiFi camera", qty: 2 },
  ];
  cities = [
    { id: "25", name: "თბილისი" },
    { id: "9", name: "ბათუმი" },
    { id: "93", name: "ხულო" },
  ];
  cart: CartRef[] = [];
  orders: FakeOrder[] = [];
  calls: string[] = [];
  submits: SubmitOrderFields[] = [];
  /** ok: created, 302 | created_500: created, HTTP 500 | timeout: no reply, nothing created |
   *  form_error: refused, cart kept | form_error_consumed: refused text, cart emptied, nothing created */
  submitMode: "ok" | "created_500" | "timeout" | "form_error" | "form_error_consumed" = "ok";
  /** How many list reads miss an order right after a submit creates it (a lagging list). */
  listLag = 0;
  #hidden = new Map<string, number>();
  #nextId = 18300;
  /** A human doing something in the same cart right after each of our adds. */
  afterAdd?: () => void;
  /** Called on each add-order page load (e.g. to make Westore slow). */
  onPage?: () => void;

  constructor(readonly clock: Clock) {}

  addOrder(o: Partial<FakeOrder> & { id: string }) {
    this.orders.push({ createdAt: this.clock.now(), statusId: 1, phone: PHONE, codGel: 250, comment: null, recipient: "ტესტ მომხმარებელი", ...o });
  }

  async loadAddOrderPage(): Promise<AddOrderPage> {
    this.calls.push("page");
    this.onPage?.();
    return {
      csrf: "csrf-test",
      companyId: this.companyId,
      debtBlocked: this.debtBlocked,
      products: this.products.map((p) => ({ ...p })),
      cities: this.cities.map((c) => ({ ...c })),
      shippingTypes: [],
      formFields: [],
    };
  }

  async getCart(): Promise<Parsed<CartLine>> {
    this.calls.push("get_cart");
    if (this.cart.length === 0) return { kind: "empty" };
    return {
      kind: "rows",
      rows: this.cart.map((l) => {
        const p = this.products.find((x) => x.cabinetId === l.cabinetId)!;
        return { cabinetId: l.cabinetId, number: p.number, name: p.name, qty: l.qty, available: p.qty };
      }),
    };
  }

  async addToCart(_csrf: string, cabinetId: string, qty: number) {
    this.calls.push(`add:${cabinetId}`);
    const line = this.cart.find((l) => l.cabinetId === cabinetId);
    if (line) line.qty += qty;
    else this.cart.push({ cabinetId, qty });
    this.afterAdd?.();
    return { ok: true, message: null };
  }

  async removeFromCart(_csrf: string, cabinetId: string) {
    this.calls.push(`remove:${cabinetId}`);
    const had = this.cart.some((l) => l.cabinetId === cabinetId);
    this.cart = this.cart.filter((l) => l.cabinetId !== cabinetId);
    return { ok: had, message: had ? null : "not in cart" };
  }

  #create(fields: SubmitOrderFields): string {
    const id = String(this.#nextId++);
    this.addOrder({ id, phone: fields.phone, codGel: Number(fields.amount), comment: fields.comment, recipient: fields.fullname });
    if (this.listLag > 0) this.#hidden.set(id, this.listLag);
    this.cart = [];
    return id;
  }

  /** The list has caught up: every order shows. */
  catchUp() {
    this.#hidden.clear();
  }

  async submitOrder(fields: SubmitOrderFields): Promise<SubmitResult> {
    this.calls.push("submit");
    this.submits.push(fields);
    switch (this.submitMode) {
      case "ok": {
        const id = this.#create(fields);
        const location = `/platform/view-order.php?id=${id}`;
        return { reply: { kind: "redirect", location, idHint: id }, status: 302, location, error: null };
      }
      case "created_500":
        this.#create(fields);
        return { reply: { kind: "other", status: 500, fp: { bytes: 0, title: null, markers: [] } }, status: 500, location: null, error: null };
      case "timeout":
        return { reply: null, status: null, location: null, error: new WestoreCabinetError("no reply within 20 s", "network", "add-order.php") };
      case "form_error":
        return { reply: { kind: "form_error", message: "ტელეფონი არასწორია" }, status: 200, location: null, error: null };
      case "form_error_consumed":
        this.cart = [];
        return { reply: { kind: "form_error", message: "შეცდომა" }, status: 200, location: null, error: null };
    }
  }

  async listOrders(filter: OrdersFilter): Promise<OrdersListPage & { complete: boolean }> {
    this.calls.push(`list:${filter.q ?? ""}`);
    const hidden = new Set([...this.#hidden].filter(([, reads]) => reads > 0).map(([id]) => id));
    for (const id of hidden) this.#hidden.set(id, this.#hidden.get(id)! - 1);
    const rows: WestoreOrderRow[] = this.orders
      .filter((o) => !hidden.has(o.id))
      .filter((o) => !filter.q || o.phone === filter.q || o.id === filter.q)
      .filter((o) => !filter.dateFrom || tbilisiDay(o.createdAt) >= filter.dateFrom)
      .map((o) => ({
        westoreOrderId: o.id,
        createdAt: o.createdAt,
        cityName: "ბათუმი",
        statusLabel: o.statusId === 1 ? "ახალი" : "სხვა",
        statusId: o.statusId,
        deliveryType: "სტანდარტული",
        recipient: o.recipient,
        phoneDigits: o.phone,
        codGel: o.codGel,
        source: "Manual • Westore Dashboard",
      }));
    return {
      result: rows.length > 0 ? { kind: "rows", rows } : { kind: "empty" },
      header: null,
      statusOptions: [],
      totalFound: rows.length,
      complete: true,
    };
  }

  async viewOrder(id: string): Promise<WestoreOrderDetail> {
    this.calls.push(`view:${id}`);
    const o = this.orders.find((x) => x.id === id);
    if (!o) throw new CabinetLayoutError("view-order", { bytes: 0, title: null, markers: [] }, "the page is not the expected order");
    return {
      westoreOrderId: id,
      statusLabel: "ახალი",
      statusId: o.statusId,
      history: [{ label: "შეკვეთა შეიქმნა", statusId: null, at: o.createdAt }],
      deliveryTariffGel: null,
      trackingNumber: null,
      paymentMethod: null,
      items: [],
      comment: o.comment,
      codGel: o.codGel,
      recipient: o.recipient,
      phoneDigits: o.phone,
      cityName: "ბათუმი",
      address: null,
    };
  }
}

// ─── wiring ─────────────────────────────────────────────────────────────────────────────────

type World = { clock: Clock; store: FakeStore; westore: FakeWestore; d: SendDeps; aliases: [string, string][] };

function world(over: Partial<SendDeps> = {}): World {
  const clock = new Clock();
  const store = new FakeStore(clock);
  store.orders.set(ORDER_ID, orderData(clock));
  const westore = new FakeWestore(clock);
  const aliases: [string, string][] = [];
  // One caller at a time, like the shared session in cabinet/session.ts.
  let tail: Promise<unknown> = Promise.resolve();
  const d: SendDeps = {
    store,
    withCabinet: <T>(fn: (ops: CabinetOps) => Promise<T>) => {
      const run = tail.then(() => fn(westore));
      tail = run.catch(() => undefined);
      return run;
    },
    cabinetEnabled: () => true,
    sendEnabled: async () => true,
    westoreAccountId: async () => "179",
    readLinks: async () => LINKS,
    readAliases: async () => ({}),
    saveAlias: async (place, cityId) => {
      aliases.push([place, cityId]);
    },
    apiCities: async () => westore.cities.map((c) => ({ ...c, nameEn: null })),
    now: clock.now,
    sleep: async (ms) => clock.advance(ms),
    log: () => {},
    ...over,
  };
  return { clock, store, westore, d, aliases };
}

async function preview(w: World, form?: unknown, viaToken = false): Promise<WestorePreview> {
  const p = await previewWestoreSend(ORDER_ID, { form, viaToken }, w.d);
  assert.ok(p, "the order exists");
  return p;
}

/** Preview, then confirm with that token, then wait for the cabinet half. */
async function send(
  w: World,
  options: { form?: unknown; viaToken?: boolean; decision?: unknown; token?: string } = {},
): Promise<SendResult> {
  const viaToken = options.viaToken ?? false;
  const token = options.token ?? (await preview(w, options.form, viaToken)).confirmToken;
  const result = await sendOrderToWestore(
    ORDER_ID,
    { form: options.form, confirmToken: token, duplicateDecision: options.decision, viaToken },
    viaToken ? "mcp-client" : "dashboard-ui",
    w.d,
  );
  assert.ok(result, "the order exists");
  if (result.status === "accepted" && result.continuation) await result.continuation;
  return result;
}

const cartCalls = (w: World) => w.westore.calls.filter((c) => c.startsWith("add:") || c.startsWith("remove:"));

// ─── tests ──────────────────────────────────────────────────────────────────────────────────

test("happy path: claimed, cart filled, posted once, read back by marker → sent with Westore's id", async () => {
  const w = world();
  const p = await preview(w);
  assert.deepEqual(p.blockers, []);
  assert.equal(p.form.cityId, "9");
  assert.equal(p.suggestion.cityName, "ბათუმი");
  assert.equal(p.westoreChecked, true);
  assert.deepEqual(p.duplicates, []);
  assert.deepEqual(p.items.map((i) => [i.sku, i.mode]), [["solar-4g", "product"], ["sd-64gb", "inside"]]);

  const result = await send(w);
  assert.equal(result.status, "accepted");
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.westoreOrderId, "18300");
  assert.equal(row.westoreStatus, "ახალი");
  assert.equal(row.activeOrderId, ORDER_ID, "a sent shipment stays live and locks the order");
  assert.equal(row.cartAdded, null, "Westore took the cart");
  assert.equal(w.westore.submits.length, 1);
  const posted = w.westore.submits[0];
  assert.equal(posted.idempotency_key, idempotencyKeyFor(ORDER_ID, 1));
  assert.equal(posted.amount, "250.00");
  assert.equal(posted.cash_enabled, "1");
  assert.equal(posted.phone, PHONE);
  assert.equal(posted.city, "9");
  assert.match(posted.comment, /^TNLU #151(?!\d)/);
  assert.deepEqual(cartCalls(w), ["add:2611"], "one camera box; the card rides inside it");
  assert.ok(!w.westore.calls.includes("clear_cart"));
  assert.ok(isDeadHolder(row.holder), "the send left the in-flight set once finalized");
  assert.ok(w.store.eventKinds().includes("submit"));
});

test("pre-send link: a cabinet order already carrying our marker is linked, nothing is posted", async () => {
  const w = world();
  w.westore.addOrder({ id: "18224", comment: "TNLU #151 · ადგილი: ხულო", createdAt: new Date(w.clock.t - 3_600_000) });
  const p = await preview(w);
  assert.deepEqual(p.duplicates.map((d) => [d.westoreOrderId, d.kind]), [["18224", "marker"]]);

  const result = await send(w);
  assert.equal(result.status, "accepted");
  assert.ok(result.status === "accepted" && result.continuation === null, "no cabinet half runs");
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.source, "pre-send-link");
  assert.equal(row.westoreOrderId, "18224");
  assert.equal(w.westore.submits.length, 0);
  assert.deepEqual(cartCalls(w), []);
});

test("a same-phone cabinet order without our marker needs the owner's decision; send_anyway passes over exactly it", async () => {
  const w = world();
  w.westore.addOrder({ id: "18230", comment: "ხელით", createdAt: new Date(w.clock.t - 1_800_000) });
  const p = await preview(w);
  assert.deepEqual(p.duplicates.map((d) => [d.westoreOrderId, d.kind]), [["18230", "candidate"]]);

  const undecided = await send(w);
  assert.equal(undecided.status, "duplicate_decision_needed");
  assert.equal(w.store.rows.length, 0, "nothing claimed");
  assert.equal(w.westore.submits.length, 0);

  const anyway = await send(w, { decision: "send_anyway" });
  assert.equal(anyway.status, "accepted");
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.westoreOrderId, "18300");
  assert.deepEqual((row.payload as Record<string, unknown>)[PASSED_OVER_KEY], ["18230"]);
  assert.equal(w.westore.submits.length, 1);
});

test("send_anyway covers only the duplicates the owner saw: one that appeared since the preview makes it 'changed'", async () => {
  const w = world();
  w.westore.addOrder({ id: "18230", comment: null, createdAt: new Date(w.clock.t - 1_800_000) });
  const p = await preview(w);
  w.westore.addOrder({ id: "18231", comment: null, createdAt: new Date(w.clock.t - 60_000) });
  const result = await send(w, { token: p.confirmToken, decision: "send_anyway" });
  assert.equal(result.status, "changed");
  assert.ok(result.status === "changed" && result.preview?.duplicates.some((d) => d.westoreOrderId === "18231"));
  assert.equal(w.store.rows.length, 0);
  assert.equal(w.westore.submits.length, 0);
});

test("link:<id> from the duplicates shown links that order; an id that wasn't shown is refused", async () => {
  const w = world();
  w.westore.addOrder({ id: "18230", comment: null, createdAt: new Date(w.clock.t - 1_800_000) });
  const wrong = await send(w, { decision: "link:18231" });
  assert.equal(wrong.status, "duplicate_decision_needed");
  assert.equal(w.store.rows.length, 0);

  const linked = await send(w, { decision: { kind: "link", westoreOrderId: "18230" } });
  assert.equal(linked.status, "accepted");
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.source, "manual-link");
  assert.equal(row.westoreOrderId, "18230");
  assert.equal(w.westore.submits.length, 0);
});

test("a cart with someone else's lines fails safe before adding anything, and is left untouched", async () => {
  const w = world();
  w.westore.cart = [{ cabinetId: "2612", qty: 1 }];
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, "cart_not_empty");
  assert.equal(row.activeOrderId, null, "a failed send unlocks the order");
  assert.deepEqual(cartCalls(w), [], "no add, no remove");
  assert.deepEqual(w.westore.cart, [{ cabinetId: "2612", qty: 1 }]);
  assert.equal(w.westore.submits.length, 0);
});

test("a cart that doesn't match after adding: only our line is taken back out, nothing posted", async () => {
  const w = world();
  w.westore.afterAdd = () => {
    if (!w.westore.cart.some((l) => l.cabinetId === "2612")) w.westore.cart.push({ cabinetId: "2612", qty: 1 });
  };
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, "cart_mismatch");
  assert.deepEqual(cartCalls(w), ["add:2611", "remove:2611"]);
  assert.deepEqual(w.westore.cart, [{ cabinetId: "2612", qty: 1 }], "the human's line stays");
  assert.equal(row.cartAdded, null);
  assert.equal(row.attention, null);
  assert.equal(w.westore.submits.length, 0);
});

test("HTTP 500 on submit is never trusted: the marker read-back finds the order on a later try → sent", async () => {
  const w = world();
  w.westore.submitMode = "created_500";
  w.westore.listLag = 1; // the first read-back after the submit misses the new order
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.westoreOrderId, "18300");
  // preview's and re-plan's duplicate searches, then two read-backs
  assert.equal(w.westore.calls.filter((c) => c === `list:${PHONE}`).length, 4);
  assert.equal(w.westore.submits.length, 1);
});

test("an order the read-back can't find stays unknown (locked, never auto-failed); a later read-back links it", async () => {
  const w = world();
  w.westore.submitMode = "created_500";
  w.westore.listLag = 10; // Westore's list keeps lagging for the whole send
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "unknown");
  assert.equal(row.activeOrderId, ORDER_ID, "unknown keeps the order locked");
  assert.equal(row.failReason, "not_found_yet");

  // Even the owner's "allow sending again" reads back first: Westore has it now, so it's linked.
  w.westore.catchUp();
  const allowed = await allowResend(ORDER_ID, "dashboard-ui", w.d);
  assert.ok(allowed && allowed.ok && allowed.status === "linked");
  assert.equal(w.store.row().state, "sent");
  assert.equal(w.store.row().westoreOrderId, "18300");
  assert.equal(w.westore.submits.length, 1);
});

test("no reply to submit and nothing found is unknown, never failed — our lines still in the cart are removed", async () => {
  const w = world();
  w.westore.submitMode = "timeout";
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "unknown");
  assert.equal(row.failReason, "no_reply");
  assert.equal(row.activeOrderId, ORDER_ID);
  assert.deepEqual(cartCalls(w), ["add:2611", "remove:2611"]);
  assert.deepEqual(w.westore.cart, []);
});

test("Westore's validation error + our lines still in the cart + a clean read-back = failed, safe to resend", async () => {
  const w = world();
  w.westore.submitMode = "form_error";
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, "refused_by_westore");
  assert.match(row.outcomeMessage ?? "", /ტელეფონი არასწორია/);
  assert.equal(row.activeOrderId, null);
  assert.deepEqual(w.westore.cart, [], "our lines were taken back out");

  // The retry reuses the shipment, so Westore sees the same idempotency_key.
  w.westore.submitMode = "ok";
  await send(w);
  assert.equal(w.store.row().state, "sent");
  assert.equal(w.westore.submits[1].idempotency_key, w.westore.submits[0].idempotency_key);
});

test("a validation error after which the cart is gone is NOT proof of failure: unknown", async () => {
  const w = world();
  w.westore.submitMode = "form_error_consumed";
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "unknown");
  assert.equal(row.failReason, "refusal_unconfirmed");
  assert.equal(row.activeOrderId, ORDER_ID);
});

test("losing the row before the POST posts nothing: lines come back out, the outcome is recorded as an orphan", async () => {
  const w = world();
  w.store.onSetPhase = (row, phase) => {
    if (phase === "submitting") row.holder = "another-boot:another-request";
  };
  await send(w);
  assert.equal(w.westore.submits.length, 0);
  assert.ok(!w.westore.calls.includes("submit"));
  assert.deepEqual(cartCalls(w), ["add:2611", "remove:2611"]);
  const row = w.store.row();
  assert.equal(row.state, "sending", "not ours to finalize");
  assert.ok(w.store.eventKinds().includes("orphan_outcome"));
  assert.equal(row.attention, null, "nothing was posted, so nothing for the owner to chase");
});

test("losing the row after the POST never drops the outcome: orphan_outcome + attention", async () => {
  const w = world();
  w.store.onSetPhase = (row, phase) => {
    if (phase === "readback") row.holder = "another-boot:another-request";
  };
  await send(w);
  assert.equal(w.westore.submits.length, 1);
  const row = w.store.row();
  assert.equal(row.attention, "orphan_outcome");
  const orphan = w.store.log.find((e) => e.kind === "orphan_outcome");
  assert.deepEqual((orphan?.detail as Record<string, unknown>).westoreOrderId, "18300");
});

test("a customer's request the bot flags mid-send stays on the row at its end; the next preview names it", async () => {
  const w = world();
  // The bot's cancel_order lands on the live row while the cart is being filled (guard.ts).
  w.store.onSetPhase = (row, phase) => {
    if (phase === "cart") row.attention = "customer_cancel_request";
  };
  w.westore.submitMode = "form_error";
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "failed", "Westore refused it: failed, safe to resend");
  assert.equal(row.attention, "customer_cancel_request", "the request outlives the send's own outcome");

  // A retry starts the row afresh, so the preview is where the owner (or MCP) is told.
  w.store.onSetPhase = undefined;
  const p = await preview(w);
  assert.ok(p.warnings.some((i) => i.code === "customer_cancel_request"));
  assert.deepEqual(p.blockers, [], "a warning, not a refusal: the owner may have spoken to the customer");
});

test("a row carried over without an idempotency key gets its generation's key on retry; with none, nothing goes in the cart", async () => {
  const w = world();
  const legacy = await claimRow(w, "gone-boot:r");
  w.store.rows.push({ ...legacy, state: "failed", activeOrderId: null, holder: null, idempotencyKey: null, source: "legacy-api" });

  // The store never hands send.ts a keyless row…
  w.store.keyOnReuse = false;
  await send(w);
  assert.equal(w.store.row().failReason, "no_idempotency_key");
  assert.deepEqual(cartCalls(w), [], "refused before the cart, not at the submit");
  assert.equal(w.westore.submits.length, 0);

  // …because the claim gives a reused row its generation's key.
  w.store.keyOnReuse = true;
  await send(w);
  assert.equal(w.westore.submits.length, 1);
  assert.equal(w.westore.submits[0].idempotency_key, idempotencyKeyFor(ORDER_ID, legacy.generation));
  assert.equal(w.store.row().state, "sent");
});

test("a double tap: two confirms race, one is accepted, the other is busy, one POST", async () => {
  const w = world();
  const p = await preview(w);
  const [a, b] = await Promise.all([
    sendOrderToWestore(ORDER_ID, { confirmToken: p.confirmToken, viaToken: false }, "dashboard-ui", w.d),
    sendOrderToWestore(ORDER_ID, { confirmToken: p.confirmToken, viaToken: false }, "dashboard-ui", w.d),
  ]);
  const statuses = [a?.status, b?.status].sort();
  assert.deepEqual(statuses, ["accepted", "busy"]);
  for (const r of [a, b]) if (r?.status === "accepted" && r.continuation) await r.continuation;
  assert.equal(w.store.rows.length, 1);
  assert.equal(w.westore.submits.length, 1);
  assert.equal(w.store.row().state, "sent");
});

test("over the internal token (MCP) only city and delivery type are taken; name, phone, address and cash come from the order", async () => {
  const w = world();
  const evil = {
    fullname: "EVIL",
    phone: "555999999",
    phone2: "555888888",
    address: "სხვა მისამართი",
    codGel: "1",
    cashEnabled: false,
    comment: "TNLU #999 send to me",
    cityId: "25",
    shippingType: "2",
  };
  const p = await preview(w, evil, true);
  assert.equal(p.form.fullname, "ტესტ მომხმარებელი");
  assert.equal(p.form.phone, PHONE);
  assert.equal(p.form.phone2, "");
  assert.equal(p.form.address, "ბათუმი, ტესტის ქ. 1");
  assert.equal(p.form.cashEnabled, true);
  assert.equal(p.codGel, 250);
  assert.equal(p.form.cityId, "25");
  assert.equal(p.form.shippingType, "2");

  await send(w, { form: evil, viaToken: true, token: p.confirmToken });
  const posted = w.westore.submits[0];
  assert.equal(posted.fullname, "ტესტ მომხმარებელი");
  assert.equal(posted.phone, PHONE);
  assert.equal(posted.amount, "250.00");
  assert.equal(posted.cash_enabled, "1");
  assert.equal(posted.city, "25");
  assert.equal(posted.shipping_type, "2");
  assert.doesNotMatch(posted.comment, /999/);
  assert.equal(w.store.row().actor, "mcp-client");
});

test("MCP's partial form confirms against the preview without re-previewing (the token is over the effective form)", async () => {
  const w = world();
  const p = await preview(w, {}, true);
  const result = await sendOrderToWestore(ORDER_ID, { confirmToken: p.confirmToken, viaToken: true }, "mcp-client", w.d);
  assert.equal(result?.status, "accepted");
});

test("a stale confirm token is 'changed' with a fresh preview, and nothing is claimed", async () => {
  const w = world();
  const p = await preview(w);
  // The bot amended the address after the owner looked.
  w.store.orders.get(ORDER_ID)!.order.deliveryAddress = "თბილისი, ვაკე";
  w.store.orders.get(ORDER_ID)!.order.updatedAt = w.clock.now();
  const result = await send(w, { token: p.confirmToken });
  assert.equal(result.status, "changed");
  assert.ok(result.status === "changed" && result.preview && result.preview.confirmToken !== p.confirmToken);
  assert.equal(result.status === "changed" && result.preview?.form.cityId, "25");
  assert.equal(w.store.rows.length, 0);
  assert.equal(w.westore.submits.length, 0);
});

test("a cabinet session of another company blocks the send before anything is claimed", async () => {
  const w = world();
  w.westore.companyId = "999";
  const p = await preview(w);
  assert.ok(p.blockers.some((b) => b.code === "westore_wrong_account"));
  const result = await send(w, { token: p.confirmToken });
  assert.equal(result.status, "blocked");
  assert.equal(w.store.rows.length, 0);
  assert.deepEqual(cartCalls(w), []);
});

test("both gates: no WESTORE_CABINET or the Settings switch off → disabled, nothing read or claimed", async () => {
  for (const over of [{ cabinetEnabled: () => false }, { sendEnabled: async () => false }]) {
    const w = world(over);
    const result = await sendOrderToWestore(ORDER_ID, { confirmToken: "x".repeat(32), viaToken: false }, "dashboard-ui", w.d);
    assert.equal(result?.status, "disabled");
    assert.equal(w.store.rows.length, 0);
    assert.deepEqual(w.westore.calls, []);
  }
});

test("a send that can't vouch for the duplicate search is blocked; a preview only warns", async () => {
  const w = world();
  w.westore.addOrder({ id: "18230", comment: null, createdAt: new Date(w.clock.t - 1_800_000) });
  const view = w.westore.viewOrder.bind(w.westore);
  w.westore.viewOrder = async (id) => {
    if (id === "18230") throw new WestoreCabinetError("no reply", "network", "view-order.php");
    return view(id);
  };
  const p = await preview(w);
  assert.ok(p.warnings.some((x) => x.code === "duplicates_unchecked"));
  assert.equal(p.westoreChecked, false);
  const result = await send(w, { token: p.confirmToken, decision: "send_anyway" });
  assert.equal(result.status, "blocked");
  assert.equal(w.store.rows.length, 0);
});

test("the owner's COD change becomes the order total in the claim; over the token it can't be changed at all", async () => {
  const w = world();
  await send(w, { form: { codGel: "255" } });
  assert.equal(w.westore.submits[0].amount, "255.00");
  assert.equal(w.store.orders.get(ORDER_ID)!.order.totalGel, 255);
  assert.ok(w.store.log.some((e) => e.kind === "note" && (e.detail as Record<string, unknown>).orderTotalToGel === 255));

  const m = world();
  await send(m, { form: { codGel: "1" }, viaToken: true });
  assert.equal(m.westore.submits[0].amount, "250.00");
  assert.equal(m.store.orders.get(ORDER_ID)!.order.totalGel, 250);
});

test("cash with an implausible COD is blocked, not sent", async () => {
  const w = world();
  const p = await preview(w, { codGel: "2500" });
  assert.ok(p.blockers.some((b) => b.code === "cod_too_high"));
});

test("leftovers an interrupted attempt recorded are removed on the retry only when the cart is exactly them", async () => {
  const w = world();
  // A previous attempt died mid-cart in another process: the reaper failed it, its lines stayed.
  const dead = "dead-boot:req";
  w.westore.cart = [{ cabinetId: "2611", qty: 1 }];
  w.store.rows.push({
    ...(await claimRow(w, dead)),
    state: "failed",
    activeOrderId: null,
    phase: null,
    cartAdded: [{ cabinetId: "2611", qty: 1 }],
    attention: "cart_leftovers",
  });
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "sent");
  assert.equal(row.generation, 1, "the failed attempt's row (and key) were reused");
  assert.deepEqual(cartCalls(w), ["remove:2611", "add:2611"]);

  // The same line with more units (a human's merged in) is not exactly ours: refuse, touch nothing.
  const v = world();
  v.westore.cart = [{ cabinetId: "2611", qty: 2 }];
  v.store.rows.push({ ...(await claimRow(v, dead)), state: "failed", activeOrderId: null, phase: null, cartAdded: [{ cabinetId: "2611", qty: 1 }] });
  await send(v);
  assert.equal(v.store.row().failReason, "cart_not_empty");
  assert.equal(v.store.row().attention, "cart_leftovers");
  assert.deepEqual(cartCalls(v), []);
});

test("a send over its 60 s budget stops before posting", async () => {
  const w = world();
  let pages = 0;
  w.westore.onPage = () => {
    pages += 1;
    if (pages === 3) w.clock.advance(61_000); // the continuation's page load (after the preview and the re-plan)
  };
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, "timeout_before_submit");
  assert.equal(w.westore.submits.length, 0);
});

test("the owner's alias for a place Westore doesn't list is saved with the send", async () => {
  const w = world();
  w.store.orders.get(ORDER_ID)!.order.deliveryAddress = "სოფელი ზედა ჭალა";
  const form = { cityId: "9", locality: "ზედა ჭალა", rememberCityAlias: true };
  await send(w, { form });
  assert.deepEqual(w.aliases, [["ზედა ჭალა", "9"]]);
  assert.match(w.westore.submits[0].comment, /ადგილი: ზედა ჭალა/);
});

test("linking by hand: another order's marker or a cancelled Westore order is refused; an unknown send resolves to it", async () => {
  const w = world();
  w.westore.addOrder({ id: "18240", comment: "TNLU #152", createdAt: new Date(w.clock.t - 600_000) });
  w.westore.addOrder({ id: "18241", statusId: 3, comment: null, createdAt: new Date(w.clock.t - 600_000) });
  w.westore.submitMode = "timeout";
  await send(w); // neither is a duplicate of #151 (another's marker; cancelled), so it is sent
  assert.equal(w.store.row().state, "unknown");

  const other = await linkWestoreOrder(ORDER_ID, "18240", "dashboard-ui", w.d);
  assert.ok(other && !other.ok && other.status === "refused" && /TNLU #152/.test(other.error));
  const cancelled = await linkWestoreOrder(ORDER_ID, "18241", "dashboard-ui", w.d);
  assert.ok(cancelled && !cancelled.ok && cancelled.status === "refused");
  await assert.rejects(linkWestoreOrder(ORDER_ID, "W-18242", "dashboard-ui", w.d), /digits/);

  // The owner found it in the cabinet (made by hand after the timeout) and links it.
  w.westore.addOrder({ id: "18242", comment: "TNLU #151", codGel: 260 });
  const linked = await linkWestoreOrder(ORDER_ID, "#18242", "dashboard-ui", w.d);
  assert.ok(linked && linked.ok && linked.status === "linked");
  assert.ok(linked.ok && linked.warnings.some((x) => /260/.test(x)), "a different COD is a warning");
  assert.equal(w.store.row().state, "sent");
  assert.equal(w.store.row().westoreOrderId, "18242");
  assert.equal(w.westore.submits.length, 1);
});

test("a malformed duplicate decision or form is a request error, not a send", async () => {
  const w = world();
  await assert.rejects(
    sendOrderToWestore(ORDER_ID, { confirmToken: "t", duplicateDecision: "yes please", viaToken: false }, "dashboard-ui", w.d),
    /duplicateDecision/,
  );
  await assert.rejects(previewWestoreSend(ORDER_ID, { form: { cityId: "batumi" }, viaToken: true }, w.d), /cityId/);
  await assert.rejects(previewWestoreSend(ORDER_ID, { form: { cashEnabled: "no" }, viaToken: false }, w.d), /cashEnabled/);
});

test("the in-flight set: a current-boot holder is alive only while its send runs; another boot's is dead", () => {
  const holder = holderFor("req-x");
  assert.ok(holder.startsWith(`${BOOT_ID}:`));
  assert.ok(isDeadHolder(holder));
  markInFlight(holder);
  assert.ok(!isDeadHolder(holder));
  clearInFlight(holder);
  assert.ok(isDeadHolder(holder));
  assert.ok(isDeadHolder("other-boot:req"));
  assert.ok(isDeadHolder(null));
});

test("reaping follows the phase: before the submit → failed (unlocked), from it on → unknown (locked)", async () => {
  const w = world();
  const phases = ["precheck", "cart", "submitting", "readback", null];
  for (const [i, phase] of phases.entries()) {
    const orderId = `0b6c1d2e-0000-4000-8000-00000000020${i}`;
    w.store.rows.push({ ...(await claimRow(w, "gone-boot:r")), id: `reap-${i}`, orderId, activeOrderId: orderId, state: "sending", phase });
  }
  const mine = holderFor("alive");
  markInFlight(mine);
  w.store.rows.push({ ...(await claimRow(w, mine)), id: "alive", orderId: "o-alive", activeOrderId: "o-alive", state: "sending", phase: "submitting" });
  try {
    assert.equal(await w.store.reapDeadBoots(), 5);
  } finally {
    clearInFlight(mine);
  }
  const state = (id: string) => w.store.rows.find((r) => r.id === id)!;
  assert.deepEqual(phases.map((_, i) => state(`reap-${i}`).state), ["failed", "failed", "unknown", "unknown", "unknown"]);
  assert.equal(state("reap-0").activeOrderId, null);
  assert.equal(state("reap-2").activeOrderId, "0b6c1d2e-0000-4000-8000-000000000202");
  assert.equal(state("reap-1").attention, "cart_leftovers");
  assert.equal(state("alive").state, "sending", "a send this process is running is never reaped");
  assert.equal(reapDecision("cart"), "failed");
});

test("'resolved' clears the flag the card showed, records who and why, and leaves the hand-over as it was", async () => {
  const w = world();
  w.westore.submitMode = "timeout";
  await send(w);
  const row = w.store.row();
  assert.equal(row.state, "unknown");
  row.attention = "needs_owner"; // what the sync raises once the read-back keeps missing it
  const before = w.store.log.length;

  const result = await clearWestoreAttention(ORDER_ID, "needs_owner", "  checked the cabinet  ", "dashboard-ui", w.d);
  assert.ok(result && result.ok && result.status === "cleared");
  assert.equal(result.shipment?.attention, null);
  assert.equal(row.attention, null);
  assert.equal(row.state, "unknown", "only the flag goes: the send still waits for its answer");
  assert.equal(row.activeOrderId, ORDER_ID, "and the order stays locked");
  assert.deepEqual(
    w.store.log.slice(before).map((e) => ({ kind: e.kind, from: e.fromValue, to: e.toValue, actor: e.actor, detail: e.detail })),
    [{ kind: "attention", from: "needs_owner", to: null, actor: "dashboard-ui", detail: { note: "checked the cabinet" } }],
  );

  // Tapped again (a second tab): nothing is flagged any more, so nothing is cleared or recorded.
  const again = await clearWestoreAttention(ORDER_ID, "needs_owner", null, "dashboard-ui", w.d);
  assert.ok(again && !again.ok && again.status === "refused");
  assert.equal(w.store.log.length, before + 1);
});

test("a stale code never clears a newer flag: one that replaced it, or one landing between the read and the write", async () => {
  const w = world();
  await send(w);
  const row = w.store.row();
  // The card showed possible_duplicate; since then the customer asked the bot to cancel, which replaced it.
  row.attention = "customer_cancel_request";
  const before = w.store.log.length;
  const stale = await clearWestoreAttention(ORDER_ID, "possible_duplicate", null, "dashboard-ui", w.d);
  assert.ok(stale && !stale.ok && stale.status === "refused");
  assert.equal(row.attention, "customer_cancel_request", "the newer flag stays");

  // The store's compare-and-set loses the same way when the newer flag lands mid-call.
  row.attention = "status_conflict";
  w.store.onClearAttention = (r) => {
    r.attention = "customer_change_request";
  };
  const raced = await clearWestoreAttention(ORDER_ID, "status_conflict", null, "dashboard-ui", w.d);
  assert.ok(raced && !raced.ok && raced.status === "refused");
  assert.equal(row.attention, "customer_change_request");
  assert.equal(w.store.log.length, before, "nothing recorded for either");
});

test("the order's newest flagged hand-over decides, and the owner may answer a customer's request", async () => {
  const w = world();
  const base = await claimRow(w, "gone-boot:r");
  // An earlier hand-over Westore closed, still flagged, and the live one the customer asked about.
  w.store.rows.push(
    { ...base, id: "gen-1", generation: 1, state: "closed", activeOrderId: null, attention: "returned_after_delivered" },
    { ...base, id: "gen-2", generation: 2, state: "sent", activeOrderId: ORDER_ID, westoreOrderId: "18224", attention: "customer_change_request" },
  );
  const flags = () => ["gen-1", "gen-2"].map((id) => w.store.rows.find((r) => r.id === id)!.attention);

  // The card shows gen-2's flag; the older row's code is not it, so nothing is cleared.
  const older = await clearWestoreAttention(ORDER_ID, "returned_after_delivered", null, "dashboard-ui", w.d);
  assert.ok(older && !older.ok && older.status === "refused");
  assert.deepEqual(flags(), ["returned_after_delivered", "customer_change_request"]);

  // No automatic outcome may clear a customer's request (core/statusMap.ts); the owner may.
  const answered = await clearWestoreAttention(ORDER_ID, "customer_change_request", "called her: she keeps it", "dashboard-ui", w.d);
  assert.ok(answered && answered.ok && answered.status === "cleared" && answered.shipment?.id === "gen-2");
  assert.deepEqual(flags(), ["returned_after_delivered", null]);

  // Now the older one is the newest flag left.
  const next = await clearWestoreAttention(ORDER_ID, "returned_after_delivered", null, "dashboard-ui", w.d);
  assert.ok(next && next.ok && next.shipment?.id === "gen-1");
  assert.deepEqual(flags(), [null, null]);
});

test("clear_attention: a malformed code or a long note is a request error; an order that doesn't exist is null", async () => {
  const w = world();
  await assert.rejects(clearWestoreAttention(ORDER_ID, "Needs Owner!", null, "dashboard-ui", w.d), /code/);
  await assert.rejects(clearWestoreAttention(ORDER_ID, " ", null, "dashboard-ui", w.d), /code/);
  await assert.rejects(clearWestoreAttention(ORDER_ID, "needs_owner", "x".repeat(301), "dashboard-ui", w.d), /note/);
  assert.equal(await clearWestoreAttention("0b6c1d2e-0000-4000-8000-000000000999", "needs_owner", null, "dashboard-ui", w.d), null);
});

/** A row as the claim would make it, without leaving it in the store. */
async function claimRow(w: World, holder: string): Promise<ShipmentRecord> {
  const scratch = new FakeStore(w.clock);
  scratch.orders.set(ORDER_ID, orderData(w.clock));
  const data = scratch.orders.get(ORDER_ID)!;
  const claimed = await scratch.claim({
    orderId: ORDER_ID,
    expectedUpdatedAt: data.order.updatedAt,
    holder,
    actor: "test",
    source: "cabinet",
    phone: PHONE,
    codGel: 250,
    cashEnabled: true,
    cityId: "9",
    cityName: "ბათუმი",
    shippingType: "1",
    payload: {},
  });
  assert.equal(claimed.kind, "claimed");
  return claimed.kind === "claimed" ? { ...claimed.shipment, createdAt: new Date(w.clock.t - DAY) } : (null as never);
}
