import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { CabinetClient, OrdersFilter } from "./cabinet/actions";
import { DASHBOARD_PATH, STATS_PATH, STORAGE_PATH, VIEW_ORDER_PATH, WestoreCabinetError } from "./cabinet/http";
import {
  CabinetLayoutError,
  type OrdersListPage,
  type Parsed,
  type StockLine,
  type WestoreOrderDetail,
  type WestoreOrderRow,
  type WestoreStats,
} from "./cabinet/parse";
import { reapDecision } from "./core/outcome";
import { WESTORE_STATUSES, isCustomerRequest } from "./core/statusMap";
import { BOOT_ID, clearInFlight, isDeadHolder, markInFlight } from "./boot";
import { buildFinanceSnapshot, financePeriods, readFinanceSnapshotData, readWestoreFinance } from "./finance";
import { PASSED_OVER_KEY } from "./readback";
import {
  bindSyncOps,
  refreshShipmentForOrder,
  resolveDue,
  runLightPass,
  runWestoreSync,
  startManualWestoreSync,
  statusPatchFrom,
  statusTimeOf,
  syncWindowStart,
  type ApplyTnluStatus,
  type PendingOrder,
  type StatusPatch,
  type SyncDb,
  type SyncDeps,
  type SyncOps,
  type WestoreSyncSummary,
  type WestoreUnlinkedSnapshotData,
} from "./sync";
import type { LinkInput, LinkResult, ShipmentEventInput, ShipmentEventRecord, ShipmentRecord } from "./shipments";

// The status sync against an in-memory database (the Prisma store's compare-and-sets, emulated)
// and a Westore cabinet that is either scripted or serves the real, redacted cabinet pages through
// the real parsers. Nothing here touches the network or a database.

const PHONE = "555000001";
const OTHER_PHONE = "555000002";
const MIN = 60_000;
const DAY = 86_400_000;

const fixture = (name: string) => readFileSync(path.join(__dirname, "cabinet", "__fixtures__", name), "utf8");
const DASHBOARD = fixture("dashboard.html");
const DASHBOARD_Q_ID = fixture("dashboard-q-id.html");
const VIEW_ORDER = fixture("view-order.html");
const STATS = fixture("stats.html");
const STORAGE = fixture("storage.html");

/** A fixture edit that must apply: one that silently missed would prove nothing. */
function edit(html: string, from: string | RegExp, to: string): string {
  const out = html.replace(from, to);
  assert.notEqual(out, html, `fixture edit did not apply: ${String(from)}`);
  return out;
}

// Globally unique ids: the refresh throttle and the sync guard live on globalThis, across tests.
let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

class Clock {
  t: number;
  constructor(iso = "2026-11-10T10:00:00Z") {
    this.t = new Date(iso).getTime();
  }
  now = () => new Date(this.t);
  advance(ms: number) {
    this.t += ms;
  }
}

// ─── the database ───────────────────────────────────────────────────────────────────────────

type FakeOrderRow = { id: string; orderNumber: number; status: string; customerPhone: string | null; totalGel: number; createdAt: Date; deliveredAt: Date | null };
type Run = { id: string; trigger: string; startedAt: Date; status: string; finishedAt: Date | null; recordsSynced: number; errorMessage: string | null; rawLog: Record<string, unknown> | null };
type StatusCall = { orderId: string; status: string; actor: string; opts: Parameters<ApplyTnluStatus>[3] };

class FakeDb implements SyncDb {
  rows: ShipmentRecord[] = [];
  log: ShipmentEventRecord[] = [];
  orders = new Map<string, FakeOrderRow>();
  snapshots: { kind: string; capturedAt: Date; data: unknown }[] = [];
  runs: Run[] = [];
  statusCalls: StatusCall[] = [];

  constructor(readonly clock: Clock) {}

  // helpers
  order(o: Partial<FakeOrderRow> & { orderNumber: number }): FakeOrderRow {
    const row: FakeOrderRow = {
      id: nextId("order"),
      status: "pending",
      customerPhone: `+995 ${PHONE}`,
      totalGel: 250,
      createdAt: new Date(this.clock.t - DAY),
      deliveredAt: null,
      ...o,
    };
    this.orders.set(row.id, row);
    return row;
  }

  ship(over: Partial<ShipmentRecord> & { orderId: string; orderNumber: number }): ShipmentRecord {
    const state = over.state ?? "sent";
    const now = this.clock.now();
    const row: ShipmentRecord = {
      id: nextId("ship"),
      activeOrderId: ["sending", "unknown", "sent"].includes(state) ? over.orderId : null,
      state,
      phase: null,
      holder: null,
      source: "cabinet",
      generation: 1,
      idempotencyKey: null,
      westoreOrderId: null,
      westoreStatusId: null,
      westoreStatus: null,
      westoreStatusAt: null,
      returning: false,
      trackingNumber: null,
      deliveryTariffGel: null,
      phone: PHONE,
      codGel: 250,
      cashEnabled: true,
      cityId: "9",
      cityName: "ბათუმი",
      shippingType: "1",
      payload: null,
      cartAdded: null,
      outcomeMessage: null,
      failReason: null,
      attention: null,
      resolveAttempts: 0,
      sendStartedAt: new Date(this.clock.t - DAY),
      lastCheckedAt: null,
      tnluStatusApplied: null,
      actor: "test",
      createdAt: new Date(this.clock.t - DAY),
      updatedAt: now,
      ...over,
    };
    this.rows.push(row);
    return row;
  }

  get(id: string): ShipmentRecord {
    const row = this.rows.find((r) => r.id === id);
    assert.ok(row, `no shipment ${id}`);
    return row;
  }

  kinds(shipmentId: string): string[] {
    return this.log.filter((e) => e.shipmentId === shipmentId).map((e) => e.kind);
  }

