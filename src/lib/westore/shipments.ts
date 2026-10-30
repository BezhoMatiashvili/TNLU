import { Prisma, type WestoreShipment, type WestoreShipmentEvent } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isBundleKind, loadBundleContents, snapshotOf, type BundleContents } from "@/lib/sales/bundles";
import { isDeadHolder } from "@/lib/westore/boot";
import { idempotencyKeyFor } from "@/lib/westore/core/idempotency";
import { reapDecision } from "@/lib/westore/core/outcome";
import { CUSTOMER_REQUEST_CODES } from "@/lib/westore/core/statusMap";
import type { LineForSend, OrderForSend } from "@/lib/westore/core/payload";
import { WESTORE_SENT_ORDERS_KEY } from "@/lib/westore/orders";

/**
 * The database side of handing an order to Westore. Every write that a send depends on is a
 * compare-and-set, because the cabinet calls in between are slow and can't be inside a
 * transaction:
 *
 *  - claimShipment: ONE short transaction that records the send BEFORE anything goes to Westore.
 *    It takes the same advisory lock as recordOrder (so the bot can't amend the order mid-claim),
 *    locks the order row, and requires: still pending, unchanged since the preview, no live
 *    shipment. activeOrderId's UNIQUE index is the last word on "one live shipment per order".
 *  - setPhase / finalize: WHERE state = 'sending' AND holder = me. Zero rows before the POST means
 *    stop and post nothing; after the POST it means someone else touched the row, and the outcome
 *    is written as an orphan_outcome event + attention instead of being dropped.
 *  - reapDeadBoots: only rows whose holder's process is gone (boot.ts), decided by phase
 *    (core/outcome.ts reapDecision): before the submit → failed, from the submit on → unknown.
 *
 * This file is the Prisma implementation of ShipmentStore; send.ts takes the store as a
 * dependency so its tests run on an in-memory one.
 */

export type ShipmentState = "sending" | "unknown" | "sent" | "delivered" | "closed" | "failed" | "unlinked";
/** sending | unknown | sent: exactly when activeOrderId is set. */
export const LIVE_SHIPMENT_STATES: readonly ShipmentState[] = ["sending", "unknown", "sent"];
export type SendPhase = "precheck" | "cart" | "submitting" | "readback";
/** One cart line this send put into Westore's cart: the add-order page's product_id and how many. */
export type CartRef = { cabinetId: string; qty: number };

/** A westore_shipment row with plain numbers instead of Decimals. */
export type ShipmentRecord = {
  id: string;
  orderId: string;
  orderNumber: number;
  activeOrderId: string | null;
  state: string;
  phase: string | null;
  holder: string | null;
  source: string;
  generation: number;
  idempotencyKey: string | null;
  westoreOrderId: string | null;
  westoreStatusId: number | null;
  westoreStatus: string | null;
  westoreStatusAt: Date | null;
  returning: boolean;
  trackingNumber: string | null;
  deliveryTariffGel: number | null;
  phone: string;
  codGel: number;
  cashEnabled: boolean;
  cityId: string | null;
  cityName: string | null;
  shippingType: string | null;
  payload: unknown;
  cartAdded: CartRef[] | null;
  outcomeMessage: string | null;
  failReason: string | null;
  attention: string | null;
  resolveAttempts: number;
  sendStartedAt: Date | null;
  lastCheckedAt: Date | null;
  tnluStatusApplied: string | null;
  actor: string;
  createdAt: Date;
  updatedAt: Date;
};

export type ShipmentEventInput = {
  kind: string;
  fromValue?: string | null;
  toValue?: string | null;
  actor: string;
  /** Ids, codes, counts and sanitized Westore text only — never cookies, csrf or pages. */
  detail?: Record<string, unknown> | null;
};

export type ShipmentEventRecord = {
  id: string;
  shipmentId: string;
  at: Date;
  kind: string;
  fromValue: string | null;
  toValue: string | null;
  actor: string;
  detail: unknown;
};

/** What the send plan needs from the database about one order. */
export type SendOrderData = {
  order: OrderForSend & { createdAt: Date; updatedAt: Date; conversationId: string | null };
  lines: LineForSend[];
  bundleContents: BundleContents;
  products: Record<string, { name: string; sku: string }>;
  participantName: string | null;
};

