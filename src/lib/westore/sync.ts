import type { Prisma } from "@prisma/client";
import type { prisma as PrismaClientInstance } from "@/lib/db";
import { listOrders, readStats, readStorage, viewOrder, type CabinetClient } from "@/lib/westore/cabinet/actions";
import { isCabinetError, sanitize } from "@/lib/westore/cabinet/http";
import type { OrdersListPage, WestoreOrderDetail, WestoreOrderRow } from "@/lib/westore/cabinet/parse";
import { compareWestoreIds, markerLinkPairs, markersIn, searchDateFrom, suggestLinkPairs } from "@/lib/westore/core/matching";
import type { FollowContext, FollowResult } from "@/lib/westore/stockFollow";
import { normalizeGeorgianMobile, samePhone } from "@/lib/westore/core/phone";
import { decideTnluAction, shipmentStateFor, stageOf, type WestoreAttentionCode } from "@/lib/westore/core/statusMap";
import {
  FINANCE_KEEP_MS,
  FINANCE_SNAPSHOT_KIND,
  isFinanceDue,
  readFinanceSnapshotData,
  readWestoreFinance,
  type FinanceCapture,
  type FinanceOps,
} from "@/lib/westore/finance";
import { passedOverIds, readBackByMarker, readFailure, type ReadbackOps, type ReadbackResult } from "@/lib/westore/readback";
// Types only: the Prisma side is loaded lazily (productionDeps), so tests run without a database.
import type { ShipmentEventInput, ShipmentEventRecord, ShipmentRecord, ShipmentStore, toShipmentRecord } from "@/lib/westore/shipments";

/**
 * Westore → TNLU, automatically (plan A4): what happened to the parcels TNLU handed over, read
 * from the merchant cabinet and applied to the orders. Two passes, driven by scheduler.ts:
 *
 *  - the light pass (every 2 min): reap sends whose process died, then look for "unknown" sends
 *    by their marker. Found → "sent". Not found → counted and, after a while, put in front of the
 *    owner. Never failed automatically: only the owner can say "not in Westore, send again".
 *  - the full sync (hourly, one at a time per process): the orders list, each tracked
 *    order's own page when its status moved, then on EVERY run every tracked shipment is weighed
 *    against its current Westore status (core/statusMap.ts decideTnluAction) — repeats are no-ops,
 *    so nothing is stranded when westore_sync_apply is switched on later or after downtime.
 *
 * Reading and changing are separate halves. Everything is read first; a page that won't parse
 * (CabinetLayoutError) or a lost connection stops the run before anything changes, so a changed
 * Westore page can never move a TNLU order. Only a single order's page failing to parse is
 * skipped on its own (with a warning), so one odd page doesn't stop every other status.
 *
 * TNLU orders change only through setOrderStatus as a compare-and-set from "pending", and only
 * while the shipment is live: once it is closed, a pending order is the owner reopening it.
 */

export const SYNC_ACTOR = "westore-sync";
export const WESTORE_SYNC_TYPE = "westore";

/**
 * The scheduler's cadence for the full sync; a manual "check now" may come between. Hourly by the
 * owner's choice (2026-10-31): a parcel's status isn't urgent to the minute, and every sync is a
 * round of requests on the owner's own cabinet account.
 */
export const FULL_SYNC_EVERY_MS = 60 * 60_000;
/** A manual sync this soon after the last one answers with that one instead. */
export const MANUAL_SYNC_MIN_GAP_MS = 60_000;
/** "Check now" on one order. */
export const REFRESH_MIN_GAP_MS = 20_000;
/** Timer jitter: a tick a few seconds early still counts as on time. */
const TICK_SLACK_MS = 15_000;

/** Finished shipments stay followed this long after Westore's last status, to catch a reversal. */
const REVERSAL_WINDOW_MS = 14 * 86_400_000;
/** Cabinet orders made by hand are looked at (auto-link, suggestions) this far back. */
const LINK_WINDOW_MS = 14 * 86_400_000;
/** The list never reaches further back than this; older tracked orders are looked up by id. */
const LIST_MAX_BACK_MS = 60 * 86_400_000;
const MAX_LOOKUPS = 20;
const MAX_COMMENT_READS = 10;
const MAX_WARNINGS = 30;

/** An unknown send not found by then is put in front of the owner (it stays unknown). */
const NEEDS_OWNER_AFTER_ATTEMPTS = 3;
const NEEDS_OWNER_AFTER_MS = 15 * 60_000;

const MINUTE = 60_000;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const isLayoutError = (err: unknown) => err instanceof Error && err.name === "CabinetLayoutError";
const isDeadAtWestore = (statusId: number | null) => statusId === 3 || statusId === 5;
const cabinetUrlOf = (westoreOrderId: string) => `https://westore.ge/platform/view-order.php?id=${encodeURIComponent(westoreOrderId)}`;

// ─── dependencies ───────────────────────────────────────────────────────────────────────────

/** The cabinet reads the sync makes, bound to one session (cabinet/actions.ts). */
export type SyncOps = ReadbackOps & FinanceOps;

export function bindSyncOps(c: CabinetClient): SyncOps {
  return {
    listOrders: (filter) => listOrders(c, filter),
    viewOrder: (westoreOrderId) => viewOrder(c, westoreOrderId),
    readStats: (period) => readStats(c, period),
    readStorage: () => readStorage(c),
  };
}

export type SyncTrigger = "schedule" | "manual";

/** A Westore status as stored on the shipment, from the order's own page. */
export type StatusPatch = {
  westoreStatusId: number | null;
  westoreStatus: string;
  westoreStatusAt: Date | null;
  trackingNumber: string | null;
  deliveryTariffGel: number | null;
  returning: boolean;
};

/** A pending TNLU order with no live shipment: what a cabinet order made by hand may belong to. */
export type PendingOrder = { id: string; orderNumber: number; phone: string | null; totalGel: number; createdAt: Date };

export type SnapshotKind = "finance" | "unlinked";

/** The sync's own database work; shipments.ts covers the rest. */
export interface SyncDb {
  startRun(trigger: SyncTrigger, at: Date): Promise<string>;
  finishRun(
    id: string,
    result: { status: "success" | "error"; recordsSynced: number; errorMessage: string | null; rawLog: Record<string, unknown> },
    at: Date,
  ): Promise<void>;
  lastRunStartedAt(): Promise<Date | null>;
  orderExists(orderId: string): Promise<boolean>;
  shipment(id: string): Promise<ShipmentRecord | null>;
  unknownShipments(): Promise<ShipmentRecord[]>;
  /** Every "sent" shipment, plus delivered/closed ones whose last Westore status is since `since`. */
  trackedShipments(since: Date): Promise<ShipmentRecord[]>;
  /** Counts a read-back that didn't find the order (compare-and-set on "unknown"); `flag` sets attention if none is set. */
  noteResolveAttempt(id: string, at: Date, flag: { code: string; event: ShipmentEventInput } | null): Promise<void>;
  /** A compare-and-set on the row still holding this Westore order. */
  updateStatus(id: string, westoreOrderId: string, patch: StatusPatch, event: ShipmentEventInput | null, at: Date): Promise<boolean>;
  touchChecked(ids: string[], at: Date): Promise<void>;
  /** sent → delivered | closed, activeOrderId released; a compare-and-set on "sent". */
  closeShipment(id: string, to: "delivered" | "closed", patch: { tnluStatusApplied?: string }, events: ShipmentEventInput[]): Promise<boolean>;
  /** Only when no attention is set: another code already waiting for the owner is never overwritten. */
  setAttention(id: string, code: string, event: ShipmentEventInput): Promise<boolean>;
  lastEvent(shipmentId: string, kind: string): Promise<ShipmentEventRecord | null>;
  orderStatuses(orderIds: string[]): Promise<Map<string, string>>;
  pendingUnshippedOrders(): Promise<PendingOrder[]>;
  /** Westore ids that belong elsewhere: held by any shipment, ever unlinked, or passed over with "send anyway". */
  claimedIds(): Promise<Set<string>>;
  latestSnapshot(kind: SnapshotKind): Promise<{ capturedAt: Date; data: unknown } | null>;
  saveSnapshot(kind: SnapshotKind, data: unknown, at: Date, prune: { before?: Date; keepLatestOnly?: boolean }): Promise<void>;
}