  #event(shipmentId: string, e: ShipmentEventInput) {
    this.log.push({
      id: nextId("ev"),
      shipmentId,
      at: this.clock.now(),
      kind: e.kind,
      fromValue: e.fromValue ?? null,
      toValue: e.toValue ?? null,
      actor: e.actor,
      detail: e.detail ?? null,
    });
  }

  #copy<T>(value: T): T {
    return structuredClone(value);
  }

  // the store (shipments.ts) part
  async reapDeadBoots(filter: { orderId?: string; shipmentIds?: string[] } = {}) {
    let reaped = 0;
    for (const row of this.rows) {
      if (row.state !== "sending" || (filter.orderId && row.orderId !== filter.orderId)) continue;
      if (!isDeadHolder(row.holder)) continue;
      const to = reapDecision(row.phase);
      row.state = to;
      if (to === "failed") row.activeOrderId = null;
      this.#event(row.id, { kind: "state", fromValue: "sending", toValue: to, actor: "westore-reaper" });
      reaped += 1;
    }
    return reaped;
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
      westoreStatusAt: input.westoreStatusAt,
      failReason: null,
      // Like shipments.ts: the send's own codes are answered; a customer's request stays.
      attention: isCustomerRequest(row.attention) ? row.attention : null,
      lastCheckedAt: this.clock.now(),
    });
    this.#event(id, { kind: "link", fromValue: "unknown", toValue: input.westoreOrderId, actor: input.actor });
    return { kind: "linked", shipment: this.#copy(row) };
  }

  async linkNew(input: LinkInput): Promise<LinkResult> {
    const order = this.orders.get(input.orderId);
    if (!order || order.status !== "pending") return { kind: "blocked", message: "not pending" };
    if (this.rows.some((r) => r.activeOrderId === input.orderId)) return { kind: "blocked", message: "live" };
    if (this.rows.some((r) => r.westoreOrderId === input.westoreOrderId)) return { kind: "taken", message: "taken" };
    const row = this.ship({
      orderId: input.orderId,
      orderNumber: order.orderNumber,
      state: "sent",
      source: input.source,
      westoreOrderId: input.westoreOrderId,
      westoreStatusId: input.westoreStatusId,
      westoreStatus: input.westoreStatus,
      westoreStatusAt: input.westoreStatusAt,
      phone: input.phone,
      codGel: input.codGel,
      cityName: input.cityName,
      sendStartedAt: null,
      createdAt: this.clock.now(),
      lastCheckedAt: this.clock.now(),
      actor: input.actor,
    });
    this.#event(row.id, { kind: "link", toValue: input.westoreOrderId, actor: input.actor, detail: input.detail ?? null });
    return { kind: "linked", shipment: this.#copy(row) };
  }

  async claimedWestoreIds(orderId: string, exceptShipmentId: string | null = null) {
    const held = this.rows.filter((r) => r.westoreOrderId && r.id !== exceptShipmentId).map((r) => r.westoreOrderId!);
    const mine = new Set(this.rows.filter((r) => r.orderId === orderId).map((r) => r.id));
    const unlinked = this.log.filter((e) => e.kind === "unlink" && mine.has(e.shipmentId) && e.fromValue).map((e) => e.fromValue!);
    return new Set([...held, ...unlinked]);
  }

  async addEvent(shipmentId: string, event: ShipmentEventInput) {
    this.#event(shipmentId, event);
  }

  async latestShipment(orderId: string) {
    const mine = this.rows.filter((r) => r.orderId === orderId).sort((a, b) => b.generation - a.generation);
    return mine[0] ? this.#copy(mine[0]) : null;
  }

  async events(orderId: string) {
    const ids = new Set(this.rows.filter((r) => r.orderId === orderId).map((r) => r.id));
    return this.log.filter((e) => ids.has(e.shipmentId)).reverse();
  }

  // SyncDb
  async startRun(trigger: string, at: Date) {
    const run: Run = { id: nextId("run"), trigger, startedAt: at, status: "running", finishedAt: null, recordsSynced: 0, errorMessage: null, rawLog: null };
    this.runs.push(run);
    return run.id;
  }

  async finishRun(id: string, result: { status: string; recordsSynced: number; errorMessage: string | null; rawLog: Record<string, unknown> }, at: Date) {
    const run = this.runs.find((r) => r.id === id)!;
    Object.assign(run, { ...result, finishedAt: at });
  }

  async lastRunStartedAt() {
    return this.runs.at(-1)?.startedAt ?? null;
  }

  async orderExists(orderId: string) {
    return this.orders.has(orderId);
  }

  async shipment(id: string) {
    const row = this.rows.find((r) => r.id === id);
    return row ? this.#copy(row) : null;
  }

  async unknownShipments() {
    return this.rows.filter((r) => r.state === "unknown").map((r) => this.#copy(r));
  }

  async trackedShipments(since: Date) {
    return this.rows
      .filter(
        (r) =>
          r.westoreOrderId &&
          (r.state === "sent" ||
            (["delivered", "closed"].includes(r.state) && (r.westoreStatusAt ?? r.createdAt).getTime() >= since.getTime())),
      )
      .map((r) => this.#copy(r));
  }

  async noteResolveAttempt(id: string, at: Date, flag: { code: string; event: ShipmentEventInput } | null) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.state !== "unknown") return;
    row.resolveAttempts += 1;
    row.lastCheckedAt = at;
    if (flag && row.attention === null) {
      row.attention = flag.code;
      this.#event(id, flag.event);
    }
  }

  async updateStatus(id: string, westoreOrderId: string, patch: StatusPatch, event: ShipmentEventInput | null, at: Date) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.westoreOrderId !== westoreOrderId || !["sent", "delivered", "closed"].includes(row.state)) return false;
    Object.assign(row, patch, { lastCheckedAt: at });
    if (event) this.#event(id, event);
    return true;
  }

  async touchChecked(ids: string[], at: Date) {
    for (const row of this.rows) if (ids.includes(row.id)) row.lastCheckedAt = at;
  }

  async closeShipment(id: string, to: "delivered" | "closed", patch: { tnluStatusApplied?: string }, events: ShipmentEventInput[]) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.state !== "sent") return false;
    Object.assign(row, { state: to, activeOrderId: null, phase: null, ...(patch.tnluStatusApplied ? { tnluStatusApplied: patch.tnluStatusApplied } : {}) });
    for (const e of events) this.#event(id, e);
    return true;
  }

  async setAttention(id: string, code: string, event: ShipmentEventInput) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.attention !== null) return false;
    row.attention = code;
    this.#event(id, event);
    return true;
  }

  async lastEvent(shipmentId: string, kind: string) {
    return [...this.log].reverse().find((e) => e.shipmentId === shipmentId && e.kind === kind) ?? null;
  }

  async orderStatuses(orderIds: string[]) {
    return new Map(orderIds.filter((id) => this.orders.has(id)).map((id) => [id, this.orders.get(id)!.status]));
  }

  async pendingUnshippedOrders(): Promise<PendingOrder[]> {
    const live = new Set(this.rows.map((r) => r.activeOrderId).filter(Boolean));
    return [...this.orders.values()]
      .filter((o) => o.status === "pending" && !live.has(o.id))
      .map((o) => ({ id: o.id, orderNumber: o.orderNumber, phone: o.customerPhone, totalGel: o.totalGel, createdAt: o.createdAt }));
  }

  async claimedIds() {
    const held = this.rows.filter((r) => r.westoreOrderId).map((r) => r.westoreOrderId!);
    const unlinked = this.log.filter((e) => e.kind === "unlink" && e.fromValue).map((e) => e.fromValue!);
    const passed = this.rows.flatMap((r) => {
      const ids = (r.payload as Record<string, unknown> | null)?.[PASSED_OVER_KEY];
      return Array.isArray(ids) ? (ids as string[]) : [];
    });
    return new Set([...held, ...unlinked, ...passed]);
  }

  async latestSnapshot(kind: string) {
    const rows = this.snapshots.filter((s) => s.kind === kind);
    const row = rows.at(-1);
    return row ? { capturedAt: row.capturedAt, data: structuredClone(row.data) } : null;
  }

  async saveSnapshot(kind: string, data: unknown, at: Date, prune: { before?: Date; keepLatestOnly?: boolean }) {
    if (prune.keepLatestOnly) this.snapshots = this.snapshots.filter((s) => s.kind !== kind);
    else if (prune.before) this.snapshots = this.snapshots.filter((s) => s.kind !== kind || s.capturedAt >= prune.before!);
    this.snapshots.push({ kind, capturedAt: at, data: structuredClone(data) });
  }

  // lib/sales/orders.ts setOrderStatus, as far as the sync relies on it
  setOrderStatus: ApplyTnluStatus = async (orderId, status, actor, opts) => {
    this.statusCalls.push({ orderId, status, actor, opts });
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`No order with id ${orderId}.`);
    if (order.status === status) return { status };
    if (opts.onlyFrom && !(opts.onlyFrom as string[]).includes(order.status)) return { status: order.status, skipped: true };
    if (status === "cancelled" && !opts.allowLiveShipment && this.rows.some((r) => r.activeOrderId === orderId)) {
      throw new Error("locked by a live shipment");
    }
    order.status = status;
    if (status === "delivered") order.deliveredAt = opts.at ?? this.clock.now();
    return { status };
  };
}

// ─── a scripted Westore ─────────────────────────────────────────────────────────────────────

type FakeOrder = {
  id: string;
  createdAt: Date;
  statusId: number | null;
  statusLabel: string;
  phone: string;
  codGel: number;
  comment: string | null;
  history: { label: string; statusId: number | null; at: Date }[];
  tariff: number | null;
  tracking: string | null;
};

const statusLabel = (id: number) => WESTORE_STATUSES[id].label;

function stats(from: string, to: string, codGel = 0): WestoreStats {
  return {
    from,
    to,
    totalOrders: 1,
    completedOrders: codGel > 0 ? 1 : 0,
    codGel,
    commissionPct: 3,
    commissionGel: Math.round(codGel * 3) / 100,
    payoutGel: codGel - Math.round(codGel * 3) / 100,
    deliveryCostGel: 0,
    statusSplit: { completed: 0, returned: 0, cancelled: 0, other: 1 },
  };
}

class FakeWestore implements SyncOps {
  orders: FakeOrder[] = [];
  calls: string[] = [];
  listError: Error | null = null;
  viewErrors = new Map<string, Error>();
  statsShown: WestoreStats | null = null;
  statsByPeriod = new Map<string, WestoreStats>();
  statsError: Error | null = null;
  storage: Parsed<StockLine> = { kind: "rows", rows: [{ name: "HD Solar Camera", number: "2026102411543800", qty: 8 }] };
  storageError: Error | null = null;
  header = { warehouseDebtGel: 11.89, transportDebtGel: 0, monthCodGel: 0, monthNetGel: 0 };

  constructor(readonly clock: Clock) {}

  add(o: Partial<FakeOrder> & { id: string; statusId?: number | null }): FakeOrder {
    const statusId = o.statusId === undefined ? 1 : o.statusId;
    const createdAt = o.createdAt ?? new Date(this.clock.t - 2 * DAY);
    const order: FakeOrder = {
      phone: PHONE,
      codGel: 250,
      comment: null,
      tariff: null,
      tracking: null,
      ...o,
      createdAt,
      statusId,
      statusLabel: o.statusLabel ?? (statusId === null ? "კურიერთან" : statusLabel(statusId)),
      history: o.history ?? [{ label: "შეკვეთა შეიქმნა", statusId: null, at: createdAt }],
    };
    this.orders.push(order);
    return order;
  }

  /** Westore moves an order on: its list label, its page's status and a timeline entry. */
  move(id: string, statusId: number, at: Date, extra: Partial<FakeOrder> = {}) {
    const o = this.orders.find((x) => x.id === id)!;
    Object.assign(o, { statusId, statusLabel: statusLabel(statusId), ...extra });
    o.history.push({ label: statusLabel(statusId), statusId, at });
  }