export type ClaimInput = {
  orderId: string;
  /** The order's updatedAt the preview (and the owner's confirm token) was built on. */
  expectedUpdatedAt: Date;
  holder: string;
  actor: string;
  source: string;
  phone: string;
  codGel: number;
  cashEnabled: boolean;
  cityId: string;
  cityName: string | null;
  shippingType: string;
  /** What will be submitted (plan fields, passed-over ids); never cookies, csrf or pages. */
  payload: Record<string, unknown>;
  /**
   * The owner changed the cash-on-delivery amount: the order total becomes it, inside this
   * transaction, so what the courier collects and what TNLU counts never disagree.
   */
  setOrderTotalGel?: number | null;
};

export type ClaimResult =
  | { kind: "claimed"; shipment: ShipmentRecord; reused: boolean; previousCartAdded: CartRef[] | null }
  | { kind: "busy" | "changed" | "blocked"; message: string };

type FinalizeCommon = {
  outcomeMessage: string;
  actor: string;
  attention?: string | null;
  /** What this send left in Westore's cart; null once nothing of ours is there. Untouched when left out. */
  cartAdded?: CartRef[] | null;
  detail?: Record<string, unknown> | null;
};
export type FinalizeInput =
  | (FinalizeCommon & {
      state: "sent";
      westoreOrderId: string;
      source?: string;
      westoreStatusId?: number | null;
      westoreStatus?: string | null;
      westoreStatusAt?: Date | null;
    })
  | (FinalizeCommon & { state: "failed" | "unknown"; failReason: string });

export type FinalizeResult = { kind: "applied" } | { kind: "lost" } | { kind: "westore_id_taken" };

export type LinkInput = {
  orderId: string;
  westoreOrderId: string;
  actor: string;
  source: string;
  westoreStatusId: number | null;
  westoreStatus: string | null;
  westoreStatusAt: Date | null;
  phone: string;
  codGel: number;
  cityName: string | null;
  detail?: Record<string, unknown> | null;
};

export type LinkResult =
  | { kind: "linked"; shipment: ShipmentRecord }
  | { kind: "busy" | "blocked" | "taken" | "lost"; message: string };

/**
 * cleared: the flag is gone and the row is returned as it is now. none: no shipment of the order
 * carries a flag. changed: the flag is not the code the owner saw any more — nothing was cleared.
 */
export type ClearAttentionResult = { kind: "cleared"; shipment: ShipmentRecord } | { kind: "none" } | { kind: "changed" };

/** Everything send.ts needs from the database. shipmentStore below is the real one. */
export interface ShipmentStore {
  loadOrder(orderId: string): Promise<SendOrderData | null>;
  orderExists(orderId: string): Promise<boolean>;
  liveShipment(orderId: string): Promise<ShipmentRecord | null>;
  /** The order's newest hand-over: highest generation (each new row takes max + 1). */
  latestShipment(orderId: string): Promise<ShipmentRecord | null>;
  events(orderId: string, limit?: number): Promise<ShipmentEventRecord[]>;
  /** Westore ids held by any other shipment, plus ids the owner unlinked from this order. */
  claimedWestoreIds(orderId: string, exceptShipmentId?: string | null): Promise<Set<string>>;
  claim(input: ClaimInput): Promise<ClaimResult>;
  setPhase(id: string, holder: string, phase: SendPhase, patch?: { cartAdded?: CartRef[] | null }): Promise<boolean>;
  finalize(id: string, holder: string, input: FinalizeInput): Promise<FinalizeResult>;
  addEvent(shipmentId: string, event: ShipmentEventInput): Promise<void>;
  /**
   * Sets attention whatever the row's state: for outcomes that must never be dropped. The event
   * always lands; the code replaces anything but a customer's request (core/statusMap.ts).
   */
  flagAttention(shipmentId: string, code: string, event: ShipmentEventInput): Promise<void>;
  reapDeadBoots(filter?: { orderId?: string; shipmentIds?: string[] }): Promise<number>;
  /** A new "sent" row for a Westore order made elsewhere (owner's link, pre-send duplicate). */
  linkNew(input: LinkInput): Promise<LinkResult>;
  /** unknown → sent once the order is seen in Westore (owner's link, or the marker read back). */
  resolveUnknown(id: string, input: Omit<LinkInput, "orderId" | "phone" | "codGel" | "cityName">): Promise<LinkResult>;
  /** unknown → failed on the owner's word that Westore doesn't have it: the order may be sent again. */
  allowResend(id: string, actor: string, detail?: Record<string, unknown>): Promise<boolean>;
  /** A wrong link: the Westore id is released, the old one kept in the event. */
  unlink(id: string, westoreOrderId: string, reason: string, actor: string): Promise<boolean>;
  /**
   * The owner's "resolved": `code` comes off the order's newest shipment that carries a flag, by a
   * compare-and-set on that code, so a flag raised since the owner looked (another code, or one on
   * a newer shipment) stays. A customer's request is cleared too: this is the owner answering it,
   * not an automatic outcome (core/statusMap.ts). Only the value is compared, so the same code
   * raised again in between goes with it.
   */
  clearAttention(orderId: string, code: string, actor: string, note?: string | null): Promise<ClearAttentionResult>;
}