/** setOrderStatus's shape (lib/sales/orders.ts), as the sync calls it. */
export type ApplyTnluStatus = (
  orderId: string,
  status: "delivered" | "cancelled",
  actor: string,
  opts: { onlyFrom: "pending"[]; allowLiveShipment: boolean; at?: Date },
) => Promise<{ status: string; skipped?: boolean }>;

export type SyncDeps = {
  store: Pick<ShipmentStore, "reapDeadBoots" | "resolveUnknown" | "linkNew" | "claimedWestoreIds" | "addEvent" | "latestShipment" | "events">;
  db: SyncDb;
  /** The process's one cabinet session, one caller at a time (cabinet/session.ts withCabinet). */
  withCabinet<T>(fn: (ops: SyncOps) => Promise<T>): Promise<T>;
  /** WESTORE_CABINET=1: this machine may talk to the cabinet. */
  cabinetEnabled(): boolean;
  accountConnected(): Promise<boolean>;
  /** The owner's Settings switch (toggles.ts westore_sync_apply). Off: only would_apply events. */
  syncApplyEnabled(): Promise<boolean>;
  setOrderStatus: ApplyTnluStatus;
  /** Stock follows Westore's shelf (stockFollow.ts), run at the end of every full sync. Left out where there is nothing to follow. */
  stockFollow?(ctx: FollowContext): Promise<FollowResult>;
  now(): Date;
  log(message: string): void;
};

type Db = typeof PrismaClientInstance;
type ToRecord = typeof toShipmentRecord;

const asJson = (value: unknown) => value as Prisma.InputJsonValue;

function eventRow(shipmentId: string, e: ShipmentEventInput) {
  return {
    shipmentId,
    kind: e.kind,
    fromValue: e.fromValue ?? null,
    toValue: e.toValue ?? null,
    actor: e.actor,
    ...(e.detail == null ? {} : { detail: asJson(e.detail) }),
  };
}

function prismaSyncDb(prisma: Db, toRecord: ToRecord): SyncDb {
  return {
    async startRun(trigger, at) {
      const row = await prisma.syncRun.create({
        data: { syncType: WESTORE_SYNC_TYPE, status: "running", startedAt: at, rawLog: asJson({ trigger }) },
      });
      return row.id;
    },

    async finishRun(id, result, at) {
      await prisma.syncRun.update({
        where: { id },
        data: {
          status: result.status,
          finishedAt: at,
          recordsSynced: result.recordsSynced,
          errorMessage: result.errorMessage,
          rawLog: asJson(result.rawLog),
        },
      });
    },

    async lastRunStartedAt() {
      const row = await prisma.syncRun.findFirst({
        where: { syncType: WESTORE_SYNC_TYPE },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
      });
      return row?.startedAt ?? null;
    },

    async orderExists(orderId) {
      return (await prisma.order.count({ where: { id: orderId } })) > 0;
    },

    async shipment(id) {
      const row = await prisma.westoreShipment.findUnique({ where: { id } });
      return row ? toRecord(row) : null;
    },

    async unknownShipments() {
      const rows = await prisma.westoreShipment.findMany({ where: { state: "unknown" }, orderBy: { createdAt: "asc" } });
      return rows.map(toRecord);
    },

    async trackedShipments(since) {
      const rows = await prisma.westoreShipment.findMany({
        where: {
          westoreOrderId: { not: null },
          OR: [
            { state: "sent" },
            // Westore's last status time, not updatedAt: every check touches the row.
            { state: { in: ["delivered", "closed"] }, westoreStatusAt: { gte: since } },
            { state: { in: ["delivered", "closed"] }, westoreStatusAt: null, createdAt: { gte: since } },
          ],
        },
        orderBy: { createdAt: "asc" },
      });
      return rows.map(toRecord);
    },

    async noteResolveAttempt(id, at, flag) {
      await prisma.$transaction(async (tx) => {
        const res = await tx.westoreShipment.updateMany({
          where: { id, state: "unknown" },
          data: { resolveAttempts: { increment: 1 }, lastCheckedAt: at },
        });
        if (res.count !== 1 || !flag) return;
        const flagged = await tx.westoreShipment.updateMany({ where: { id, state: "unknown", attention: null }, data: { attention: flag.code } });
        if (flagged.count === 1) await tx.westoreShipmentEvent.create({ data: eventRow(id, flag.event) });
      });
    },

    async updateStatus(id, westoreOrderId, patch, event, at) {
      return prisma.$transaction(async (tx) => {
        const res = await tx.westoreShipment.updateMany({
          where: { id, westoreOrderId, state: { in: ["sent", "delivered", "closed"] } },
          data: { ...patch, lastCheckedAt: at },
        });
        if (res.count !== 1) return false;
        if (event) await tx.westoreShipmentEvent.create({ data: eventRow(id, event) });
        return true;
      });
    },

    async touchChecked(ids, at) {
      if (ids.length === 0) return;
      await prisma.westoreShipment.updateMany({ where: { id: { in: ids } }, data: { lastCheckedAt: at } });
    },

    async closeShipment(id, to, patch, events) {
      return prisma.$transaction(async (tx) => {
        const res = await tx.westoreShipment.updateMany({
          where: { id, state: "sent" },
          data: { state: to, activeOrderId: null, phase: null, ...(patch.tnluStatusApplied ? { tnluStatusApplied: patch.tnluStatusApplied } : {}) },
        });
        if (res.count !== 1) return false;
        for (const event of events) await tx.westoreShipmentEvent.create({ data: eventRow(id, event) });
        return true;
      });
    },

    async setAttention(id, code, event) {
      return prisma.$transaction(async (tx) => {
        const res = await tx.westoreShipment.updateMany({ where: { id, attention: null }, data: { attention: code } });
        if (res.count !== 1) return false;
        await tx.westoreShipmentEvent.create({ data: eventRow(id, event) });
        return true;
      });
    },

    async lastEvent(shipmentId, kind) {
      const row = await prisma.westoreShipmentEvent.findFirst({ where: { shipmentId, kind }, orderBy: { at: "desc" } });
      return row ? { ...row, detail: row.detail } : null;
    },

    async orderStatuses(orderIds) {
      if (orderIds.length === 0) return new Map();
      const rows = await prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, status: true } });
      return new Map(rows.map((r) => [r.id, r.status]));
    },

    async pendingUnshippedOrders() {
      const orders = await prisma.order.findMany({
        where: { status: "pending" },
        select: { id: true, orderNumber: true, customerPhone: true, totalGel: true, createdAt: true },
      });
      if (orders.length === 0) return [];
      const live = await prisma.westoreShipment.findMany({
        where: { activeOrderId: { in: orders.map((o) => o.id) } },
        select: { activeOrderId: true },
      });
      const locked = new Set(live.map((l) => l.activeOrderId));
      return orders
        .filter((o) => !locked.has(o.id))
        .map((o) => ({ id: o.id, orderNumber: o.orderNumber, phone: o.customerPhone, totalGel: Number(o.totalGel), createdAt: o.createdAt }));
    },

    async claimedIds() {
      const [held, unlinked, payloads] = await Promise.all([
        prisma.westoreShipment.findMany({ where: { westoreOrderId: { not: null } }, select: { westoreOrderId: true } }),
        prisma.westoreShipmentEvent.findMany({ where: { kind: "unlink", fromValue: { not: null } }, select: { fromValue: true } }),
        prisma.westoreShipment.findMany({ select: { payload: true } }),
      ]);
      return new Set([
        ...held.map((r) => r.westoreOrderId!),
        ...unlinked.map((e) => e.fromValue!),
        ...payloads.flatMap((p) => passedOverIds(p.payload)),
      ]);
    },

    async latestSnapshot(kind) {
      const row = await prisma.westoreSnapshot.findFirst({ where: { kind }, orderBy: { capturedAt: "desc" } });
      return row ? { capturedAt: row.capturedAt, data: row.data } : null;
    },

    async saveSnapshot(kind, data, at, prune) {
      await prisma.$transaction(async (tx) => {
        const row = await tx.westoreSnapshot.create({ data: { kind, capturedAt: at, data: asJson(data) } });
        if (prune.keepLatestOnly) await tx.westoreSnapshot.deleteMany({ where: { kind, id: { not: row.id } } });
        else if (prune.before) await tx.westoreSnapshot.deleteMany({ where: { kind, capturedAt: { lt: prune.before } } });
      });
    },
  };
}