  #row(o: FakeOrder): WestoreOrderRow {
    return {
      westoreOrderId: o.id,
      createdAt: o.createdAt,
      cityName: "ბათუმი",
      statusLabel: o.statusLabel,
      statusId: o.statusId,
      deliveryType: "სტანდარტული",
      recipient: "ტესტ მომხმარებელი",
      phoneDigits: o.phone,
      codGel: o.codGel,
      source: "Manual • Westore Dashboard",
    };
  }

  async listOrders(filter: OrdersFilter): Promise<OrdersListPage & { complete: boolean }> {
    this.calls.push(filter.q ? `list:q=${filter.q}` : `list:from=${filter.dateFrom}`);
    if (this.listError) throw this.listError;
    const tbilisiDay = (d: Date) => new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);
    const rows = this.orders
      .filter((o) => !filter.q || o.id === filter.q || o.phone === filter.q)
      .filter((o) => filter.q || !filter.dateFrom || tbilisiDay(o.createdAt) >= filter.dateFrom)
      .map((o) => this.#row(o));
    return {
      result: rows.length ? { kind: "rows", rows } : { kind: "empty" },
      header: this.header,
      statusOptions: [],
      totalFound: rows.length,
      complete: true,
    };
  }

  async viewOrder(id: string): Promise<WestoreOrderDetail> {
    this.calls.push(`view:${id}`);
    const err = this.viewErrors.get(id);
    if (err) throw err;
    const o = this.orders.find((x) => x.id === id);
    if (!o) throw new CabinetLayoutError("view-order", { bytes: 0, title: null, markers: [] }, "the page is not the expected order");
    return {
      westoreOrderId: id,
      statusLabel: o.statusLabel,
      statusId: o.statusId,
      history: o.history.map((h) => ({ ...h })),
      deliveryTariffGel: o.tariff,
      trackingNumber: o.tracking,
      paymentMethod: "ნაღდი ანგარიშსწორება",
      items: [],
      comment: o.comment,
      codGel: o.codGel,
      recipient: "ტესტ მომხმარებელი",
      phoneDigits: o.phone,
      cityName: "ბათუმი",
      address: null,
    };
  }

  async readStats(period?: { from?: string; to?: string }): Promise<WestoreStats> {
    this.calls.push(period ? `stats:${period.from}..${period.to}` : "stats:default");
    if (this.statsError) throw this.statsError;
    if (!period) return this.statsShown ?? stats("2026-11-01", "2026-11-10", 0);
    const s = this.statsByPeriod.get(`${period.from}..${period.to}`);
    if (!s) throw new CabinetLayoutError("stats", { bytes: 0, title: null, markers: [] }, "the page reports another period than the one asked for");
    return s;
  }

  async readStorage(): Promise<Parsed<StockLine>> {
    this.calls.push("storage");
    if (this.storageError) throw this.storageError;
    return this.storage;
  }
}

// ─── wiring ─────────────────────────────────────────────────────────────────────────────────

type World = { clock: Clock; db: FakeDb; westore: FakeWestore; d: SyncDeps; apply: { on: boolean } };

function world(options: { at?: string; ops?: (w: { clock: Clock }) => SyncOps; over?: Partial<SyncDeps> } = {}): World {
  const clock = new Clock(options.at);
  const db = new FakeDb(clock);
  const westore = new FakeWestore(clock);
  const ops = options.ops ? options.ops({ clock }) : westore;
  const apply = { on: true };
  let tail: Promise<unknown> = Promise.resolve();
  const d: SyncDeps = {
    store: db,
    db,
    // One caller at a time, like the shared session in cabinet/session.ts.
    withCabinet: <T>(fn: (o: SyncOps) => Promise<T>) => {
      const run = tail.then(() => fn(ops));
      tail = run.catch(() => undefined);
      return run;
    },
    cabinetEnabled: () => true,
    accountConnected: async () => true,
    syncApplyEnabled: async () => apply.on,
    setOrderStatus: db.setOrderStatus,
    now: clock.now,
    log: () => {},
    ...options.over,
  };
  return { clock, db, westore, d, apply };
}

/** A pending TNLU order with a live shipment for Westore order `westoreId`. */
function tracked(w: World, westoreId: string, over: Partial<ShipmentRecord> = {}, order: Partial<FakeOrderRow> = {}) {
  const o = w.db.order({ orderNumber: 150 + seq, ...order });
  const s = w.db.ship({ orderId: o.id, orderNumber: o.orderNumber, westoreOrderId: westoreId, westoreStatusId: 1, westoreStatus: statusLabel(1), ...over });
  return { order: o, shipment: s };
}

async function sync(w: World, trigger: "schedule" | "manual" = "schedule"): Promise<WestoreSyncSummary> {
  return runWestoreSync({ trigger }, w.d);
}

const cabinetWrites = (calls: string[]) => calls.filter((c) => /cart|submit|post/i.test(c));

// ─── the pure rules ─────────────────────────────────────────────────────────────────────────

test("statusTimeOf: the latest entry of the status; a later unmapped entry; creation only for a new order", () => {
  const created = new Date("2026-10-29T21:08:00Z");
  const packed = new Date("2026-10-30T08:00:00Z");
  const done = new Date("2026-10-31T11:30:00Z");
  const history = [
    { label: "შეკვეთა შეიქმნა", statusId: null, at: created },
    { label: "გამზადებული", statusId: 4, at: packed },
    { label: "დასრულებული", statusId: 6, at: done },
  ];
  assert.deepEqual(statusTimeOf({ history }, 6), done);
  assert.deepEqual(statusTimeOf({ history }, 4), packed);
  // Westore words the change in a way we don't map: the latest change is still its time.
  assert.deepEqual(statusTimeOf({ history: [history[0], { label: "სტატუსი შეიცვალა", statusId: null, at: done }] }, 6), done);
  // A known OTHER status last: not this status's time.
  assert.equal(statusTimeOf({ history: history.slice(0, 2) }, 6), null);
  assert.deepEqual(statusTimeOf({ history: [history[0]] }, 1), created);
  assert.equal(statusTimeOf({ history: [history[0]] }, 2), null);
});

test("statusPatchFrom: the order page wins over the list; an unknown label moves nothing; no future times", () => {
  const now = new Date("2026-11-01T00:00:00Z");
  const detail = (statusId: number | null, label: string, at: Date): WestoreOrderDetail => ({
    westoreOrderId: "1",
    statusLabel: label,
    statusId,
    history: [
      { label: "შეკვეთა შეიქმნა", statusId: null, at: new Date("2026-10-29T00:00:00Z") },
      { label, statusId, at },
    ],
    deliveryTariffGel: 5.5,
    trackingNumber: "WS-1",
    paymentMethod: null,
    items: [],
    comment: null,
    codGel: 250,
    recipient: null,
    phoneDigits: null,
    cityName: null,
    address: null,
  });
  const at = new Date("2026-10-31T10:00:00Z");
  assert.deepEqual(statusPatchFrom(detail(6, "დასრულებული", at), { statusId: 2, statusLabel: "მუშავდება" }, now), {
    westoreStatusId: 6,
    westoreStatus: "დასრულებული",
    westoreStatusAt: at,
    trackingNumber: "WS-1",
    deliveryTariffGel: 5.5,
    returning: false,
  });
  // A label only the list's own select knows (a new status id): the list's id, which maps to nothing.
  assert.equal(statusPatchFrom(detail(null, "კურიერთან", at), { statusId: 9, statusLabel: "კურიერთან" }, now).westoreStatusId, 9);
  // The two pages disagree and the order page's label is unknown: no id, nothing moves.
  assert.equal(statusPatchFrom(detail(null, "კურიერთან", at), { statusId: 6, statusLabel: "დასრულებული" }, now).westoreStatusId, null);
  assert.equal(statusPatchFrom(detail(8, "მობრუნების მოლოდინში", at), null, now).returning, true);
  const ahead = new Date("2026-11-01T03:00:00Z");
  assert.deepEqual(statusPatchFrom(detail(6, "დასრულებული", ahead), null, now).westoreStatusAt, now);
});