// ─── mapping ────────────────────────────────────────────────────────────────────────────────

/** [{cabinetId, qty}] as stored; anything else reads as nothing recorded. */
export function readCartRefs(value: unknown): CartRef[] | null {
  if (!Array.isArray(value)) return null;
  const refs: CartRef[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const { cabinetId, qty } = entry as Record<string, unknown>;
    if (typeof cabinetId !== "string" || !/^\d+$/.test(cabinetId) || !Number.isSafeInteger(qty) || (qty as number) < 1) return null;
    refs.push({ cabinetId, qty: qty as number });
  }
  return refs;
}

export function toShipmentRecord(row: WestoreShipment): ShipmentRecord {
  return {
    ...row,
    deliveryTariffGel: row.deliveryTariffGel == null ? null : Number(row.deliveryTariffGel),
    codGel: Number(row.codGel),
    cartAdded: readCartRefs(row.cartAdded),
  };
}

function toEventRecord(row: WestoreShipmentEvent): ShipmentEventRecord {
  return { ...row, detail: row.detail };
}

/** The shipment as the order page, MCP and polling clients see it. Dates are ISO strings. */
export type ShipmentDto = {
  id: string;
  orderNumber: number;
  state: string;
  westoreOrderId: string | null;
  westoreStatusId: number | null;
  westoreStatus: string | null;
  westoreStatusAt: string | null;
  trackingNumber: string | null;
  deliveryTariffGel: number | null;
  codGel: number;
  cityId: string | null;
  cityName: string | null;
  shippingType: string | null;
  attention: string | null;
  sendStartedAt: string | null;
  lastCheckedAt: string | null;
  // additive, for the order card
  source: string;
  phase: string | null;
  returning: boolean;
  failReason: string | null;
  /** Georgian, for the owner: what happened and what to do. */
  message: string | null;
  /** The order in Westore's cabinet, once there is one. */
  cabinetUrl: string | null;
  updatedAt: string;
};