async function productionDeps(): Promise<SyncDeps> {
  const [{ prisma }, shipments, session, http, toggles, account, orders] = await Promise.all([
    import("@/lib/db"),
    import("@/lib/westore/shipments"),
    import("@/lib/westore/cabinet/session"),
    import("@/lib/westore/cabinet/http"),
    import("@/lib/westore/toggles"),
    import("@/lib/westore/account"),
    import("@/lib/sales/orders"),
  ]);
  const deps: SyncDeps = {
    store: shipments.shipmentStore,
    db: prismaSyncDb(prisma, shipments.toShipmentRecord),
    withCabinet: (fn) => session.withCabinet((c) => fn(bindSyncOps(c))),
    cabinetEnabled: http.cabinetEnabled,
    accountConnected: async () => (await account.readWestoreAccount()) !== null,
    syncApplyEnabled: toggles.isWestoreSyncApplyEnabled,
    setOrderStatus: (orderId, status, actor, opts) => orders.setOrderStatus(orderId, status, actor, opts),
    stockFollow: async (ctx) => {
      const [{ runStockFollow }, { productionFollowDeps }] = await Promise.all([import("@/lib/westore/stockFollow"), import("@/lib/westore/stockFollowDb")]);
      // A shelf read of its own, after the sync's holds: the freshest the database snapshot can be matched with.
      const readShelf = () =>
        deps.withCabinet(async (ops) => {
          const stock = await ops.readStorage();
          return new Map(stock.kind === "rows" ? stock.rows.map((row) => [row.number, row.qty] as const) : []);
        });
      return runStockFollow(productionFollowDeps(readShelf), ctx);
    },
    now: () => new Date(),
    log: (message) => console.error(message),
  };
  return deps;
}

/** The real dependencies with some replaced: database-level checks run the Prisma side against a fake cabinet. */
export async function productionSyncDeps(over: Partial<SyncDeps> = {}): Promise<SyncDeps> {
  return { ...(await productionDeps()), ...over };
}

// ─── pure rules ─────────────────────────────────────────────────────────────────────────────

/**
 * When the order reached its current status, from its page's timeline: the latest entry with that
 * status; else the latest entry if it is a later one under a label we don't map; else, for an
 * order still "new" (1), its creation. Otherwise null (setOrderStatus then uses the time it runs).
 */
export function statusTimeOf(detail: Pick<WestoreOrderDetail, "history">, statusId: number | null): Date | null {
  const { history } = detail;
  if (statusId != null) {
    for (let i = history.length - 1; i >= 0; i -= 1) if (history[i].statusId === statusId) return history[i].at;
  }
  const last = history[history.length - 1];
  if (history.length > 1 && last.statusId === null) return last.at;
  if (statusId === 1 && history.length === 1) return history[0].at;
  return null;
}

/**
 * The shipment fields an order's page gives. The page's own status wins over the list's (it was
 * read later); a label neither knows is kept as text with no id, which moves nothing.
 */
export function statusPatchFrom(
  detail: WestoreOrderDetail,
  listed: Pick<WestoreOrderRow, "statusId" | "statusLabel"> | null,
  now: Date,
): StatusPatch {
  const statusId = detail.statusId ?? (listed && listed.statusLabel === detail.statusLabel ? listed.statusId : null);
  const at = statusTimeOf(detail, statusId);
  return {
    westoreStatusId: statusId,
    westoreStatus: detail.statusLabel,
    // A clock ahead of ours never dates a delivery in the future.
    westoreStatusAt: at && at.getTime() > now.getTime() ? now : at,
    trackingNumber: detail.trackingNumber,
    deliveryTariffGel: detail.deliveryTariffGel,
    returning: stageOf(statusId) === "returning",
  };
}

/**
 * How often an unknown send is looked for: every pass for its first half hour, every 10 minutes
 * for the next 6 hours, then hourly. It is never given up on, only looked for less often.
 */
export function resolveDue(row: Pick<ShipmentRecord, "resolveAttempts" | "lastCheckedAt">, now: Date): boolean {
  if (!row.lastCheckedAt) return true;
  const every = row.resolveAttempts < 15 ? 2 * MINUTE : row.resolveAttempts < 51 ? 10 * MINUTE : 60 * MINUTE;
  return now.getTime() - row.lastCheckedAt.getTime() >= every - TICK_SLACK_MS;
}

/**
 * Where the orders list starts: the earliest tracked shipment (its send, link or status time), at
 * least the auto-link window, at most 60 days back. searchDateFrom adds a day of slack on top.
 */
export function syncWindowStart(tracked: Pick<ShipmentRecord, "createdAt" | "sendStartedAt" | "westoreStatusAt">[], now: Date): Date {
  let start = now.getTime() - LINK_WINDOW_MS;
  for (const s of tracked) {
    for (const t of [s.createdAt, s.sendStartedAt, s.westoreStatusAt]) if (t && t.getTime() < start) start = t.getTime();
  }
  return new Date(Math.max(start, now.getTime() - LIST_MAX_BACK_MS));
}

// ─── the owner's list of cabinet orders nobody is linked to ─────────────────────────────────

export type UnlinkedWestoreOrder = {
  westoreOrderId: string;
  createdAt: string;
  cityName: string;
  statusId: number | null;
  statusLabel: string;
  codGel: number;
  recipient: string;
  /** Only the last four digits: enough to recognize, not a copy of the customer's number. */
  phoneLast4: string | null;
  source: string | null;
  /** TNLU order numbers its comment names; null until its page has been read. */
  markers: number[] | null;
  cabinetUrl: string;
};

/** One tap for the owner, never applied by itself: phone + COD isn't proof enough to move an order. */
export type WestoreLinkSuggestion = { westoreOrderId: string; orderId: string; orderNumber: number; reason: "phone_and_cod" };

/** WestoreSnapshot kind "unlinked": rewritten by every full sync, only the latest kept. */
export type WestoreUnlinkedSnapshotData = {
  /** Live cabinet orders (made by hand) that no TNLU order is linked to. */
  orders: UnlinkedWestoreOrder[];
  suggestions: WestoreLinkSuggestion[];
  /** Comment markers already read (Westore id → TNLU numbers), so each cabinet order's page is opened once. */
  seen: Record<string, number[]>;
};