test("resolveDue: every pass for half an hour, then every 10 min, then hourly — never given up", () => {
  const now = new Date("2026-11-10T10:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);
  assert.equal(resolveDue({ resolveAttempts: 0, lastCheckedAt: null }, now), true);
  assert.equal(resolveDue({ resolveAttempts: 3, lastCheckedAt: ago(1 * MIN) }, now), false);
  assert.equal(resolveDue({ resolveAttempts: 3, lastCheckedAt: ago(2 * MIN - 5_000) }, now), true);
  assert.equal(resolveDue({ resolveAttempts: 20, lastCheckedAt: ago(5 * MIN) }, now), false);
  assert.equal(resolveDue({ resolveAttempts: 20, lastCheckedAt: ago(10 * MIN) }, now), true);
  assert.equal(resolveDue({ resolveAttempts: 500, lastCheckedAt: ago(30 * MIN) }, now), false);
  assert.equal(resolveDue({ resolveAttempts: 500, lastCheckedAt: ago(60 * MIN) }, now), true);
});

test("syncWindowStart: two weeks by default, back to the earliest tracked shipment, never past 60 days", () => {
  const now = new Date("2026-11-10T10:00:00Z");
  const row = (daysAgo: number) => ({ createdAt: new Date(now.getTime() - daysAgo * DAY), sendStartedAt: null, westoreStatusAt: null });
  assert.deepEqual(syncWindowStart([], now), new Date(now.getTime() - 14 * DAY));
  assert.deepEqual(syncWindowStart([row(3), row(20)], now), new Date(now.getTime() - 20 * DAY));
  assert.deepEqual(syncWindowStart([row(90)], now), new Date(now.getTime() - 60 * DAY));
});

// ─── finance ────────────────────────────────────────────────────────────────────────────────

test("financePeriods: this Tbilisi month so far; the whole previous month on days 1–5 only", () => {
  assert.deepEqual(financePeriods(new Date("2026-10-31T12:00:00Z")), {
    current: { month: "2026-10", from: "2026-10-01", to: "2026-10-31" },
    previous: null,
  });
  // 21:30 UTC on 31 Oct is already 1 Nov in Tbilisi.
  assert.deepEqual(financePeriods(new Date("2026-10-31T21:30:00Z")).previous, { month: "2026-10", from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(financePeriods(new Date("2027-01-02T10:00:00Z")).previous, { month: "2026-12", from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(financePeriods(new Date("2028-03-05T10:00:00Z")).previous, { month: "2028-02", from: "2028-02-01", to: "2028-02-29" });
  assert.equal(financePeriods(new Date("2026-11-06T10:00:00Z")).previous, null);
});

test("the finance snapshot is exactly feed.ts's shape; months carry over, the latest 24 kept; junk is dropped", () => {
  const previous = readFinanceSnapshotData({
    header: { warehouseDebtGel: 1, transportDebtGel: 0, monthCodGel: 0, monthNetGel: 0 },
    months: {
      "2026-09": { codGel: 500, commissionPct: 3, commissionGel: 15, payoutGel: 485, deliveryCostGel: 0, completedOrders: 2, totalOrders: 2 },
      "not-a-month": { codGel: 1 },
      "2026-08": "junk",
    },
    stock: [{ number: "1", name: "x", qty: 2 }, { number: 5 }],
  });
  assert.deepEqual(Object.keys(previous!.months), ["2026-09"]);
  assert.deepEqual(previous!.stock, [{ number: "1", name: "x", qty: 2 }]);

  const fresh = { "2026-10": { codGel: 250, commissionPct: 3, commissionGel: 7.5, payoutGel: 242.5, deliveryCostGel: 0, completedOrders: 1, totalOrders: 3 } };
  const snap = buildFinanceSnapshot({ warehouseDebtGel: 11.89, transportDebtGel: 0, monthCodGel: 250, monthNetGel: 242.5 }, fresh, [{ number: "2026102411543800", name: "Cam", qty: 8 }], previous);
  assert.deepEqual(Object.keys(snap).sort(), ["header", "months", "stock"]);
  assert.deepEqual(Object.keys(snap.months), ["2026-09", "2026-10"]);
  assert.deepEqual(Object.keys(snap.months["2026-10"]).sort(), ["codGel", "commissionGel", "commissionPct", "completedOrders", "deliveryCostGel", "payoutGel", "totalOrders"]);

  const many: Record<string, (typeof fresh)["2026-10"]> = {};
  for (let i = 0; i < 30; i += 1) many[`20${24 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`] = fresh["2026-10"];
  const capped = buildFinanceSnapshot(null, many, [], null);
  assert.equal(Object.keys(capped.months).length, 24);
  assert.equal(Object.keys(capped.months)[0], "2024-07");
  assert.equal(capped.header, null);
});

test("readWestoreFinance: the page's default period when it is this month, else asked for; last month on day 1–5", async () => {
  const w = world({ at: "2026-11-03T10:00:00Z" });
  w.westore.statsShown = stats("2026-11-01", "2026-11-03", 250);
  w.westore.statsByPeriod.set("2026-10-01..2026-10-31", stats("2026-10-01", "2026-10-31", 750));
  const captured = await readWestoreFinance(w.westore, w.westore.header, null, w.clock.now());
  assert.equal(captured.kind, "captured");
  if (captured.kind !== "captured") return;
  assert.deepEqual(Object.keys(captured.data.months), ["2026-10", "2026-11"]);
  assert.equal(captured.data.months["2026-10"].codGel, 750);
  assert.deepEqual(w.westore.calls, ["stats:default", "stats:2026-10-01..2026-10-31", "storage"]);

  // The default view shows something else: this month is asked for explicitly.
  w.westore.calls = [];
  w.westore.statsShown = stats("2026-10-04", "2026-11-03", 999);
  w.westore.statsByPeriod.set("2026-11-01..2026-11-03", stats("2026-11-01", "2026-11-03", 250));
  const explicit = await readWestoreFinance(w.westore, null, null, w.clock.now());
  assert.equal(explicit.kind === "captured" && explicit.data.months["2026-11"].codGel, 250);
  assert.ok(w.westore.calls.includes("stats:2026-11-01..2026-11-03"));

  // Last month unreadable: a warning, and the earlier capture's figures stay.
  w.westore.statsByPeriod.delete("2026-10-01..2026-10-31");
  const prev = buildFinanceSnapshot(null, { "2026-10": captured.data.months["2026-10"] }, [], null);
  const carried = await readWestoreFinance(w.westore, null, prev, w.clock.now());
  assert.equal(carried.kind, "captured");
  assert.equal(carried.kind === "captured" && carried.data.months["2026-10"].codGel, 750);
  assert.deepEqual(carried.warnings, ["finance_previous_month_layout"]);

  // No stock page: nothing is captured at all, so a snapshot never vouches for stale stock.
  w.westore.storageError = new CabinetLayoutError("storage", { bytes: 0, title: null, markers: [] }, "x");
  assert.deepEqual(await readWestoreFinance(w.westore, null, prev, w.clock.now()), { kind: "failed", reason: "finance_storage_layout", warnings: ["finance_previous_month_layout"] });
});

// ─── against the real cabinet pages ─────────────────────────────────────────────────────────

/** Serves the redacted cabinet pages to the real actions and parsers; any write is a test failure. */
class FixtureCabinet implements CabinetClient {
  list = DASHBOARD;
  byQuery = DASHBOARD_Q_ID;
  view = VIEW_ORDER;
  calls: string[] = [];

  async get(pathname: string, query?: Record<string, string | number | null | undefined>): Promise<string> {
    this.calls.push(`${pathname}${query?.q ? `?q=${query.q}` : query?.id ? `?id=${query.id}` : ""}`);
    if (pathname === DASHBOARD_PATH) return query?.q ? this.byQuery : this.list;
    // The page names #18224 only: any other id makes the real parser refuse it.
    if (pathname === VIEW_ORDER_PATH) return this.view;
    if (pathname === STATS_PATH) return STATS;
    if (pathname === STORAGE_PATH) return STORAGE;
    throw new Error(`unexpected page ${pathname}`);
  }

  async postRead(): Promise<string> {
    this.calls.push("postRead");
    throw new Error("not expected: stats are read with the page's default period here");
  }

  async ajax(): Promise<string> {
    this.calls.push("ajax");
    throw new Error("the sync never touches the cart");
  }

  async postForm(): Promise<{ status: number; location: string | null; body: string }> {
    this.calls.push("postForm");
    throw new Error("the sync never posts a form");
  }
}

function fixtureWorld(at: string) {
  const cabinet = new FixtureCabinet();
  const w = world({ at, ops: () => bindSyncOps(cabinet) });
  return { ...w, cabinet };
}

test("first sync on the real pages: #151 ↔ Westore #18224 gets ახალი with its time; nothing else moves", async () => {
  const w = fixtureWorld("2026-10-30T12:00:00Z");
  // As the migration left it: linked by hand, no status read yet.
  const o = w.db.order({ orderNumber: 151, createdAt: new Date("2026-10-29T18:00:00Z") });
  const s = w.db.ship({ orderId: o.id, orderNumber: 151, source: "legacy-api", westoreOrderId: "18224", sendStartedAt: new Date("2026-10-29T20:00:00Z") });

  const summary = await sync(w);
  assert.equal(summary.status, "success", summary.error ?? "");
  const row = w.db.get(s.id);
  assert.equal(row.state, "sent");
  assert.equal(row.westoreStatusId, 1);
  assert.equal(row.westoreStatus, "ახალი");
  assert.deepEqual(row.westoreStatusAt, new Date("2026-10-29T21:08:00Z"));
  assert.equal(row.deliveryTariffGel, 0);
  assert.equal(row.trackingNumber, null);
  assert.deepEqual(w.db.kinds(s.id), ["westore_status"]);
  assert.equal(w.db.orders.get(o.id)!.status, "pending");
  assert.equal(w.db.statusCalls.length, 0);

  // Finance on the same pass: exactly the feed's shape, from the real stats and storage pages.
  const finance = w.db.snapshots.find((x) => x.kind === "finance")!.data;
  assert.deepEqual(finance, {
    header: { warehouseDebtGel: 11.89, transportDebtGel: 0, monthCodGel: 0, monthNetGel: 0 },
    months: { "2026-10": { codGel: 0, commissionPct: 3, commissionGel: 0, payoutGel: 0, deliveryCostGel: 0, completedOrders: 0, totalOrders: 1 } },
    stock: [{ number: "2026102411543800", name: "HD Outdoor & Solar Smart Security Camera", qty: 8 }],
  });
  const run = w.db.runs.at(-1)!;
  assert.equal(run.status, "success");
  assert.equal(run.recordsSynced, 1);
  assert.deepEqual(cabinetWrites(w.cabinet.calls), []);
  // Counts and codes only in the run's log: no customer data.
  assert.ok(!JSON.stringify(run.rawLog).includes(PHONE));
  assert.ok(!JSON.stringify(run.rawLog).includes("ტესტ"));

  // The next run reads only the list: nothing moved, so no order page and no finance (hourly).
  w.cabinet.calls = [];
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.deepEqual(w.cabinet.calls, ["/platform/dashboard.php"]);
});

const DELIVERED_SLIDE = `
<div class="swiper-slide">
  <div class="card pt-2 border-0 item-box text-center">
    <div class="timeline-content p-3 rounded"><p class="fw-medium mb-0">დასრულებული</p></div>
    <div class="time"><span class="badge badge-soft-secondary">31 ოქტომბერი 2026 15:30</span></div>
  </div>
</div>`;

function deliveredPages(cabinet: FixtureCabinet) {
  cabinet.list = edit(DASHBOARD, /(badge-soft-primary">\s*)ახალი/, "$1დასრულებული");
  let view = edit(VIEW_ORDER, /(<div class="info-label">სტატუსი<\/div>\s*<div class="info-value">\s*<span class="badge badge-soft-primary">\s*)ახალი/, "$1დასრულებული");
  view = edit(view, /(\s*<\/div>\s*<div class="swiper-button-next">)/, `${DELIVERED_SLIDE}$1`);
  cabinet.view = view;
}

test("real pages: Westore marks #18224 დასრულებული → TNLU #151 delivered at Westore's time, the shipment closes", async () => {
  const w = fixtureWorld("2026-10-31T12:00:00Z");
  const o = w.db.order({ orderNumber: 151, createdAt: new Date("2026-10-29T18:00:00Z") });
  const s = w.db.ship({ orderId: o.id, orderNumber: 151, westoreOrderId: "18224", westoreStatusId: 1, westoreStatus: "ახალი", westoreStatusAt: new Date("2026-10-29T21:08:00Z") });
  deliveredPages(w.cabinet);

  const summary = await sync(w);
  assert.equal(summary.status, "success", summary.error ?? "");
  assert.deepEqual(w.db.statusCalls, [
    { orderId: o.id, status: "delivered", actor: "westore-sync", opts: { onlyFrom: ["pending"], allowLiveShipment: false, at: new Date("2026-10-31T11:30:00Z") } },
  ]);
  assert.equal(w.db.orders.get(o.id)!.status, "delivered");
  assert.deepEqual(w.db.orders.get(o.id)!.deliveredAt, new Date("2026-10-31T11:30:00Z"));
  const row = w.db.get(s.id);
  assert.equal(row.state, "delivered");
  assert.equal(row.activeOrderId, null);
  assert.equal(row.tnluStatusApplied, "delivered");
  assert.deepEqual(w.db.kinds(s.id), ["westore_status", "tnlu_status", "state"]);

  // Every run weighs it again: a no-op now (not pending any more, shipment closed).
  await sync(w);
  assert.equal(w.db.statusCalls.length, 1);
});

test("real pages: a changed list layout fails the run and changes nothing in TNLU", async () => {
  const w = fixtureWorld("2026-10-31T12:00:00Z");
  const o = w.db.order({ orderNumber: 151 });
  const s = w.db.ship({ orderId: o.id, orderNumber: 151, westoreOrderId: "18224", westoreStatusId: 1, westoreStatus: "ახალი" });
  deliveredPages(w.cabinet);
  w.cabinet.list = edit(w.cabinet.list, /(<th class="text-end">\s*)COD(\s*<\/th>)/, "$1Amount$2");

  const summary = await sync(w);
  assert.equal(summary.status, "error");
  assert.match(summary.error!, /Westore-ის გვერდი შეიცვალა/);
  const run = w.db.runs.at(-1)!;
  assert.equal(run.status, "error");
  assert.equal((run.rawLog!.layout as { page: string }).page, "dashboard");
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.get(s.id).westoreStatusId, 1);
  assert.deepEqual(w.db.kinds(s.id), []);
  assert.deepEqual(w.db.snapshots, []);
  assert.ok(!w.cabinet.calls.some((c) => c.startsWith(VIEW_ORDER_PATH)), "no order page is read after the list failed");
});

// ─── statuses → TNLU (scripted cabinet) ─────────────────────────────────────────────────────

test("westore_sync_apply off: would_apply once per status, the order stays put; switched on later, nothing is stranded", async () => {
  const w = world();
  w.apply.on = false;
  const { order, shipment } = tracked(w, "18300");
  w.westore.add({ id: "18300" });
  const deliveredAt = new Date(w.clock.t - 2 * 3_600_000);
  w.westore.move("18300", 6, deliveredAt);

  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.get(shipment.id).state, "sent");
  assert.equal(w.db.get(shipment.id).westoreStatusId, 6);
  assert.deepEqual(w.db.kinds(shipment.id), ["westore_status", "would_apply"]);
  assert.equal(w.db.log.find((e) => e.kind === "would_apply")!.toValue, "delivered");

  w.clock.advance(10 * MIN);
  await sync(w);
  assert.deepEqual(w.db.kinds(shipment.id), ["westore_status", "would_apply"], "no repeat would_apply");

  w.apply.on = true;
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.equal(w.db.orders.get(order.id)!.status, "delivered");
  assert.deepEqual(w.db.statusCalls[0].opts.at, deliveredAt);
  assert.equal(w.db.get(shipment.id).state, "delivered");
});

test("3 (cancelled) and 5 (returned) cancel the TNLU order past the live-shipment lock; the shipment closes", async () => {
  for (const statusId of [3, 5]) {
    const w = world();
    const { order, shipment } = tracked(w, `184${statusId}0`);
    w.westore.add({ id: `184${statusId}0` });
    w.westore.move(`184${statusId}0`, statusId, new Date(w.clock.t - MIN));
    await sync(w);
    assert.equal(w.db.statusCalls.length, 1);
    assert.equal(w.db.statusCalls[0].status, "cancelled");
    assert.equal(w.db.statusCalls[0].opts.allowLiveShipment, true);
    assert.deepEqual(w.db.statusCalls[0].opts.onlyFrom, ["pending"]);
    assert.equal(w.db.orders.get(order.id)!.status, "cancelled");
    assert.equal(w.db.get(shipment.id).state, "closed");
    assert.equal(w.db.get(shipment.id).activeOrderId, null);
  }
});

test("8 (awaiting return): nothing moves in TNLU, the shipment is flagged returning and stays live", async () => {
  const w = world();
  const { order, shipment } = tracked(w, "18500");
  w.westore.add({ id: "18500" });
  w.westore.move("18500", 8, new Date(w.clock.t - MIN));
  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.orders.get(order.id)!.status, "pending");
  const row = w.db.get(shipment.id);
  assert.equal(row.state, "sent");
  assert.equal(row.returning, true);
  assert.equal(row.attention, null);
});

test("the owner closed it first: Westore delivered but TNLU cancelled → attention, never overridden", async () => {
  const w = world();
  const { order, shipment } = tracked(w, "18600", {}, { status: "cancelled" });
  w.westore.add({ id: "18600" });
  w.westore.move("18600", 6, new Date(w.clock.t - MIN));
  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.orders.get(order.id)!.status, "cancelled");
  const row = w.db.get(shipment.id);
  assert.equal(row.attention, "westore_delivered_tnlu_closed");
  assert.equal(row.state, "delivered");
  // Raised once, not on every run.
  await sync(w);
  assert.equal(w.db.log.filter((e) => e.shipmentId === shipment.id && e.kind === "attention").length, 1);
});

test("TNLU already delivered by hand + Westore 6: the shipment just closes; a later return (5) needs the owner", async () => {
  const w = world();
  const { shipment } = tracked(w, "18700", {}, { status: "delivered" });
  w.westore.add({ id: "18700" });
  w.westore.move("18700", 6, new Date(w.clock.t - MIN));
  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.get(shipment.id).state, "delivered");
  assert.equal(w.db.get(shipment.id).attention, null);

  w.clock.advance(DAY);
  w.westore.move("18700", 5, new Date(w.clock.t - MIN));
  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.get(shipment.id).attention, "returned_after_delivered");
  assert.equal(w.db.get(shipment.id).westoreStatusId, 5);
});

test("a closed shipment never moves an order the owner reopened (pending again)", async () => {
  const w = world();
  const { order } = tracked(w, "18800", { state: "closed", activeOrderId: null, westoreStatusId: 3, westoreStatus: statusLabel(3), westoreStatusAt: new Date(Date.parse("2026-11-09T00:00:00Z")) });
  w.westore.add({ id: "18800", statusId: 3 });
  await sync(w);
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.orders.get(order.id)!.status, "pending");
});