export type ShipmentEventDto = {
  id: string;
  shipmentId: string;
  at: string;
  kind: string;
  from: string | null;
  to: string | null;
  actor: string;
  detail: unknown;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function cabinetOrderUrl(westoreOrderId: string): string {
  return `https://westore.ge/platform/view-order.php?id=${encodeURIComponent(westoreOrderId)}`;
}

export function toShipmentDto(row: ShipmentRecord): ShipmentDto {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    state: row.state,
    westoreOrderId: row.westoreOrderId,
    westoreStatusId: row.westoreStatusId,
    westoreStatus: row.westoreStatus,
    westoreStatusAt: iso(row.westoreStatusAt),
    trackingNumber: row.trackingNumber,
    deliveryTariffGel: row.deliveryTariffGel,
    codGel: row.codGel,
    cityId: row.cityId,
    cityName: row.cityName,
    shippingType: row.shippingType,
    attention: row.attention,
    sendStartedAt: iso(row.sendStartedAt),
    lastCheckedAt: iso(row.lastCheckedAt),
    source: row.source,
    phase: row.phase,
    returning: row.returning,
    failReason: row.failReason,
    message: row.outcomeMessage,
    cabinetUrl: row.westoreOrderId ? cabinetOrderUrl(row.westoreOrderId) : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toShipmentEventDto(row: ShipmentEventRecord): ShipmentEventDto {
  return {
    id: row.id,
    shipmentId: row.shipmentId,
    at: row.at.toISOString(),
    kind: row.kind,
    from: row.fromValue,
    to: row.toValue,
    actor: row.actor,
    detail: row.detail ?? null,
  };
}

// ─── the Prisma store ───────────────────────────────────────────────────────────────────────

const NOTHING_SENT = "Westore-ში არაფერი გაგზავნილა: გაგზავნა შეწყდა შეკვეთის გაფორმებამდე. შეგიძლიათ ხელახლა სცადოთ.";
const MAYBE_SENT =
  "გაგზავნა შეწყდა Westore-ში შეკვეთის გაფორმებისას: შეკვეთა შეიძლება შეიქმნა. ავტომატურად ვამოწმებთ — ხელახლა ნუ გააგზავნით.";

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** A transaction that couldn't get its locks or finish in time: "try again", not a crash. */
function isTransactionTimeout(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2028";
}

const json = (value: unknown) => value as Prisma.InputJsonValue;
const jsonOrNull = (value: unknown) => (value == null ? Prisma.DbNull : (value as Prisma.InputJsonValue));

/**
 * An updateMany that writes `attention` only over no request of a customer's (core/statusMap.ts
 * CUSTOMER_REQUEST_CODES): the bot may flag one on a live row at any moment, mid-send included.
 * Two statements, so a request set concurrently is re-checked after the row lock instead of being
 * overwritten. `NOT IN` alone never matches a NULL attention, hence the explicit null branch.
 * Returns how many rows took the write (0 = the compare-and-set in `where` lost).
 */
async function updateKeepingCustomerRequest(
  tx: Prisma.TransactionClient,
  where: Prisma.WestoreShipmentWhereInput,
  data: Prisma.WestoreShipmentUpdateManyMutationInput,
): Promise<number> {
  if (data.attention === undefined) return (await tx.westoreShipment.updateMany({ where, data })).count;
  const codes = [...CUSTOMER_REQUEST_CODES];
  const free = await tx.westoreShipment.updateMany({
    where: { AND: [where, { OR: [{ attention: null }, { attention: { notIn: codes } }] }] },
    data,
  });
  if (free.count > 0) return free.count;
  const kept: Prisma.WestoreShipmentWhereInput = { AND: [where, { attention: { in: codes } }] };
  const rest = { ...data };
  delete rest.attention;
  if (Object.keys(rest).length === 0) return tx.westoreShipment.count({ where: kept });
  return (await tx.westoreShipment.updateMany({ where: kept, data: rest })).count;
}

function eventData(shipmentId: string, event: ShipmentEventInput): Prisma.WestoreShipmentEventUncheckedCreateInput {
  return {
    shipmentId,
    kind: event.kind,
    fromValue: event.fromValue ?? null,
    toValue: event.toValue ?? null,
    actor: event.actor,
    detail: event.detail == null ? Prisma.DbNull : json(event.detail),
  };
}

function liveMessage(live: { state: string; westoreOrderId: string | null }, orderNumber: number): string {
  if (live.state === "sending") return `შეკვეთა #${orderNumber} ახლა იგზავნება Westore-ში.`;
  if (live.state === "unknown") return `შეკვეთა #${orderNumber} უკვე გაიგზავნა Westore-ში და მისი შედეგი მოწმდება.`;
  return `შეკვეთა #${orderNumber} უკვე Westore-შია${live.westoreOrderId ? ` (#${live.westoreOrderId})` : ""}.`;
}

/** The order row locked, after the same per-conversation lock recordOrder takes. */
async function lockOrder(tx: Prisma.TransactionClient, orderId: string) {
  const head = await tx.order.findUnique({ where: { id: orderId }, select: { conversationId: true } });
  if (!head) return null;
  if (head.conversationId) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${head.conversationId}))`;
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "customer_order" WHERE "id" = ${orderId} FOR UPDATE`;
  if (locked.length === 0) return null;
  return tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { id: true, orderNumber: true, status: true, updatedAt: true, totalGel: true },
  });
}

async function nextGeneration(tx: Prisma.TransactionClient, orderId: string): Promise<number> {
  const top = await tx.westoreShipment.aggregate({ where: { orderId }, _max: { generation: true } });
  return (top._max.generation ?? 0) + 1;
}