export function readUnlinkedSnapshot(value: unknown): WestoreUnlinkedSnapshotData {
  const empty: WestoreUnlinkedSnapshotData = { orders: [], suggestions: [], seen: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const v = value as Record<string, unknown>;
  const seen: Record<string, number[]> = {};
  if (v.seen && typeof v.seen === "object" && !Array.isArray(v.seen)) {
    for (const [id, markers] of Object.entries(v.seen as Record<string, unknown>)) {
      if (/^\d+$/.test(id) && Array.isArray(markers) && markers.every((n) => Number.isSafeInteger(n))) seen[id] = markers as number[];
    }
  }
  return {
    orders: Array.isArray(v.orders) ? (v.orders as UnlinkedWestoreOrder[]) : [],
    suggestions: Array.isArray(v.suggestions) ? (v.suggestions as WestoreLinkSuggestion[]) : [],
    seen,
  };
}

/** The latest "unlinked" snapshot, for Settings and Home's To-do. DB only. */
export async function readWestoreUnlinked(): Promise<(WestoreUnlinkedSnapshotData & { capturedAt: string }) | null> {
  const { prisma } = await import("@/lib/db");
  const row = await prisma.westoreSnapshot.findFirst({ where: { kind: "unlinked" }, orderBy: { capturedAt: "desc" } });
  return row ? { ...readUnlinkedSnapshot(row.data), capturedAt: row.capturedAt.toISOString() } : null;
}

function unlinkedView(row: WestoreOrderRow, markers: number[] | undefined): UnlinkedWestoreOrder {
  const digits = row.phoneDigits.replace(/\D/g, "");
  return {
    westoreOrderId: row.westoreOrderId,
    createdAt: row.createdAt.toISOString(),
    cityName: row.cityName,
    statusId: row.statusId,
    statusLabel: row.statusLabel,
    codGel: row.codGel,
    recipient: row.recipient,
    phoneLast4: digits.length >= 4 ? digits.slice(-4) : null,
    source: row.source,
    markers: markers ?? null,
    cabinetUrl: cabinetUrlOf(row.westoreOrderId),
  };
}

// ─── a run's bookkeeping ────────────────────────────────────────────────────────────────────

export type SyncCounts = {
  reaped: number;
  unknownChecked: number;
  resolved: number;
  tracked: number;
  listed: number;
  lookedUp: number;
  viewed: number;
  statusChanges: number;
  applied: number;
  wouldApply: number;
  closed: number;
  attention: number;
  commentsRead: number;
  autoLinked: number;
  suggestions: number;
  unlinked: number;
};

type RunState = { counts: SyncCounts; warnings: string[]; warn(code: string): void };

function newRunState(): RunState {
  const state: RunState = {
    counts: {
      reaped: 0,
      unknownChecked: 0,
      resolved: 0,
      tracked: 0,
      listed: 0,
      lookedUp: 0,
      viewed: 0,
      statusChanges: 0,
      applied: 0,
      wouldApply: 0,
      closed: 0,
      attention: 0,
      commentsRead: 0,
      autoLinked: 0,
      suggestions: 0,
      unlinked: 0,
    },
    warnings: [],
    warn(code) {
      // Codes and ids only — never names, phones or page text.
      if (state.warnings.length < MAX_WARNINGS) state.warnings.push(code);
      else if (state.warnings.length === MAX_WARNINGS) state.warnings.push("…");
    },
  };
  return state;
}

/** Fixed Georgian wording plus the error's own sanitized text; never a page or a secret. */
function describeSyncError(err: unknown): string {
  if (isLayoutError(err)) {
    return `Westore-ის გვერდი შეიცვალა — სტატუსების განახლება შეჩერებულია, TNLU-ში არაფერი შეცვლილა. ${sanitize((err as Error).message)}`;
  }
  if (isCabinetError(err, "auth")) return `Westore-მა შესვლა არ მიიღო — შეიყვანეთ კაბინეტის მონაცემები ხელახლა პარამეტრებში. ${err.message}`;
  if (isCabinetError(err)) return `Westore-ის კაბინეტი ვერ წავიკითხე: ${err.message}`;
  return `მოულოდნელი შეცდომა: ${err instanceof Error ? sanitize(`${err.name}: ${err.message}`) : "უცნობი"}`;
}

function logUnexpected(d: SyncDeps, where: string, err: unknown) {
  if (isCabinetError(err) || isLayoutError(err)) return;
  d.log(`[westore-sync] ${where}: ${err instanceof Error ? sanitize(`${err.name}: ${err.message}`) : "non-error thrown"}`);
}

// ─── the light pass: dead sends and unknown ones ────────────────────────────────────────────

export type LightPassResult = { reaped: number; checked: number; resolved: number; warnings: string[] };

async function resolveOne(d: SyncDeps, row: ShipmentRecord, run: RunState): Promise<"found" | "not_found" | "stopped"> {
  const now = d.now();
  const claimed = new Set([...(await d.store.claimedWestoreIds(row.orderId, row.id)), ...passedOverIds(row.payload)]);
  const since = row.sendStartedAt ?? row.createdAt;
  const target = { orderNumber: row.orderNumber, phone: row.phone || null, since, codGel: row.codGel };
  let readback: ReadbackResult;
  try {
    readback = await d.withCabinet((ops) => readBackByMarker(ops, target, claimed));
  } catch (err) {
    // The session itself is unavailable (not connected, switched off): no point trying the rest.
    run.warn(`readback_${readFailure(err)}:${row.orderNumber}`);
    logUnexpected(d, `reading back order #${row.orderNumber}`, err);
    return "stopped";
  }
  run.counts.unknownChecked += 1;

  if (readback.kind === "found") {
    const [first, ...others] = [...readback.westoreOrderIds].sort(compareWestoreIds);
    const status = readback.status[first];
    const result = await d.store.resolveUnknown(row.id, {
      westoreOrderId: first,
      actor: SYNC_ACTOR,
      source: row.source,
      westoreStatusId: status?.statusId ?? null,
      westoreStatus: status?.statusLabel ?? null,
      westoreStatusAt: status?.statusAt ?? null,
      detail: { via: "sync_readback", possibleDuplicates: others },
    });
    if (result.kind !== "linked") {
      run.warn(`resolve_${result.kind}:${row.orderNumber}`);
      // "taken": our marker is on an order another shipment holds — the owner must look. ("lost":
      // the row left "unknown" meanwhile, nothing to count.)
      if (result.kind === "taken") {
        const dismissed = await dismissedByOwner(d, row, "needs_owner");
        await d.db.noteResolveAttempt(row.id, now, dismissed ? null : {
          code: "needs_owner",
          event: { kind: "attention", toValue: "needs_owner", actor: SYNC_ACTOR, detail: { why: "marker_on_claimed_order", westoreOrderId: first } },
        });
      }
      return "not_found";
    }
    run.counts.resolved += 1;
    if (others.length > 0 && !(await dismissedByOwner(d, row, "possible_duplicate"))) {
      await d.db.setAttention(row.id, "possible_duplicate", {
        kind: "attention",
        toValue: "possible_duplicate",
        actor: SYNC_ACTOR,
        detail: { westoreOrderId: first, possibleDuplicates: others },
      });
    }
    return "found";
  }

  // Not found, or couldn't tell: either way only the attempt is counted. Never "failed" by itself.
  if (readback.kind === "failed") run.warn(`readback_${readback.reason}:${row.orderNumber}`);
  const overdue =
    row.attention === null &&
    row.resolveAttempts + 1 >= NEEDS_OWNER_AFTER_ATTEMPTS &&
    now.getTime() - since.getTime() >= NEEDS_OWNER_AFTER_MS &&
    !(await dismissedByOwner(d, row, "needs_owner"));
  await d.db.noteResolveAttempt(
    row.id,
    now,
    overdue
      ? {
          code: "needs_owner",
          event: {
            kind: "attention",
            toValue: "needs_owner",
            actor: SYNC_ACTOR,
            detail: { why: "not_found_in_westore_yet", attempts: row.resolveAttempts + 1, readback: readback.kind },
          },
        }
      : null,
  );
  return "not_found";
}

async function lightPass(d: SyncDeps, run: RunState): Promise<void> {
  // Every order: a send whose process died (a deploy restart) is settled by its phase.
  run.counts.reaped += await d.store.reapDeadBoots();
  if (!d.cabinetEnabled()) return;
  const now = d.now();
  const due = (await d.db.unknownShipments()).filter((row) => resolveDue(row, now));
  if (due.length === 0 || !(await d.accountConnected())) return;
  for (const row of due) {
    if ((await resolveOne(d, row, run)) === "stopped") break;
  }
}

/** Only the reaping: what a boot does, whether or not this server runs the sync. */
export async function reapInterruptedSends(deps?: SyncDeps): Promise<number> {
  const d = deps ?? (await productionDeps());
  return d.store.reapDeadBoots();
}

/** Reap dead sends, then look for unknown ones by their marker. Never throws. */
export async function runLightPass(deps?: SyncDeps): Promise<LightPassResult> {
  const d = deps ?? (await productionDeps());
  const run = newRunState();
  try {
    await lightPass(d, run);
  } catch (err) {
    run.warn("light_pass_error");
    logUnexpected(d, "light pass", err);
  }
  return { reaped: run.counts.reaped, checked: run.counts.unknownChecked, resolved: run.counts.resolved, warnings: run.warnings };
}

// ─── weighing a shipment against its Westore status ─────────────────────────────────────────

async function wouldApply(d: SyncDeps, s: ShipmentRecord, to: string, statusId: number, tnluStatus: string | null, run: RunState) {
  // Once per status: the owner sees what switching westore_sync_apply on would do, not a pile of repeats.
  const last = await d.db.lastEvent(s.id, "would_apply");
  const lastStatus = (last?.detail as { westoreStatusId?: unknown } | null)?.westoreStatusId;
  if (last && last.toValue === to && lastStatus === statusId) return;
  await d.store.addEvent(s.id, {
    kind: "would_apply",
    fromValue: tnluStatus,
    toValue: to,
    actor: SYNC_ACTOR,
    detail: { westoreOrderId: s.westoreOrderId, westoreStatusId: statusId, westoreStatusAt: iso(s.westoreStatusAt) },
  });
  run.counts.wouldApply += 1;
}

/**
 * The owner dismissed this code on this shipment ("მოგვარებულია") and Westore's status hasn't moved
 * since. Raising it again on the next run would make the button look broken; a new Westore status
 * (or a different code) brings it back.
 */
async function dismissedByOwner(d: SyncDeps, s: ShipmentRecord, code: string): Promise<boolean> {
  const last = await d.db.lastEvent(s.id, "attention");
  if (!last || last.fromValue !== code || last.toValue !== null || last.actor === SYNC_ACTOR) return false;
  return s.westoreStatusAt === null || s.westoreStatusAt.getTime() <= last.at.getTime();
}

async function raiseAttention(
  d: SyncDeps,
  s: ShipmentRecord,
  code: WestoreAttentionCode | "possible_duplicate" | "needs_owner",
  detail: Record<string, unknown>,
  run: RunState,
) {
  if (s.attention === code) return;
  if (s.attention === null && (await dismissedByOwner(d, s, code))) return;
  const event: ShipmentEventInput = { kind: "attention", toValue: code, actor: SYNC_ACTOR, detail };
  if (s.attention === null) {
    if (await d.db.setAttention(s.id, code, event)) run.counts.attention += 1;
    return;
  }
  // Something else already waits for the owner (a customer's cancel request, say): keep it on the
  // card, and put this one in the order's history once.
  const last = await d.db.lastEvent(s.id, "attention");
  if (last?.toValue === code) return;
  await d.store.addEvent(s.id, { ...event, detail: { ...detail, kept: s.attention } });
}

/**
 * One tracked shipment against its current Westore status. Safe to repeat on every run: a status
 * already applied is a no-op (the order is no longer pending), an attention code already raised
 * is not raised again.
 */
async function settle(d: SyncDeps, s: ShipmentRecord, tnluStatus: string | null, apply: boolean, run: RunState): Promise<void> {
  const statusId = s.westoreStatusId;
  const target = shipmentStateFor(statusId);
  // An unknown status moves nothing (it was warned about when read).
  if (statusId == null || target === null) return;
  const decision = decideTnluAction(statusId, tnluStatus);
  const live = s.state === "sent";
  const detail = { westoreOrderId: s.westoreOrderId, westoreStatusId: statusId, tnluStatus };

  if (decision.kind === "set") {
    // Only a live shipment moves its order. Once it is closed, a pending order is the owner
    // reopening it, and the sync never overrides the owner.
    if (!live) return;
    if (!apply) {
      await wouldApply(d, s, decision.to, statusId, tnluStatus, run);
      return;
    }
    const now = d.now();
    const at = s.westoreStatusAt && s.westoreStatusAt.getTime() <= now.getTime() ? s.westoreStatusAt : undefined;
    let result: { status: string; skipped?: boolean };
    try {
      result = await d.setOrderStatus(s.orderId, decision.to, SYNC_ACTOR, {
        onlyFrom: ["pending"],
        // Westore cancelled or returned it: the parcel is no longer out, so the lock doesn't apply.
        allowLiveShipment: decision.to === "cancelled",
        at,
      });
    } catch (err) {
      run.warn(`apply_failed:${s.westoreOrderId}`);
      logUnexpected(d, `applying Westore #${s.westoreOrderId} to order #${s.orderNumber}`, err);
      return;
    }
    // Someone changed the order in between; the next run weighs it against what it is now.
    if (result.skipped) {
      run.warn(`apply_skipped:${s.westoreOrderId}`);
      return;
    }
    run.counts.applied += 1;
    const closed = await d.db.closeShipment(s.id, target === "delivered" ? "delivered" : "closed", { tnluStatusApplied: decision.to }, [
      { kind: "tnlu_status", fromValue: tnluStatus, toValue: decision.to, actor: SYNC_ACTOR, detail: { ...detail, at: iso(at ?? now) } },
      { kind: "state", fromValue: "sent", toValue: target, actor: SYNC_ACTOR, detail },
    ]);
    if (closed) run.counts.closed += 1;
    return;
  }

  if (decision.kind === "attention") await raiseAttention(d, s, decision.code, detail, run);

  // Westore is done with it and TNLU already agrees (or can't be moved, or the order is gone):
  // the order stops being locked.
  if (live && target !== "sent") {
    if (await d.db.closeShipment(s.id, target, {}, [{ kind: "state", fromValue: "sent", toValue: target, actor: SYNC_ACTOR, detail }])) {
      run.counts.closed += 1;
    }
  }
}

async function applyObservation(
  d: SyncDeps,
  s: ShipmentRecord,
  detail: WestoreOrderDetail,
  listed: Pick<WestoreOrderRow, "statusId" | "statusLabel"> | null,
  run: RunState,
): Promise<void> {
  const now = d.now();
  const patch = statusPatchFrom(detail, listed, now);
  const moved = patch.westoreStatusId !== s.westoreStatusId || patch.westoreStatus !== s.westoreStatus;
  const event: ShipmentEventInput | null = moved
    ? {
        kind: "westore_status",
        fromValue: s.westoreStatus,
        toValue: patch.westoreStatus,
        actor: SYNC_ACTOR,
        detail: { westoreOrderId: s.westoreOrderId, fromStatusId: s.westoreStatusId, toStatusId: patch.westoreStatusId, at: iso(patch.westoreStatusAt) },
      }
    : null;
  if ((await d.db.updateStatus(s.id, s.westoreOrderId!, patch, event, now)) && moved) run.counts.statusChanges += 1;
  if (patch.westoreStatusId === null) run.warn(`unknown_status:${s.westoreOrderId}`);
}

// ─── the full sync ──────────────────────────────────────────────────────────────────────────

export type WestoreSyncSummary = {
  status: "success" | "error" | "skipped";
  trigger: SyncTrigger;
  syncRunId: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** Why it was skipped: cabinet_disabled | not_connected. */
  reason: string | null;
  error: string | null;
  applyEnabled: boolean | null;
  counts: SyncCounts;
  warnings: string[];
};

type LinkPair = { westoreOrderId: string; orderId: string; orderNumber: number };

type Observation = {
  page: OrdersListPage & { complete: boolean };
  /** The window's rows, made in the last 14 days and claimed by no shipment: what auto-link and the owner's list look at. */
  open: WestoreOrderRow[];
  /** Every tracked order seen, window or lookup. */
  seenRows: Map<string, WestoreOrderRow>;
  /** Shipments whose Westore order a complete search by its own id didn't find. */
  missing: Set<string>;
  /** Shipment id → its order's page, for the ones whose status moved. */
  details: Map<string, WestoreOrderDetail>;
  /** Westore id → its page, read for its comment. */
  linkDetails: Map<string, WestoreOrderDetail>;
  /** Westore id → the TNLU numbers its comment names (read now or on an earlier run). */
  markers: Map<string, number[]>;
  /** Marker links to make, each with its page read this run. */
  pairs: LinkPair[];
  finance: FinanceCapture | null;
};

/** "TNLU #160 TNLU #161" from cached marker numbers: what matching.ts reads markers out of. */
function commentsFrom(markers: Map<string, number[]>): Map<string, string | null> {
  return new Map([...markers].map(([id, numbers]) => [id, numbers.length ? numbers.map((n) => `TNLU #${n}`).join(" ") : null]));
}

async function observe(
  d: SyncDeps,
  tracked: ShipmentRecord[],
  claimed: ReadonlySet<string>,
  pending: PendingOrder[],
  seenBefore: Record<string, number[]>,
  lastFinance: { capturedAt: Date; data: unknown } | null,
  run: RunState,
): Promise<Observation> {
  const now = d.now();
  const dateFrom = searchDateFrom(syncWindowStart(tracked, now));

  // 1. The list. Several cabinet calls rather than one long hold, so a send waiting for the
  //    session gets it in between.
  const page = await d.withCabinet((ops) => ops.listOrders({ dateFrom, perPage: 250 }));
  const rows = page.result.kind === "rows" ? page.result.rows : [];
  run.counts.listed = rows.length;
  if (!page.complete) run.warn("list_incomplete");
  const seenRows = new Map(rows.map((r) => [r.westoreOrderId, r]));

  // 2. Tracked orders the list didn't show (older, or past its first page): one by one, by id.
  const missing = tracked
    .filter((s) => !seenRows.has(s.westoreOrderId!))
    .sort((a, b) => (a.lastCheckedAt?.getTime() ?? 0) - (b.lastCheckedAt?.getTime() ?? 0));
  if (missing.length > MAX_LOOKUPS) run.warn(`lookups_capped:${missing.length - MAX_LOOKUPS}`);
  const lookups = missing.slice(0, MAX_LOOKUPS);
  const absent = new Set<string>();
  if (lookups.length > 0) {
    await d.withCabinet(async (ops) => {
      for (const s of lookups) {
        const found = await ops.listOrders({ q: s.westoreOrderId!, perPage: 250 });
        run.counts.lookedUp += 1;
        // The search also matches phone numbers; only the exact id is this order.
        const row = found.result.kind === "rows" ? found.result.rows.find((r) => r.westoreOrderId === s.westoreOrderId) : undefined;
        if (row) seenRows.set(row.westoreOrderId, row);
        else {
          run.warn(`${found.complete ? "not_in_westore" : "lookup_incomplete"}:${s.westoreOrderId}`);
          if (found.complete) absent.add(s.id);
        }
      }
    });
  }

  // 3. Orders whose status moved: their own page, for the time of the change, tariff and tracking.
  const changed = tracked.filter((s) => {
    const row = seenRows.get(s.westoreOrderId!);
    return row && (row.statusId !== s.westoreStatusId || row.statusLabel !== s.westoreStatus);
  });
  const details = new Map<string, WestoreOrderDetail>();
  if (changed.length > 0) {
    await d.withCabinet(async (ops) => {
      for (const s of changed) {
        try {
          details.set(s.id, await ops.viewOrder(s.westoreOrderId!));
          run.counts.viewed += 1;
        } catch (err) {
          // One odd order page is skipped on its own; anything else (session, network) stops the run.
          if (!isLayoutError(err)) throw err;
          run.warn(`view_layout:${s.westoreOrderId}`);
        }
      }
    });
  }

  // 4. Cabinet orders nobody is linked to: read each one's comment once, for TNLU's marker.
  const markers = new Map(Object.entries(seenBefore));
  const linkFrom = now.getTime() - LINK_WINDOW_MS;
  const open = rows.filter((r) => !claimed.has(r.westoreOrderId) && r.createdAt.getTime() >= linkFrom);
  const toRead = open.filter((r) => !isDeadAtWestore(r.statusId) && !markers.has(r.westoreOrderId)).slice(0, MAX_COMMENT_READS);
  const linkDetails = new Map<string, WestoreOrderDetail>();
  const readPage = async (ops: SyncOps, westoreOrderId: string, warning: string) => {
    try {
      const detail = await ops.viewOrder(westoreOrderId);
      linkDetails.set(westoreOrderId, detail);
      markers.set(westoreOrderId, markersIn(detail.comment));
      run.counts.commentsRead += 1;
    } catch (err) {
      if (!isLayoutError(err)) throw err;
      run.warn(`${warning}:${westoreOrderId}`);
    }
  };
  if (toRead.length > 0) {
    await d.withCabinet(async (ops) => {
      for (const r of toRead) await readPage(ops, r.westoreOrderId, "comment_layout");
    });
  }

  // Marker links: the comment names exactly one pending order and the phone agrees. Each is
  // linked with its page read now (status, its time), so a marker cached on an earlier run is
  // read once more before it moves anything.
  const candidates = markerLinkPairs(
    open,
    commentsFrom(markers),
    pending.map((o) => ({ id: o.id, orderNumber: o.orderNumber, phone: o.phone })),
    claimed,
  );
  const unread = candidates.filter((p) => !linkDetails.has(p.westoreOrderId));
  if (unread.length > 0) {
    await d.withCabinet(async (ops) => {
      for (const p of unread) await readPage(ops, p.westoreOrderId, "link_layout");
    });
  }
  // Re-checked on the page just read: the comment must still name that order and no other.
  const pairs = candidates.filter((p) => {
    const detail = linkDetails.get(p.westoreOrderId);
    const named = detail ? markersIn(detail.comment) : [];
    return named.length === 1 && named[0] === p.orderNumber;
  });

  // Possible second parcels (fullSync raises them on the live shipment): like a link, confirmed on
  // the order's page this run, never on a marker cached from an earlier one. Not re-read once the
  // shipment already carries the flag.
  const live = tracked.filter((s) => s.state === "sent" && s.attention !== "possible_duplicate");
  const doubtful = open.filter((r) => {
    const named = markers.get(r.westoreOrderId) ?? [];
    return (
      !isDeadAtWestore(r.statusId) &&
      !linkDetails.has(r.westoreOrderId) &&
      named.length === 1 &&
      live.some((s) => s.orderNumber === named[0] && s.westoreOrderId !== r.westoreOrderId && samePhone(r.phoneDigits, s.phone))
    );
  });
  if (doubtful.length > 0) {
    await d.withCabinet(async (ops) => {
      for (const r of doubtful.slice(0, MAX_COMMENT_READS)) await readPage(ops, r.westoreOrderId, "duplicate_layout");
    });
  }

  // 5. Finance, hourly. Its failures are warnings: money figures never stop status sync.
  let finance: FinanceCapture | null = null;
  if (isFinanceDue(lastFinance?.capturedAt ?? null, now)) {
    try {
      finance = await d.withCabinet((ops) => readWestoreFinance(ops, page.header, readFinanceSnapshotData(lastFinance?.data), now));
    } catch (err) {
      finance = { kind: "failed", reason: `finance_${readFailure(err)}`, warnings: [] };
    }
  }

  return { page, open, seenRows, missing: absent, details, linkDetails, markers, pairs, finance };
}

async function fullSync(d: SyncDeps, trigger: SyncTrigger): Promise<WestoreSyncSummary> {
  const run = newRunState();
  const startedAt = d.now();
  const summary = (fields: Partial<WestoreSyncSummary>): WestoreSyncSummary => ({
    status: "skipped",
    trigger,
    syncRunId: null,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    reason: null,
    error: null,
    applyEnabled: null,
    counts: run.counts,
    warnings: run.warnings,
    ...fields,
  });

  if (!d.cabinetEnabled()) return summary({ reason: "cabinet_disabled" });
  if (!(await d.accountConnected())) return summary({ reason: "not_connected" });

  const runId = await d.db.startRun(trigger, startedAt);
  let applyEnabled: boolean | null = null;
  let financeOutcome = "not_due";
  const rawLog = (extra: Record<string, unknown> = {}) => ({
    trigger,
    applyEnabled,
    counts: run.counts,
    warnings: run.warnings,
    finance: financeOutcome,
    ...extra,
  });
  const recordsSynced = () =>
    run.counts.resolved + run.counts.statusChanges + run.counts.applied + run.counts.closed + run.counts.autoLinked;

  try {
    await lightPass(d, run);
    applyEnabled = await d.syncApplyEnabled();

    const now = d.now();
    const reversalSince = new Date(now.getTime() - REVERSAL_WINDOW_MS);
    const tracked = await d.db.trackedShipments(reversalSince);
    run.counts.tracked = tracked.length;
    const claimed = await d.db.claimedIds();
    const pending = await d.db.pendingUnshippedOrders();
    const unlinkedBefore = readUnlinkedSnapshot((await d.db.latestSnapshot("unlinked"))?.data);
    const lastFinance = await d.db.latestSnapshot(FINANCE_SNAPSHOT_KIND);

    // ── read everything first: a layout or connection error ends the run here, nothing changed ──
    const seen = await observe(d, tracked, claimed, pending, unlinkedBefore.seen, lastFinance, run);

    // ── then change ──
    // a. Westore statuses, from each moved order's own page.
    for (const s of tracked) {
      const detail = seen.details.get(s.id);
      if (detail) await applyObservation(d, s, detail, seen.seenRows.get(s.westoreOrderId!) ?? null, run);
    }
    await d.db.touchChecked(
      tracked.filter((s) => seen.seenRows.has(s.westoreOrderId!) && !seen.details.has(s.id)).map((s) => s.id),
      d.now(),
    );
    // A parcel TNLU still counts as out that Westore's own search by its number doesn't find
    // (deleted there, or a wrong link): the order stays locked here, so the owner must be told.
    for (const s of tracked) {
      if (s.state === "sent" && seen.missing.has(s.id)) {
        await raiseAttention(d, s, "needs_owner", { why: "not_found_in_westore", westoreOrderId: s.westoreOrderId }, run);
      }
    }

    // b. Cabinet orders made by hand whose comment names exactly one pending order with the same phone.
    const linkedOrders = new Set<string>();
    for (const pair of seen.pairs) {
      const row = seen.open.find((r) => r.westoreOrderId === pair.westoreOrderId)!;
      const patch = statusPatchFrom(seen.linkDetails.get(pair.westoreOrderId)!, row, d.now());
      const result = await d.store.linkNew({
        orderId: pair.orderId,
        westoreOrderId: pair.westoreOrderId,
        actor: SYNC_ACTOR,
        source: "auto-link",
        westoreStatusId: patch.westoreStatusId,
        westoreStatus: patch.westoreStatus,
        westoreStatusAt: patch.westoreStatusAt,
        phone: normalizeGeorgianMobile(row.phoneDigits) ?? row.phoneDigits,
        codGel: row.codGel,
        cityName: row.cityName,
        detail: { via: "marker", orderNumber: pair.orderNumber },
      });
      if (result.kind !== "linked") {
        run.warn(`autolink_${result.kind}:${pair.westoreOrderId}`);
        continue;
      }
      run.counts.autoLinked += 1;
      claimed.add(pair.westoreOrderId);
      linkedOrders.add(pair.orderId);
      // linkNew records the status; the page also gave tariff, tracking and the returning flag.
      await d.db.updateStatus(result.shipment.id, pair.westoreOrderId, patch, null, d.now());
    }

    // c. TNLU statuses: every tracked shipment (and the ones just linked), against its current Westore status.
    const current = await d.db.trackedShipments(reversalSince);
    const statuses = await d.db.orderStatuses([...new Set(current.map((s) => s.orderId))]);
    for (const s of current) await settle(d, s, statuses.get(s.orderId) ?? null, applyEnabled, run);

    // A second, unclaimed cabinet order carrying the marker (and phone) of an order Westore already
    // has under another number: two parcels may go out for one sale (a first send that showed up
    // late, an idempotency_key Westore ignored, a wrong manual link). Never linked or moved by
    // itself: the owner is told on the order's own shipment. Only against a LIVE one: while it is
    // live no other send of that order can be claimed, so the second order can't be a resend
    // still finishing (its own read-back links it a moment later).
    for (const row of seen.open) {
      if (claimed.has(row.westoreOrderId) || isDeadAtWestore(row.statusId)) continue;
      // Its page as read this run (observe re-reads a cached marker before it counts).
      const page = seen.linkDetails.get(row.westoreOrderId);
      const named = page ? markersIn(page.comment) : [];
      if (named.length !== 1) continue;
      const holder = current.find(
        (s) => s.state === "sent" && s.orderNumber === named[0] && s.westoreOrderId !== row.westoreOrderId && samePhone(row.phoneDigits, s.phone),
      );
      // Fresh: settle may have raised another code on it a moment ago.
      const fresh = holder ? await d.db.shipment(holder.id) : null;
      if (fresh) {
        await raiseAttention(d, fresh, "possible_duplicate", { westoreOrderId: fresh.westoreOrderId, possibleDuplicates: [row.westoreOrderId] }, run);
      }
    }

    // d. The owner's list of live cabinet orders nobody is linked to, with phone + COD suggestions.
    const stillOpen = seen.open.filter((r) => !claimed.has(r.westoreOrderId));
    const stillPending = pending.filter((o) => !linkedOrders.has(o.id));
    const suggestions = suggestLinkPairs(stillOpen, stillPending, claimed, commentsFrom(seen.markers)).map((p) => ({
      ...p,
      orderNumber: stillPending.find((o) => o.id === p.orderId)!.orderNumber,
      reason: "phone_and_cod" as const,
    }));
    const listedOpen = stillOpen.filter((r) => r.statusId === null || [1, 2, 4, 7, 8].includes(r.statusId));
    const inWindow = new Set(seen.page.result.kind === "rows" ? seen.page.result.rows.map((r) => r.westoreOrderId) : []);
    const unlinked: WestoreUnlinkedSnapshotData = {
      orders: listedOpen.map((r) => unlinkedView(r, seen.markers.get(r.westoreOrderId))),
      suggestions,
      // Only orders still in the list's window; anything older is never read again anyway.
      seen: Object.fromEntries([...seen.markers].filter(([id]) => inWindow.has(id))),
    };
    run.counts.suggestions = suggestions.length;
    run.counts.unlinked = listedOpen.length;
    await d.db.saveSnapshot("unlinked", unlinked, d.now(), { keepLatestOnly: true });

    // e. Finance, when it was due and read in full.
    if (seen.finance?.kind === "captured") {
      const at = d.now();
      await d.db.saveSnapshot(FINANCE_SNAPSHOT_KIND, seen.finance.data, at, { before: new Date(at.getTime() - FINANCE_KEEP_MS) });
      financeOutcome = "captured";
    } else if (seen.finance) {
      financeOutcome = seen.finance.reason;
    }
    for (const w of seen.finance?.warnings ?? []) run.warn(w);

    // f. Stock follows the shelf. Its own trouble is a warning: everything above is already applied.
    if (d.stockFollow) {
      try {
        const result = await d.stockFollow({
          // Unclaimed, still at Westore, and not already naming a TNLU order: what a pending order's phone may belong to.
          cabinetRows: stillOpen
            .filter((r) => !isDeadAtWestore(r.statusId) && (seen.markers.get(r.westoreOrderId) ?? []).length === 0)
            .map((r) => ({ westoreOrderId: r.westoreOrderId, createdAt: r.createdAt, statusId: r.statusId, phoneDigits: r.phoneDigits })),
          unlinkedLive: listedOpen.length,
        });
        for (const w of result.warnings) run.warn(w);
      } catch (err) {
        run.warn("stock_follow_error");
        logUnexpected(d, "stock follow", err);
      }
    }

    const finishedAt = d.now();
    await d.db.finishRun(runId, { status: "success", recordsSynced: recordsSynced(), errorMessage: null, rawLog: rawLog() }, finishedAt);
    return summary({ status: "success", syncRunId: runId, finishedAt: finishedAt.toISOString(), applyEnabled });
  } catch (err) {
    const message = describeSyncError(err);
    logUnexpected(d, "full sync", err);
    const layout = isLayoutError(err) ? { page: (err as { page?: unknown }).page, fp: (err as { fp?: unknown }).fp } : null;
    const finishedAt = d.now();
    try {
      await d.db.finishRun(runId, { status: "error", recordsSynced: recordsSynced(), errorMessage: message, rawLog: rawLog({ layout }) }, finishedAt);
    } catch (bookkeeping) {
      logUnexpected(d, "recording the failed sync", bookkeeping);
    }
    return summary({ status: "error", syncRunId: runId, finishedAt: finishedAt.toISOString(), error: message, applyEnabled });
  }
}

// One full sync per process at a time: on globalThis, so the scheduler (bundled apart, via
// instrumentation) and the routes share it. withCabinet already serializes the cabinet itself.
type SyncState = { inFlight: Promise<WestoreSyncSummary> | null; lastStartedAt: number; last: WestoreSyncSummary | null };
const g = globalThis as typeof globalThis & { __tnluWestoreSync?: SyncState; __tnluWestoreRefresh?: Map<string, number> };
const syncState = (g.__tnluWestoreSync ??= { inFlight: null, lastStartedAt: 0, last: null });

/**
 * The full sync (light pass included). A call while one runs gets that run's result instead of
 * starting another. Never rejects: failures come back as status "error", recorded in a SyncRun.
 */
export function runWestoreSync(options: { trigger: SyncTrigger }, deps?: SyncDeps): Promise<WestoreSyncSummary> {
  if (syncState.inFlight) return syncState.inFlight;
  const run = (async () => fullSync(deps ?? (await productionDeps()), options.trigger))().catch(
    (err): WestoreSyncSummary => ({
      status: "error",
      trigger: options.trigger,
      syncRunId: null,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      reason: null,
      error: describeSyncError(err),
      applyEnabled: null,
      counts: newRunState().counts,
      warnings: [],
    }),
  );
  syncState.inFlight = run;
  syncState.lastStartedAt = Date.now();
  void run.then((result) => {
    syncState.last = result;
    if (syncState.inFlight === run) syncState.inFlight = null;
  });
  return run;
}

export type ManualSyncStart =
  | { kind: "running"; run: Promise<WestoreSyncSummary>; joined: boolean }
  | { kind: "throttled"; retryAfterMs: number; last: WestoreSyncSummary | null };

/** "Check Westore now": joins a run in progress, or answers with the last one if it started under a minute ago. */
export function startManualWestoreSync(deps?: SyncDeps): ManualSyncStart {
  if (syncState.inFlight) return { kind: "running", run: syncState.inFlight, joined: true };
  const since = Date.now() - syncState.lastStartedAt;
  if (since < MANUAL_SYNC_MIN_GAP_MS) return { kind: "throttled", retryAfterMs: MANUAL_SYNC_MIN_GAP_MS - since, last: syncState.last };
  return { kind: "running", run: runWestoreSync({ trigger: "manual" }, deps), joined: false };
}

/** Whether the scheduler should run the full sync now: none recorded yet, or the last began an hour ago. */
export async function isFullSyncDue(deps?: SyncDeps): Promise<boolean> {
  const d = deps ?? (await productionDeps());
  const last = await d.db.lastRunStartedAt();
  return !last || d.now().getTime() - last.getTime() >= FULL_SYNC_EVERY_MS - TICK_SLACK_MS;
}

// ─── "check now" on one order ───────────────────────────────────────────────────────────────

export type RefreshResult = {
  status: "checked" | "throttled" | "busy" | "nothing_to_check" | "unavailable";
  /** Georgian, for the owner. */
  message: string;
  shipment: ShipmentRecord | null;
  events: ShipmentEventRecord[];
};

const refreshedAt = (g.__tnluWestoreRefresh ??= new Map<string, number>());

/**
 * One order's shipment, checked now: an unknown send is looked for by its marker; a sent,
 * delivered or closed one has its Westore page read and is weighed like the sync weighs it.
 * At most once per 20 s per shipment. Null when neither the order nor a shipment exists.
 */
export async function refreshShipmentForOrder(orderId: string, deps?: SyncDeps): Promise<RefreshResult | null> {
  const d = deps ?? (await productionDeps());
  await d.store.reapDeadBoots({ orderId });
  const s = await d.store.latestShipment(orderId);
  const view = async (status: RefreshResult["status"], message: string): Promise<RefreshResult> => ({
    status,
    message,
    shipment: await d.store.latestShipment(orderId),
    events: await d.store.events(orderId, 50),
  });
  if (!s) return (await d.db.orderExists(orderId)) ? view("nothing_to_check", "ეს შეკვეთა Westore-ში არ გაგზავნილა.") : null;
  if (s.state === "sending") return view("busy", "შეკვეთა ახლა იგზავნება Westore-ში; შედეგი მალე გამოჩნდება.");
  const followed = s.westoreOrderId !== null && ["sent", "delivered", "closed"].includes(s.state);
  if (s.state !== "unknown" && !followed) return view("nothing_to_check", "Westore-ში შესამოწმებელი არაფერია.");

  const nowMs = d.now().getTime();
  for (const [id, at] of refreshedAt) if (nowMs - at > 10 * MINUTE) refreshedAt.delete(id);
  const last = refreshedAt.get(s.id);
  if (last !== undefined && nowMs - last < REFRESH_MIN_GAP_MS) return view("throttled", "ახლახან შემოწმდა; სცადეთ რამდენიმე წამში.");
  refreshedAt.set(s.id, nowMs);

  if (!d.cabinetEnabled()) return view("unavailable", "ეს სერვერი Westore-ს ვერ ამოწმებს (WESTORE_CABINET არ არის ჩართული).");
  if (!(await d.accountConnected())) return view("unavailable", "Westore არ არის დაკავშირებული — შეიყვანეთ კაბინეტის მონაცემები პარამეტრებში.");

  const run = newRunState();
  try {
    if (s.state === "unknown") {
      const outcome = await resolveOne(d, s, run);
      if (outcome !== "found") {
        return view(
          outcome === "stopped" ? "unavailable" : "checked",
          outcome === "stopped" ? "Westore-ის შემოწმება ვერ მოხერხდა; სცადეთ მოგვიანებით." : "Westore-ში ეს შეკვეთა ჯერ არ ჩანს; ავტომატურად ვამოწმებთ.",
        );
      }
    } else {
      // Its own page only: it carries the status, its time, tariff and tracking.
      const detail = await d.withCabinet((ops) => ops.viewOrder(s.westoreOrderId!));
      await applyObservation(d, s, detail, null, run);
    }
    const fresh = await d.db.shipment(s.id);
    if (fresh?.westoreOrderId && ["sent", "delivered", "closed"].includes(fresh.state)) {
      const tnlu = (await d.db.orderStatuses([fresh.orderId])).get(fresh.orderId) ?? null;
      await settle(d, fresh, tnlu, await d.syncApplyEnabled(), run);
    }
  } catch (err) {
    logUnexpected(d, `checking order #${s.orderNumber}`, err);
    return view("unavailable", `Westore-ის შემოწმება ვერ მოხერხდა: ${describeSyncError(err)}`);
  }
  const unknownStatus = run.warnings.some((w) => w.startsWith("unknown_status:"));
  return view("checked", unknownStatus ? "შემოწმდა. Westore-ის სტატუსი ჩვენთვის უცნობია — შეკვეთა არ შეცვლილა." : "შემოწმდა.");
}