test("one order page that won't parse is skipped on its own; another order still moves", async () => {
  const w = world();
  const a = tracked(w, "18901");
  const b = tracked(w, "18902");
  w.westore.add({ id: "18901" });
  w.westore.add({ id: "18902" });
  w.westore.move("18901", 6, new Date(w.clock.t - MIN));
  w.westore.move("18902", 6, new Date(w.clock.t - MIN));
  w.westore.viewErrors.set("18901", new CabinetLayoutError("view-order", { bytes: 0, title: null, markers: [] }, "the comment card is empty"));

  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.ok(summary.warnings.includes("view_layout:18901"));
  assert.equal(w.db.get(a.shipment.id).westoreStatusId, 1, "skipped: its old status stays");
  assert.equal(w.db.orders.get(a.order.id)!.status, "pending");
  assert.equal(w.db.orders.get(b.order.id)!.status, "delivered");
});

test("a lost connection mid-run fails it before any change, even for pages already read", async () => {
  const w = world();
  const a = tracked(w, "19001");
  const b = tracked(w, "19002");
  w.westore.add({ id: "19001" });
  w.westore.add({ id: "19002" });
  w.westore.move("19001", 6, new Date(w.clock.t - MIN));
  w.westore.move("19002", 6, new Date(w.clock.t - MIN));
  w.westore.viewErrors.set("19002", new WestoreCabinetError("Westore cabinet, view-order.php: no reply.", "network", "view-order.php"));

  const summary = await sync(w);
  assert.equal(summary.status, "error");
  assert.equal(w.db.statusCalls.length, 0);
  assert.equal(w.db.get(a.shipment.id).westoreStatusId, 1);
  assert.equal(w.db.get(b.shipment.id).westoreStatusId, 1);
  assert.deepEqual(w.db.log, []);
});