async function claimShipment(input: ClaimInput): Promise<ClaimResult> {
  try {
    return await prisma.$transaction(
      async (tx): Promise<ClaimResult> => {
        const order = await lockOrder(tx, input.orderId);
        if (!order) return { kind: "blocked", message: "შეკვეთა ვერ მოიძებნა." };
        if (order.status !== "pending") {
          return { kind: "blocked", message: `შეკვეთა #${order.orderNumber} „${order.status}“ სტატუსშია; იგზავნება მხოლოდ pending.` };
        }
        // Before the updatedAt check, so a double tap reads "busy", not "changed".
        const live = await tx.westoreShipment.findUnique({ where: { activeOrderId: input.orderId } });
        if (live) return { kind: live.state === "sending" ? "busy" : "blocked", message: liveMessage(live, order.orderNumber) };
        if (order.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
          return { kind: "changed", message: `შეკვეთა #${order.orderNumber} შეიცვალა წინასწარი ნახვის შემდეგ; გადაამოწმეთ და სცადეთ ხელახლა.` };
        }

        // The first sender's record: an order it covered never goes again without a shipment row.
        const legacy = await tx.appSetting.findUnique({ where: { key: WESTORE_SENT_ORDERS_KEY } });
        const legacyValue = legacy?.value;
        if (legacyValue && typeof legacyValue === "object" && !Array.isArray(legacyValue) && Object.hasOwn(legacyValue, input.orderId)) {
          if ((await tx.westoreShipment.count({ where: { orderId: input.orderId } })) === 0) {
            return { kind: "blocked", message: `შეკვეთა #${order.orderNumber} ძველი გზით უკვე გაიგზავნა; ჯერ Westore-ის კაბინეტში შეამოწმეთ.` };
          }
        }

        const latest = await tx.westoreShipment.findFirst({
          where: { orderId: input.orderId },
          orderBy: [{ generation: "desc" }, { createdAt: "desc" }],
        });
        const sending = {
          state: "sending",
          // In the same write as "sending": a crash before the next phase reaps as "failed", which is
          // only true while nothing can have been posted.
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
          payload: json(input.payload),
          outcomeMessage: null,
          failReason: null,
          attention: null,
          sendStartedAt: new Date(),
          actor: input.actor,
        };

        let row: WestoreShipment;
        let reused = false;
        let previousCartAdded: CartRef[] | null = null;
        if (latest?.state === "failed") {
          // A retry keeps the generation, so Westore sees the same idempotency_key again. A row
          // carried over from the first, API-based sender has none: without one submit_order is
          // refused before posting on every retry, so it gets its generation's key here.
          previousCartAdded = readCartRefs(latest.cartAdded);
          const key = latest.idempotencyKey ? {} : { idempotencyKey: idempotencyKeyFor(input.orderId, latest.generation) };
          const updated = await tx.westoreShipment.updateMany({ where: { id: latest.id, state: "failed" }, data: { ...sending, ...key } });
          if (updated.count !== 1) return { kind: "busy", message: liveMessage({ state: "sending", westoreOrderId: null }, order.orderNumber) };
          row = await tx.westoreShipment.findUniqueOrThrow({ where: { id: latest.id } });
          reused = true;
        } else {
          const generation = await nextGeneration(tx, input.orderId);
          row = await tx.westoreShipment.create({
            data: {
              ...sending,
              orderId: input.orderId,
              orderNumber: order.orderNumber,
              generation,
              idempotencyKey: idempotencyKeyFor(input.orderId, generation),
            },
          });
        }
        await tx.westoreShipmentEvent.create({
          data: eventData(row.id, {
            kind: "state",
            fromValue: reused ? "failed" : null,
            toValue: "sending",
            actor: input.actor,
            detail: { generation: row.generation, reused },
          }),
        });

        const total = Number(order.totalGel);
        const newTotal = input.setOrderTotalGel;
        if (newTotal != null && newTotal > 0 && Math.round(newTotal * 100) !== Math.round(total * 100)) {
          await tx.order.update({ where: { id: input.orderId }, data: { totalGel: newTotal } });
          await tx.westoreShipmentEvent.create({
            data: eventData(row.id, {
              kind: "note",
              actor: input.actor,
              detail: { why: "cod_override", orderTotalFromGel: total, orderTotalToGel: newTotal },
            }),
          });
        }
        return { kind: "claimed", shipment: toShipmentRecord(row), reused, previousCartAdded };
      },
      { maxWait: 5_000, timeout: 15_000 },
    );
  } catch (err) {
    if (isUniqueViolation(err) || isTransactionTimeout(err)) {
      // Another claim got there first (activeOrderId) or held the locks too long: say which.
      const live = await prisma.westoreShipment.findUnique({ where: { activeOrderId: input.orderId } });
      if (live) return { kind: live.state === "sending" ? "busy" : "blocked", message: liveMessage(live, live.orderNumber) };
      return { kind: "busy", message: "Westore-ში გაგზავნა ახლა ვერ დაიწყო; სცადეთ ხელახლა." };
    }
    throw err;
  }
}