test("a status Westore added later is kept as text, moves nothing, and is warned about", async () => {
  const w = world();
  const { order, shipment } = tracked(w, "19100");
  w.westore.add({ id: "19100" });
  const o = w.westore.orders[0];
  Object.assign(o, { statusId: null, statusLabel: "კურიერთან" });
  o.history.push({ label: "კურიერთან", statusId: null, at: new Date(w.clock.t - MIN) });
  const summary = await sync(w);
  assert.ok(summary.warnings.includes("unknown_status:19100"));
  const row = w.db.get(shipment.id);
  assert.equal(row.westoreStatus, "კურიერთან");
  assert.equal(row.westoreStatusId, null);
  assert.equal(row.state, "sent");
  assert.equal(w.db.orders.get(order.id)!.status, "pending");
});

test("a tracked order outside the list's window is looked up by its id; a live one Westore can't find goes to the owner", async () => {
  const w = world();
  const old = tracked(w, "17000");
  const gone = tracked(w, "17001");
  // Finished here already: nothing is locked by it, so a miss is only a warning.
  const done = tracked(w, "17002", { state: "delivered", westoreStatusId: 6, westoreStatus: statusLabel(6), westoreStatusAt: new Date(w.clock.t - DAY) }, { status: "delivered" });
  // Made long before the window (60 days at most): only q=<id> finds it.
  w.westore.add({ id: "17000", createdAt: new Date(w.clock.t - 90 * DAY) });
  w.westore.move("17000", 6, new Date(w.clock.t - MIN));
  const summary = await sync(w);
  assert.ok(w.westore.calls.includes("list:q=17000"));
  assert.ok(w.westore.calls.includes("list:q=17001"));
  assert.equal(w.db.orders.get(old.order.id)!.status, "delivered");
  assert.ok(summary.warnings.includes("not_in_westore:17001"));
  // Still locked (nothing proves it's gone), but no longer silent.
  assert.equal(w.db.get(gone.shipment.id).state, "sent");
  assert.equal(w.db.get(gone.shipment.id).attention, "needs_owner");
  assert.deepEqual(
    w.db.log.filter((e) => e.shipmentId === gone.shipment.id && e.kind === "attention").map((e) => (e.detail as { why?: string }).why),
    ["not_found_in_westore"],
  );
  assert.equal(w.db.get(done.shipment.id).attention, null);
  assert.equal(w.db.orders.get(gone.order.id)!.status, "pending");

  // Raised once, not on every run.
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.equal(w.db.log.filter((e) => e.shipmentId === gone.shipment.id && e.kind === "attention").length, 1);
});

test("an incomplete search by id is not proof the order is gone: no attention", async () => {
  const w = world();
  const gone = tracked(w, "17005");
  const list = w.westore.listOrders.bind(w.westore);
  w.westore.listOrders = async (filter) => (filter.q === "17005" ? { ...(await list(filter)), complete: false } : list(filter));
  const summary = await sync(w);
  assert.ok(summary.warnings.includes("lookup_incomplete:17005"));
  assert.equal(w.db.get(gone.shipment.id).attention, null);
});

// ─── cabinet orders made by hand ────────────────────────────────────────────────────────────

test("auto-link only by marker + same phone; phone + COD alone is a suggestion; each page is read once", async () => {
  const w = world();
  const marked = w.db.order({ orderNumber: 160 });
  const otherPhone = w.db.order({ orderNumber: 161 });
  const lookalike = w.db.order({ orderNumber: 162, customerPhone: "555 00 00 07", totalGel: 150 });
  w.westore.add({ id: "19200", comment: "TNLU #160 · დარეკეთ წინასწარ" });
  w.westore.add({ id: "19201", comment: "TNLU #161", phone: OTHER_PHONE });
  w.westore.add({ id: "19202", phone: "555000007", codGel: 150, createdAt: new Date(w.clock.t - 3_600_000) });
  // Cancelled at Westore: never linked, never listed, its page never opened.
  w.westore.add({ id: "19203", comment: "TNLU #162", phone: "555000007", statusId: 3 });

  const summary = await sync(w);
  assert.equal(summary.status, "success");
  const linked = w.db.rows.filter((r) => r.source === "auto-link");
  assert.deepEqual(linked.map((r) => [r.orderId, r.westoreOrderId]), [[marked.id, "19200"]]);
  assert.equal(linked[0].westoreStatusId, 1);
  assert.equal(linked[0].phone, PHONE);
  assert.equal(w.db.orders.get(otherPhone.id)!.status, "pending");
  assert.ok(!w.westore.calls.includes("view:19203"));

  const unlinked = w.db.snapshots.find((s) => s.kind === "unlinked")!.data as WestoreUnlinkedSnapshotData;
  assert.deepEqual(unlinked.orders.map((o) => [o.westoreOrderId, o.markers]), [["19201", [161]], ["19202", []]]);
  assert.deepEqual(unlinked.suggestions, [{ westoreOrderId: "19202", orderId: lookalike.id, orderNumber: 162, reason: "phone_and_cod" }]);
  assert.equal(unlinked.orders[0].phoneLast4, "0002");
  assert.ok(!JSON.stringify(unlinked).includes(OTHER_PHONE), "the customer's number isn't copied");
  assert.equal(w.db.rows.filter((r) => r.orderId === lookalike.id).length, 0, "a suggestion is never a link");

  // Comments already read aren't read again.
  w.westore.calls = [];
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.deepEqual(w.westore.calls.filter((c) => c.startsWith("view:")), []);
});

test("an auto-linked cabinet order that is already delivered moves its TNLU order in the same run", async () => {
  const w = world();
  const order = w.db.order({ orderNumber: 170 });
  w.westore.add({ id: "19300", comment: "TNLU #170" });
  const at = new Date(w.clock.t - 3_600_000);
  w.westore.move("19300", 6, at);
  await sync(w);
  assert.equal(w.db.orders.get(order.id)!.status, "delivered");
  assert.deepEqual(w.db.orders.get(order.id)!.deliveredAt, at);
  const row = w.db.rows.find((r) => r.westoreOrderId === "19300")!;
  assert.equal(row.source, "auto-link");
  assert.equal(row.state, "delivered");
});

test("a marker cached from an earlier run is re-read before it links; ids passed over or unlinked are never linked", async () => {
  const w = world();
  const order = w.db.order({ orderNumber: 180 });
  w.westore.add({ id: "19400", comment: "TNLU #180" });
  // The owner said "send anyway" past 19401 for another order: it belongs elsewhere.
  const other = w.db.order({ orderNumber: 181, status: "delivered" });
  w.db.ship({ orderId: other.id, orderNumber: 181, state: "delivered", westoreOrderId: "19499", payload: { [PASSED_OVER_KEY]: ["19401"] } });
  w.westore.add({ id: "19401", comment: "TNLU #180" });
  // Seen on an earlier run, when #180 wasn't linkable.
  w.db.snapshots.push({ kind: "unlinked", capturedAt: new Date(w.clock.t - 10 * MIN), data: { orders: [], suggestions: [], seen: { "19400": [180] } } });

  await sync(w);
  assert.ok(w.westore.calls.includes("view:19400"), "the cached marker is confirmed on the page before linking");
  assert.ok(!w.westore.calls.includes("view:19401"));
  assert.deepEqual(w.db.rows.filter((r) => r.orderId === order.id).map((r) => r.westoreOrderId), ["19400"]);
});

test("a cached marker that the page no longer shows, or a page that won't parse, links nothing", async () => {
  const w = world();
  const a = w.db.order({ orderNumber: 185 });
  const b = w.db.order({ orderNumber: 187 });
  // Read as "TNLU #185" on an earlier run; the comment now names another order.
  w.westore.add({ id: "19450", comment: "TNLU #186" });
  // Read as "TNLU #187" before; its page now fails to parse.
  w.westore.add({ id: "19451", comment: "TNLU #187" });
  w.westore.viewErrors.set("19451", new CabinetLayoutError("view-order", { bytes: 0, title: null, markers: [] }, "the comment card is empty"));
  w.db.snapshots.push({ kind: "unlinked", capturedAt: new Date(w.clock.t - 10 * MIN), data: { orders: [], suggestions: [], seen: { "19450": [185], "19451": [187] } } });

  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.ok(w.westore.calls.includes("view:19450") && w.westore.calls.includes("view:19451"), "both re-read before linking");
  assert.ok(summary.warnings.includes("link_layout:19451"));
  assert.equal(w.db.rows.filter((r) => r.orderId === a.id || r.orderId === b.id).length, 0);
});

test("an attention code already waiting for the owner is kept; the sync's own is recorded once in the history", async () => {
  const w = world();
  const { shipment } = tracked(w, "19460", { attention: "customer_change_request", westoreStatusId: 2, westoreStatus: statusLabel(2) }, { status: "lost" });
  w.westore.add({ id: "19460", statusId: 2 });
  await sync(w);
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.equal(w.db.get(shipment.id).attention, "customer_change_request");
  const raised = w.db.log.filter((e) => e.shipmentId === shipment.id && e.kind === "attention");
  assert.deepEqual(raised.map((e) => [e.toValue, (e.detail as { kept?: string }).kept]), [["status_conflict", "customer_change_request"]]);
  assert.equal(w.db.statusCalls.length, 0);
});

test("a second cabinet order with a sent order's marker and phone is put to the owner; it is never linked", async () => {
  const w = world();
  // #195 went out as 19600; 19601 carries its marker too (a first send that showed up late).
  const { order, shipment } = tracked(w, "19600", {}, { orderNumber: 195 });
  w.westore.add({ id: "19600", comment: "TNLU #195" });
  w.westore.add({ id: "19601", comment: "TNLU #195", createdAt: new Date(w.clock.t - 3_600_000) });
  // Not this sale: another phone, or cancelled at Westore, or naming two orders.
  const other = tracked(w, "19610", {}, { orderNumber: 196 });
  w.westore.add({ id: "19610", comment: "TNLU #196" });
  w.westore.add({ id: "19611", comment: "TNLU #196", phone: OTHER_PHONE });
  w.westore.add({ id: "19612", comment: "TNLU #196", statusId: 3 });
  w.westore.add({ id: "19613", comment: "TNLU #196 TNLU #197" });
  // #194's last parcel was cancelled at Westore, the order reopened and sent again: 19621 is that
  // resend, created a moment before its own read-back links it. A shipment that isn't live (the
  // closed 19620) is never accused of it.
  const reopened = tracked(w, "19620", { state: "closed", westoreStatusId: 3, westoreStatus: statusLabel(3), westoreStatusAt: new Date(w.clock.t - DAY) }, { orderNumber: 194 });
  w.westore.add({ id: "19620", comment: "TNLU #194", statusId: 3 });
  w.westore.add({ id: "19621", comment: "TNLU #194", createdAt: new Date(w.clock.t - MIN) });
  const resendHolder = `${BOOT_ID}:resend-${nextId("req")}`;
  markInFlight(resendHolder);
  w.db.ship({ orderId: reopened.order.id, orderNumber: 194, state: "sending", phase: "readback", holder: resendHolder, generation: 2 });

  const summary = await sync(w).finally(() => clearInFlight(resendHolder));
  assert.equal(summary.status, "success");
  const row = w.db.get(shipment.id);
  assert.equal(row.attention, "possible_duplicate");
  assert.equal(row.westoreOrderId, "19600", "the shipment keeps its own order");
  const raised = w.db.log.filter((e) => e.shipmentId === shipment.id && e.kind === "attention");
  assert.deepEqual(raised.map((e) => (e.detail as { possibleDuplicates?: string[] }).possibleDuplicates), [["19601"]]);
  assert.equal(w.db.rows.filter((r) => r.westoreOrderId === "19601").length, 0, "never linked by itself");
  assert.equal(w.db.orders.get(order.id)!.status, "pending");
  assert.equal(w.db.get(other.shipment.id).attention, null);
  assert.equal(w.db.get(reopened.shipment.id).attention, null);

  // Once: the next run doesn't pile up events.
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.equal(w.db.log.filter((e) => e.shipmentId === shipment.id && e.kind === "attention").length, 1);
});

test("a second parcel is raised only on its page as read this run, never on a marker cached before", async () => {
  const w = world();
  const { shipment } = tracked(w, "19800", {}, { orderNumber: 205 });
  w.westore.add({ id: "19800", comment: "TNLU #205" });
  // Both read on an earlier run as naming #205; 19801's comment has been corrected since.
  w.westore.add({ id: "19801", comment: "TNLU #206" });
  w.westore.add({ id: "19802", comment: "TNLU #205" });
  w.db.snapshots.push({ kind: "unlinked", capturedAt: new Date(w.clock.t - 10 * MIN), data: { orders: [], suggestions: [], seen: { "19801": [205], "19802": [205] } } });

  await sync(w);
  assert.ok(w.westore.calls.includes("view:19801") && w.westore.calls.includes("view:19802"), "cached markers are re-read first");
  assert.equal(w.db.get(shipment.id).attention, "possible_duplicate");
  const raised = w.db.log.filter((e) => e.shipmentId === shipment.id && e.kind === "attention");
  assert.deepEqual(raised.map((e) => (e.detail as { possibleDuplicates?: string[] }).possibleDuplicates), [["19802"]]);

  // Flagged already: not re-read on every run.
  w.westore.calls = [];
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.ok(!w.westore.calls.includes("view:19802"));
});

test("a customer's request on an unknown send survives the read-back that finds it", async () => {
  const w = world();
  const order = w.db.order({ orderNumber: 198 });
  const s = w.db.ship({ orderId: order.id, orderNumber: 198, state: "unknown", attention: "customer_cancel_request", sendStartedAt: new Date(w.clock.t - 5 * MIN) });
  w.westore.add({ id: "19700", comment: "TNLU #198", createdAt: new Date(w.clock.t - 4 * MIN) });
  const light = await runLightPass(w.d);
  assert.equal(light.resolved, 1);
  assert.equal(w.db.get(s.id).state, "sent");
  assert.equal(w.db.get(s.id).attention, "customer_cancel_request");
});

// ─── unknown sends ──────────────────────────────────────────────────────────────────────────

test("light pass: an unknown send found by its marker becomes sent; not found it stays unknown and only the owner is told", async () => {
  const w = world();
  const found = w.db.order({ orderNumber: 190 });
  const s1 = w.db.ship({ orderId: found.id, orderNumber: 190, state: "unknown", sendStartedAt: new Date(w.clock.t - 5 * MIN) });
  w.westore.add({ id: "19500", comment: "TNLU #190", createdAt: new Date(w.clock.t - 4 * MIN) });

  const missing = w.db.order({ orderNumber: 191, customerPhone: OTHER_PHONE });
  const s2 = w.db.ship({ orderId: missing.id, orderNumber: 191, state: "unknown", phone: OTHER_PHONE, sendStartedAt: new Date(w.clock.t - 20 * MIN) });

  const first = await runLightPass(w.d);
  assert.equal(first.resolved, 1);
  assert.equal(w.db.get(s1.id).state, "sent");
  assert.equal(w.db.get(s1.id).westoreOrderId, "19500");
  assert.equal(w.db.get(s2.id).state, "unknown");
  assert.equal(w.db.get(s2.id).resolveAttempts, 1);
  assert.equal(w.db.get(s2.id).attention, null);

  // Not due again right away: no cabinet traffic.
  const calls = w.westore.calls.length;
  await runLightPass(w.d);
  assert.equal(w.westore.calls.length, calls);

  for (let i = 0; i < 2; i += 1) {
    w.clock.advance(2 * MIN);
    await runLightPass(w.d);
  }
  const row = w.db.get(s2.id);
  assert.equal(row.state, "unknown", "never failed automatically");
  assert.equal(row.activeOrderId, missing.id, "the order stays locked");
  assert.equal(row.resolveAttempts, 3);
  assert.equal(row.attention, "needs_owner");
  assert.deepEqual(w.db.kinds(s2.id), ["attention"]);
});