async function finalizeShipment(id: string, holder: string, input: FinalizeInput): Promise<FinalizeResult> {
  const common = {
    outcomeMessage: input.outcomeMessage,
    attention: input.attention ?? null,
    ...(input.cartAdded !== undefined ? { cartAdded: jsonOrNull(input.cartAdded) } : {}),
  };
  const data: Prisma.WestoreShipmentUpdateManyMutationInput =
    input.state === "sent"
      ? {
          ...common,
          state: "sent",
          phase: null,
          westoreOrderId: input.westoreOrderId,
          failReason: null,
          lastCheckedAt: new Date(),
          ...(input.source ? { source: input.source } : {}),
          ...(input.westoreStatusId !== undefined ? { westoreStatusId: input.westoreStatusId } : {}),
          ...(input.westoreStatus !== undefined ? { westoreStatus: input.westoreStatus } : {}),
          ...(input.westoreStatusAt !== undefined ? { westoreStatusAt: input.westoreStatusAt } : {}),
        }
      : input.state === "failed"
        ? { ...common, state: "failed", phase: null, activeOrderId: null, failReason: input.failReason }
        : // unknown keeps activeOrderId (the order stays locked) and the phase it reached.
          { ...common, state: "unknown", failReason: input.failReason };
  try {
    return await prisma.$transaction(async (tx): Promise<FinalizeResult> => {
      // A customer's request the bot flagged while this send ran stays on the row.
      if ((await updateKeepingCustomerRequest(tx, { id, state: "sending", holder }, data)) !== 1) return { kind: "lost" };
      await tx.westoreShipmentEvent.create({
        data: eventData(id, {
          kind: "state",
          fromValue: "sending",
          toValue: input.state,
          actor: input.actor,
          detail: {
            ...(input.state === "sent" ? { westoreOrderId: input.westoreOrderId } : { reason: input.failReason }),
            ...(input.detail ?? {}),
          },
        }),
      });
      if (input.attention) {
        await tx.westoreShipmentEvent.create({ data: eventData(id, { kind: "attention", toValue: input.attention, actor: input.actor }) });
      }
      return { kind: "applied" };
    });
  } catch (err) {
    // westoreOrderId is UNIQUE: another shipment holds the order we found.
    if (isUniqueViolation(err)) return { kind: "westore_id_taken" };
    throw err;
  }
}

async function reapDeadBoots(filter: { orderId?: string; shipmentIds?: string[] } = {}): Promise<number> {
  const rows = await prisma.westoreShipment.findMany({
    where: {
      state: "sending",
      ...(filter.orderId ? { orderId: filter.orderId } : {}),
      ...(filter.shipmentIds ? { id: { in: filter.shipmentIds } } : {}),
    },
    select: { id: true, holder: true, phase: true },
  });
  let reaped = 0;
  // Judged after the read, so a send that marked itself in flight before claiming is never taken.
  for (const row of rows.filter((r) => isDeadHolder(r.holder))) {
    const to = reapDecision(row.phase);
    const data: Prisma.WestoreShipmentUpdateManyMutationInput =
      to === "failed"
        ? {
            state: "failed",
            activeOrderId: null,
            failReason: "interrupted_before_submit",
            outcomeMessage: NOTHING_SENT,
            // Lines a send was putting in the cart may still be there; the next send removes
            // exactly those, and the owner sees why the cart isn't empty meanwhile.
            attention: row.phase === "cart" ? "cart_leftovers" : null,
          }
        : { state: "unknown", failReason: "interrupted_after_submit", outcomeMessage: MAYBE_SENT };
    const done = await prisma.$transaction(async (tx) => {
      if ((await updateKeepingCustomerRequest(tx, { id: row.id, state: "sending", holder: row.holder }, data)) !== 1) return false;
      await tx.westoreShipmentEvent.create({
        data: eventData(row.id, {
          kind: "state",
          fromValue: "sending",
          toValue: to,
          actor: "westore-reaper",
          detail: { reason: "process_gone", phase: row.phase },
        }),
      });
      return true;
    });
    if (done) reaped += 1;
  }
  return reaped;
}

async function loadOrder(orderId: string): Promise<SendOrderData | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { product: { select: { id: true, sku: true, name: true, kind: true } } } } },
  });
  if (!order) return null;
  const bundleIds = order.items.filter((i) => isBundleKind(i.product.kind)).map((i) => i.productId);
  const bundleContents = await loadBundleContents(prisma, bundleIds);
  const partIds = new Set<string>();
  for (const parts of bundleContents.values()) for (const part of parts) partIds.add(part.productId);
  for (const item of order.items) for (const part of snapshotOf(item.bundleContents) ?? []) partIds.add(part.productId);
  const products: Record<string, { name: string; sku: string }> = {};
  for (const item of order.items) products[item.productId] = { name: item.product.name, sku: item.product.sku };
  const missing = [...partIds].filter((id) => !products[id]);
  if (missing.length > 0) {
    for (const p of await prisma.product.findMany({ where: { id: { in: missing } }, select: { id: true, sku: true, name: true } })) {
      products[p.id] = { name: p.name, sku: p.sku };
    }
  }
  const conversation = order.conversationId
    ? await prisma.conversation.findUnique({ where: { conversationId: order.conversationId }, select: { participantName: true } })
    : null;
  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      deliveryAddress: order.deliveryAddress,
      totalGel: Number(order.totalGel),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      conversationId: order.conversationId,
    },
    lines: order.items.map((i) => ({ productId: i.productId, quantity: i.quantity, kind: i.product.kind, bundleContents: i.bundleContents })),
    bundleContents,
    products,
    participantName: conversation?.participantName ?? null,
  };
}