test("light pass: rows the owner passed over are never taken for the order sent", async () => {
  const w = world();
  const order = w.db.order({ orderNumber: 200 });
  const s = w.db.ship({ orderId: order.id, orderNumber: 200, state: "unknown", sendStartedAt: new Date(w.clock.t - 5 * MIN), payload: { [PASSED_OVER_KEY]: ["19600"] } });
  w.westore.add({ id: "19600", comment: "TNLU #200 TNLU #77", createdAt: new Date(w.clock.t - 60 * MIN) });
  await runLightPass(w.d);
  assert.equal(w.db.get(s.id).state, "unknown");
  assert.ok(!w.westore.calls.includes("view:19600"));
});

test("light pass reaps a send whose process is gone, by phase: before submitting → failed, after → unknown", async () => {
  const w = world();
  const a = w.db.order({ orderNumber: 210 });
  const b = w.db.order({ orderNumber: 211 });
  const dead = "dead-boot";
  assert.notEqual(dead, BOOT_ID);
  const s1 = w.db.ship({ orderId: a.id, orderNumber: 210, state: "sending", phase: "cart", holder: `${dead}:r1` });
  const s2 = w.db.ship({ orderId: b.id, orderNumber: 211, state: "sending", phase: "submitting", holder: `${dead}:r2` });
  const result = await runLightPass(w.d);
  assert.equal(result.reaped, 2);
  assert.equal(w.db.get(s1.id).state, "failed");
  assert.equal(w.db.get(s2.id).state, "unknown");
});

// ─── runs ───────────────────────────────────────────────────────────────────────────────────

test("one full sync at a time: a second call joins the running one; a manual one right after is throttled", async () => {
  const w = world();
  tracked(w, "19700");
  w.westore.add({ id: "19700" });
  const first = runWestoreSync({ trigger: "schedule" }, w.d);
  const second = runWestoreSync({ trigger: "manual" }, w.d);
  assert.equal(first, second);
  const summary = await first;
  assert.equal(summary.status, "success");
  assert.equal(w.db.runs.length, 1);
  const manual = startManualWestoreSync(w.d);
  assert.equal(manual.kind, "throttled");
  assert.equal(manual.kind === "throttled" && manual.last?.syncRunId, summary.syncRunId);
});

test("no cabinet here or no Westore login: skipped without a SyncRun or any request", async () => {
  for (const over of [{ cabinetEnabled: () => false }, { accountConnected: async () => false }]) {
    const w = world({ over });
    tracked(w, "19800");
    const summary = await sync(w);
    assert.equal(summary.status, "skipped");
    assert.equal(w.db.runs.length, 0);
    assert.deepEqual(w.westore.calls, []);
  }
});

test("finance: hourly only; a failed read is a warning, never a failed sync, and writes no snapshot", async () => {
  const w = world();
  tracked(w, "19900");
  w.westore.add({ id: "19900" });
  await sync(w);
  assert.equal(w.db.snapshots.filter((s) => s.kind === "finance").length, 1);

  w.westore.calls = [];
  w.clock.advance(10 * MIN);
  await sync(w);
  assert.ok(!w.westore.calls.some((c) => c.startsWith("stats") || c === "storage"), "not due yet");

  w.clock.advance(60 * MIN);
  w.westore.storageError = new WestoreCabinetError("Westore cabinet, storage.php: no reply.", "network", "storage.php");
  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.equal(w.db.snapshots.filter((s) => s.kind === "finance").length, 1);
  assert.equal(w.db.runs.at(-1)!.rawLog!.finance, "finance_storage_cabinet_network");
});

// ─── check now ──────────────────────────────────────────────────────────────────────────────

test("check now: reads the order's own page and applies it like the sync; again within 20 s is throttled", async () => {
  const w = world();
  const { order, shipment } = tracked(w, "20000");
  w.westore.add({ id: "20000" });
  w.westore.move("20000", 6, new Date(w.clock.t - MIN), { tariff: 8.5, tracking: "WS-20000" });

  const first = await refreshShipmentForOrder(order.id, w.d);
  assert.equal(first?.status, "checked");
  assert.deepEqual(w.westore.calls, ["view:20000"]);
  assert.equal(w.db.orders.get(order.id)!.status, "delivered");
  assert.equal(first?.shipment?.state, "delivered");
  assert.equal(first?.shipment?.deliveryTariffGel, 8.5);
  assert.equal(first?.shipment?.trackingNumber, "WS-20000");

  w.clock.advance(5_000);
  const again = await refreshShipmentForOrder(order.id, w.d);
  assert.equal(again?.status, "throttled");
  assert.deepEqual(w.westore.calls, ["view:20000"]);
  assert.equal(again?.shipment?.id, shipment.id);
});

test("check now on an unknown send looks for its marker; nothing to check, busy and missing orders answer plainly", async () => {
  const w = world();
  const order = w.db.order({ orderNumber: 220 });
  const s = w.db.ship({ orderId: order.id, orderNumber: 220, state: "unknown", sendStartedAt: new Date(w.clock.t - 5 * MIN) });
  w.westore.add({ id: "20100", comment: "TNLU #220", createdAt: new Date(w.clock.t - 4 * MIN) });
  const result = await refreshShipmentForOrder(order.id, w.d);
  assert.equal(result?.status, "checked");
  assert.equal(w.db.get(s.id).state, "sent");
  assert.equal(w.db.get(s.id).westoreOrderId, "20100");

  const fresh = w.db.order({ orderNumber: 221 });
  assert.equal((await refreshShipmentForOrder(fresh.id, w.d))?.status, "nothing_to_check");
  // A send running in this process is busy, never reaped.
  const sending = w.db.order({ orderNumber: 222 });
  const holder = `${BOOT_ID}:${nextId("live")}`;
  markInFlight(holder);
  try {
    w.db.ship({ orderId: sending.id, orderNumber: 222, state: "sending", phase: "cart", holder });
    assert.equal((await refreshShipmentForOrder(sending.id, w.d))?.status, "busy");
  } finally {
    clearInFlight(holder);
  }
  // Its process gone (out of the in-flight set): reaped by phase (cart → failed), nothing to check.
  assert.equal((await refreshShipmentForOrder(sending.id, w.d))?.status, "nothing_to_check");
  assert.equal(await refreshShipmentForOrder("no-such-order", w.d), null);
  assert.deepEqual(cabinetWrites(w.westore.calls), []);
});

// ─── stock follows Westore (stockFollow.ts), as the sync hands it its facts ───────────────────

test("the stock follower is given this run's unclaimed cabinet orders that are still at Westore and name no order", async () => {
  const seen: { rows: { westoreOrderId: string; statusId: number | null; phoneDigits: string }[]; unlinkedLive: number }[] = [];
  const w = world({
    over: {
      stockFollow: async (ctx) => {
        seen.push({ rows: ctx.cabinetRows.map((r) => ({ westoreOrderId: r.westoreOrderId, statusId: r.statusId, phoneDigits: r.phoneDigits })), unlinkedLive: ctx.unlinkedLive });
        return { outcome: "nothing", reason: null, changed: 0, warnings: ["stock_follow_shelf_unreadable"] };
      },
    },
  });
  const linked = w.db.order({ orderNumber: 160 });
  w.westore.add({ id: "21000", comment: "TNLU #160" }); // links by its marker: claimed, so not offered
  w.westore.add({ id: "21001", comment: "TNLU #161", phone: OTHER_PHONE }); // names another order: left to its marker
  w.westore.add({ id: "21002", phone: "555000007", statusId: 6 }); // finished by hand and never linked: still counts for the match
  w.westore.add({ id: "21003", phone: "555000008", statusId: 3 }); // cancelled: the goods are back on the shelf
  w.westore.add({ id: "21004", phone: "555000009" });

  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.equal(w.db.rows.filter((r) => r.orderId === linked.id).length, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].rows.map((r) => r.westoreOrderId).sort(), ["21002", "21004"]);
  assert.equal(seen[0].unlinkedLive, 2, "the owner's list: 21001 and 21004 are live and unlinked");
  assert.ok(summary.warnings.includes("stock_follow_shelf_unreadable"), "the follower's own warnings reach the run");
});

test("a stock follower that throws is a warning: the run still succeeds and its statuses stay applied", async () => {
  const w = world({
    over: {
      stockFollow: async () => {
        throw new Error("boom");
      },
    },
  });
  const o = w.db.order({ orderNumber: 170 });
  tracked(w, "21100", { orderId: o.id, orderNumber: 170 });
  w.westore.add({ id: "21100", statusId: 6 });
  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.ok(summary.warnings.includes("stock_follow_error"));
  assert.equal(w.db.orders.get(o.id)!.status, "delivered");
});

test("with no stock follower wired in the sync is unchanged", async () => {
  const w = world();
  w.westore.add({ id: "21200" });
  const summary = await sync(w);
  assert.equal(summary.status, "success");
  assert.ok(!summary.warnings.some((x) => x.startsWith("stock_follow")));
});