async function linkNew(input: LinkInput): Promise<LinkResult> {
  try {
    return await prisma.$transaction(async (tx): Promise<LinkResult> => {
      const order = await lockOrder(tx, input.orderId);
      if (!order) return { kind: "blocked", message: "შეკვეთა ვერ მოიძებნა." };
      if (order.status !== "pending") {
        return { kind: "blocked", message: `შეკვეთა #${order.orderNumber} „${order.status}“ სტატუსშია; Westore-ზე მიბმა შეიძლება მხოლოდ pending შეკვეთის.` };
      }
      const live = await tx.westoreShipment.findUnique({ where: { activeOrderId: input.orderId } });
      if (live) return { kind: live.state === "sending" ? "busy" : "blocked", message: liveMessage(live, order.orderNumber) };
      const generation = await nextGeneration(tx, input.orderId);
      const row = await tx.westoreShipment.create({
        data: {
          orderId: input.orderId,
          orderNumber: order.orderNumber,
          activeOrderId: input.orderId,
          state: "sent",
          source: input.source,
          generation,
          westoreOrderId: input.westoreOrderId,
          westoreStatusId: input.westoreStatusId,
          westoreStatus: input.westoreStatus,
          westoreStatusAt: input.westoreStatusAt,
          phone: input.phone,
          codGel: input.codGel,
          cashEnabled: input.codGel > 0,
          cityName: input.cityName,
          lastCheckedAt: new Date(),
          actor: input.actor,
        },
      });
      await tx.westoreShipmentEvent.create({
        data: eventData(row.id, { kind: "link", toValue: input.westoreOrderId, actor: input.actor, detail: { source: input.source, ...(input.detail ?? {}) } }),
      });
      return { kind: "linked", shipment: toShipmentRecord(row) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "taken", message: `Westore-ის შეკვეთა #${input.westoreOrderId} უკვე სხვა შეკვეთაზეა მიბმული.` };
    throw err;
  }
}

async function resolveUnknown(id: string, input: Omit<LinkInput, "orderId" | "phone" | "codGel" | "cityName">): Promise<LinkResult> {
  try {
    return await prisma.$transaction(async (tx): Promise<LinkResult> => {
      // Found: "needs_owner"/"orphan_outcome" are answered; a customer's request is not.
      const res = await updateKeepingCustomerRequest(tx, { id, state: "unknown" }, {
        state: "sent",
        westoreOrderId: input.westoreOrderId,
        westoreStatusId: input.westoreStatusId,
        westoreStatus: input.westoreStatus,
        westoreStatusAt: input.westoreStatusAt,
        failReason: null,
        attention: null,
        outcomeMessage: `Westore-ში ნაპოვნია შეკვეთა #${input.westoreOrderId}.`,
        lastCheckedAt: new Date(),
      });
      if (res !== 1) return { kind: "lost", message: "ჩანაწერი უკვე შეიცვალა; განაახლეთ გვერდი." };
      await tx.westoreShipmentEvent.create({
        data: eventData(id, { kind: "link", fromValue: "unknown", toValue: input.westoreOrderId, actor: input.actor, detail: { source: input.source, ...(input.detail ?? {}) } }),
      });
      return { kind: "linked", shipment: toShipmentRecord(await tx.westoreShipment.findUniqueOrThrow({ where: { id } })) };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "taken", message: `Westore-ის შეკვეთა #${input.westoreOrderId} უკვე სხვა შეკვეთაზეა მიბმული.` };
    throw err;
  }
}

export const shipmentStore: ShipmentStore = {
  loadOrder,

  async orderExists(orderId) {
    return (await prisma.order.count({ where: { id: orderId } })) > 0;
  },

  async liveShipment(orderId) {
    const row = await prisma.westoreShipment.findUnique({ where: { activeOrderId: orderId } });
    return row ? toShipmentRecord(row) : null;
  },

  async latestShipment(orderId) {
    const row = await prisma.westoreShipment.findFirst({
      where: { orderId },
      orderBy: [{ generation: "desc" }, { createdAt: "desc" }],
    });
    return row ? toShipmentRecord(row) : null;
  },

  async events(orderId, limit = 50) {
    const rows = await prisma.westoreShipmentEvent.findMany({
      where: { shipment: { orderId } },
      orderBy: { at: "desc" },
      take: limit,
    });
    return rows.map(toEventRecord);
  },

  async claimedWestoreIds(orderId, exceptShipmentId = null) {
    const [held, unlinked] = await Promise.all([
      prisma.westoreShipment.findMany({
        where: { westoreOrderId: { not: null }, ...(exceptShipmentId ? { id: { not: exceptShipmentId } } : {}) },
        select: { westoreOrderId: true },
      }),
      prisma.westoreShipmentEvent.findMany({
        where: { kind: "unlink", fromValue: { not: null }, shipment: { orderId } },
        select: { fromValue: true },
      }),
    ]);
    return new Set([...held.map((r) => r.westoreOrderId!), ...unlinked.map((e) => e.fromValue!)]);
  },

  claim: claimShipment,

  async setPhase(id, holder, phase, patch = {}) {
    const res = await prisma.westoreShipment.updateMany({
      where: { id, state: "sending", holder },
      data: { phase, ...(patch.cartAdded !== undefined ? { cartAdded: jsonOrNull(patch.cartAdded) } : {}) },
    });
    return res.count === 1;
  },

  finalize: finalizeShipment,

  async addEvent(shipmentId, event) {
    await prisma.westoreShipmentEvent.create({ data: eventData(shipmentId, event) });
  },

  async flagAttention(shipmentId, code, event) {
    // The event always lands; the code goes on the row unless a customer's request is there.
    await prisma.$transaction(async (tx) => {
      await updateKeepingCustomerRequest(tx, { id: shipmentId }, { attention: code });
      await tx.westoreShipmentEvent.create({ data: eventData(shipmentId, event) });
    });
  },

  reapDeadBoots,
  linkNew,
  resolveUnknown,

  async allowResend(id, actor, detail = {}) {
    return prisma.$transaction(async (tx) => {
      // The send's own codes are answered by the owner's word; a customer's request is not.
      const res = await updateKeepingCustomerRequest(tx, { id, state: "unknown" }, {
        state: "failed",
        activeOrderId: null,
        failReason: "owner_attested_not_in_westore",
        attention: null,
        outcomeMessage: "მფლობელმა დაადასტურა, რომ Westore-ში ეს შეკვეთა არ არის; შეიძლება ხელახლა გაგზავნა.",
      });
      if (res !== 1) return false;
      await tx.westoreShipmentEvent.create({
        data: eventData(id, { kind: "state", fromValue: "unknown", toValue: "failed", actor, detail: { reason: "owner_attested_not_in_westore", ...detail } }),
      });
      return true;
    });
  },

  async unlink(id, westoreOrderId, reason, actor) {
    return prisma.$transaction(async (tx) => {
      const row = await tx.westoreShipment.findUnique({ where: { id }, select: { state: true } });
      const res = await tx.westoreShipment.updateMany({
        where: { id, westoreOrderId, state: { in: ["sent", "delivered", "closed"] } },
        data: { state: "unlinked", activeOrderId: null, westoreOrderId: null, phase: null },
      });
      if (res.count !== 1) return false;
      await tx.westoreShipmentEvent.create({
        data: eventData(id, { kind: "unlink", fromValue: westoreOrderId, toValue: null, actor, detail: { reason, previousState: row?.state ?? null } }),
      });
      return true;
    });
  },

  async clearAttention(orderId, code, actor, note = null) {
    return prisma.$transaction(async (tx): Promise<ClearAttentionResult> => {
      const flagged = await tx.westoreShipment.findFirst({
        where: { orderId, attention: { not: null } },
        orderBy: [{ generation: "desc" }, { createdAt: "desc" }],
        select: { id: true, attention: true },
      });
      if (!flagged) return { kind: "none" };
      if (flagged.attention !== code) return { kind: "changed" };
      // A plain compare-and-set, not updateKeepingCustomerRequest: that one would keep a customer's
      // request and still report the row as taken. Postgres re-checks `attention` once it holds the
      // row lock, so a code written since the read above is left alone.
      const res = await tx.westoreShipment.updateMany({ where: { id: flagged.id, attention: code }, data: { attention: null } });
      if (res.count !== 1) return { kind: "changed" };
      await tx.westoreShipmentEvent.create({
        data: eventData(flagged.id, { kind: "attention", fromValue: code, toValue: null, actor, detail: { note } }),
      });
      return { kind: "cleared", shipment: toShipmentRecord(await tx.westoreShipment.findUniqueOrThrow({ where: { id: flagged.id } })) };
    });
  },
};
