/**
 * "Stock follows Westore": the rule that keeps TNLU's FREE stock equal to what Westore's shelf can
 * still ship. Pure (no database, no network); lib/westore/stockFollow.ts reads the facts and applies
 * the result.
 *
 * What the numbers mean:
 *  - TNLU's stockQty is FREE units: an order takes its units when it is booked (pending), delivered
 *    changes nothing, cancelled gives them back.
 *  - Westore's shelf drops when an order is CREATED at Westore (our send, or one typed by hand in the
 *    cabinet), and rises when a returned parcel is put back or goods are delivered to the warehouse.
 *
 * So, per product at Westore:   free = shelf − units of pending orders that Westore does not have yet.
 *
 * "Westore has it" = the order has a live shipment (sent, and not cancelled or returned there). A
 * pending order nobody linked but whose phone matches one unclaimed Westore order is counted as
 * Westore's too (a hand-typed order the owner didn't link yet): without that, the same unit would be
 * subtracted twice, once by Westore's shelf and once here, and the bot would sell "out of stock"
 * while cameras are on the shelf.
 *
 * The card rides inside the camera's box (Settings → Westore → "inside another item's box"): every
 * camera that leaves takes its card, and a card ordered without a camera takes one more from another
 * box, so per order max(cameras, cards) cards leave.
 *
 * Which way an error may go: too LOW stock loses a sale for a few minutes; too HIGH stock sells a
 * camera that isn't there. So a decrease is applied at once, and an increase only when the previous
 * run (not older than CONFIRM_WITHIN_MS) computed the same target.
 */

import { contentsForLines, expandToItems, type BundleContents } from "@/lib/sales/bundles";
import { normalizeGeorgianMobile } from "@/lib/westore/core/phone";

/** The ledger actor of every stock change made by the follower. */
export const FOLLOW_ACTOR = "westore-follow";
/**
 * An increase needs an earlier run, no older than this, that computed the same target. Generous on
 * purpose: it is there to catch a single bad reading, not to expire. It must stay well above the
 * sync's cadence (10 minutes today; the undeployed hourly setting would make every earlier run
 * about an hour old, and a window shorter than that would hold every increase back for good).
 */
export const CONFIRM_WITHIN_MS = 3 * 3_600_000;

const DAY_MS = 86_400_000;

export type FollowLink = { mode: "product"; number: string } | { mode: "inside"; hostProductId: string };

export type FollowProduct = { id: string; sku: string; kind: string; archived: boolean; stockQty: number };

export type PendingOrderInput = {
  id: string;
  orderNumber: number;
  createdAt: Date;
  phone: string | null;
  notes: string | null;
  lines: { productId: string; quantity: number; bundleContents: unknown }[];
};

/** A live shipment: sending, unknown or sent. */
export type LiveShipmentInput = { orderId: string; state: string; westoreStatusId: number | null };

/** An unclaimed cabinet order from the sync's window (not cancelled or returned). */
export type CabinetOrderInput = { westoreOrderId: string; createdAt: Date; statusId: number | null; phoneDigits: string };

export type FollowInput = {
  /** westore_product_links, by TNLU product id. */
  links: Record<string, FollowLink>;
  /** The linked products, their hosts and every product on a pending order. */
  products: Map<string, FollowProduct>;
  /** Today's contents of each offer (a line's own snapshot wins). */
  bundleContents: BundleContents;
  /** Pending orders, with their lines. */
  pending: PendingOrderInput[];
  liveShipments: LiveShipmentInput[];
  cabinetRows: CabinetOrderInput[];
  /** This reading of the shelf: Westore product number → quantity. */
  shelf: Map<string, number>;
  /** The last run that computed a plan: when, and each product's raw target. */
  previous: { at: Date; targets: Record<string, number> } | null;
  now: Date;
};

export type FollowItemStatus = "unchanged" | "ok" | "await_confirmation" | "skipped";

export type FollowItemPlan = {
  productId: string;
  sku: string;
  mode: "product" | "inside";
  /** Westore's shelf for the product's own number, or its host's. */
  shelf: number | null;
  /** Units pending orders hold that Westore doesn't have yet (for a card: cards those orders take). */
  reserved: number;
  current: number;
  /** What free stock should be by this reading; null when unknown. */
  target: number | null;
  /** What stock should become now: the target, or the part of an increase two runs agree on. */
  applyTo: number | null;
  /** applyTo − current, 0 when nothing changes. */
  delta: number;
  status: FollowItemStatus;
  /** Why it was left alone: not_followable | no_shelf_row | host_unavailable. */
  reason: string | null;
};

export type FollowPlan = {
  outcome: "plan" | "skipped";
  /** Why the whole pass was skipped: send_in_flight | offer_contents_missing. */
  reason: string | null;
  items: FollowItemPlan[];
  /** Pending orders counted as Westore's because a live shipment says so. */
  atWestore: number[];
  /** Pending orders counted as Westore's because their phone matches one unlinked Westore order. */
  probable: { orderNumber: number; westoreOrderId: string }[];
  /** Pending orders counted as not at Westore yet. */
  reservedOrders: number[];
};

const skippedPlan = (reason: string): FollowPlan => ({ outcome: "skipped", reason, items: [], atWestore: [], probable: [], reservedOrders: [] });

/** Every Georgian mobile an order carries: the saved phone and any other number in its notes. */
export function phonesOf(order: { phone: string | null; notes: string | null }): Set<string> {
  const found = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const digits = normalizeGeorgianMobile(raw);
    if (digits) found.add(digits);
  };
  add(order.phone);
  for (const match of (order.notes ?? "").matchAll(/\+?\d[\d\s-]{7,}\d/g)) add(match[0]);
  return found;
}

/**
 * Pending orders no one linked that are, almost surely, an unclaimed Westore order typed by hand: the
 * phone is one of the order's, the order was booked at most a week before the Westore order (or a day
 * after it), and the match is unique in both directions. Returns order id → Westore order id.
 */
export function probableMatches(
  orders: readonly { id: string; createdAt: Date; phone: string | null; notes: string | null }[],
  rows: readonly CabinetOrderInput[],
): Map<string, string> {
  const phones = new Map(orders.map((order) => [order.id, phonesOf(order)] as const));
  const matches = (row: CabinetOrderInput, order: (typeof orders)[number]) => {
    const digits = normalizeGeorgianMobile(row.phoneDigits);
    if (!digits || !phones.get(order.id)?.has(digits)) return false;
    const at = row.createdAt.getTime();
    const orderAt = order.createdAt.getTime();
    return orderAt >= at - 7 * DAY_MS && orderAt <= at + DAY_MS;
  };
  const found = new Map<string, string>();
  for (const row of rows) {
    const mine = orders.filter((order) => matches(row, order));
    if (mine.length !== 1) continue;
    if (rows.filter((other) => matches(other, mine[0])).length !== 1) continue;
    found.set(mine[0].id, row.westoreOrderId);
  }
  return found;
}

/** What changed between two reads of the live shipments: any difference means a send or link happened. */
export function signatureOf(live: readonly LiveShipmentInput[]): string {
  return live.map((s) => `${s.orderId}:${s.state}:${s.westoreStatusId ?? "-"}`).sort().join("|");
}

/** The ledger note of one change. Georgian, like the rest of the owner's screens. */
export function ledgerNote(item: { shelf: number | null; reserved: number; current: number; applyTo: number | null }): string {
  return `Westore-თან დასინქრონება: თაროზე ${item.shelf}, გაუგზავნელ შეკვეთებში ${item.reserved} → თავისუფალი ${item.applyTo} (იყო ${item.current})`;
}

export function planFollow(input: FollowInput): FollowPlan {
  if (input.liveShipments.some((s) => s.state === "sending" || s.state === "unknown")) return skippedPlan("send_in_flight");

  const isBundle = (productId: string) => input.products.get(productId)?.kind === "bundle";

  // Which pending orders Westore already has.
  const atWestoreIds = new Set(
    input.liveShipments.filter((s) => s.state === "sent" && s.westoreStatusId !== 3 && s.westoreStatusId !== 5).map((s) => s.orderId),
  );
  const unclaimed = input.pending.filter((order) => !atWestoreIds.has(order.id));
  const probable = probableMatches(unclaimed, input.cabinetRows);
  const reservedOrders = unclaimed.filter((order) => !probable.has(order.id));

  // The units each of those orders will take from the shelf.
  const perOrder: Map<string, number>[] = [];
  for (const order of reservedOrders) {
    const lines = new Map<string, number>();
    for (const line of order.lines) lines.set(line.productId, (lines.get(line.productId) ?? 0) + line.quantity);
    const contents = contentsForLines(input.bundleContents, order.lines);
    for (const productId of lines.keys()) {
      // An offer with no contents would count as nothing: the shelf would look freer than it is.
      if (isBundle(productId) && !(contents.get(productId)?.length ?? 0)) return skippedPlan("offer_contents_missing");
    }
    perOrder.push(expandToItems(lines, contents, isBundle));
  }
  const unitsOf = (units: Map<string, number>, productId: string) => units.get(productId) ?? 0;

  const previous = input.previous && input.now.getTime() - input.previous.at.getTime() <= CONFIRM_WITHIN_MS ? input.previous.targets : null;

  const followable = (productId: string): FollowProduct | null => {
    const product = input.products.get(productId);
    return product && !product.archived && product.kind !== "bundle" ? product : null;
  };

  const items: FollowItemPlan[] = [];
  const entries = Object.entries(input.links).sort(([a], [b]) => (input.products.get(a)?.sku ?? a).localeCompare(input.products.get(b)?.sku ?? b));
  for (const [productId, link] of entries) {
    const product = followable(productId);
    const base = { productId, sku: input.products.get(productId)?.sku ?? productId, mode: link.mode } as const;
    const skip = (reason: string): FollowItemPlan => ({
      ...base,
      shelf: null,
      reserved: 0,
      current: input.products.get(productId)?.stockQty ?? 0,
      target: null,
      applyTo: null,
      delta: 0,
      status: "skipped",
      reason,
    });
    if (!product) {
      items.push(skip("not_followable"));
      continue;
    }

    let shelf: number | undefined;
    let reserved = 0;
    if (link.mode === "product") {
      shelf = input.shelf.get(link.number);
      if (shelf === undefined) {
        items.push(skip("no_shelf_row"));
        continue;
      }
      reserved = perOrder.reduce((sum, units) => sum + unitsOf(units, productId), 0);
    } else {
      const hostLink = input.links[link.hostProductId];
      if (!followable(link.hostProductId) || hostLink?.mode !== "product" || input.shelf.get(hostLink.number) === undefined) {
        items.push(skip("host_unavailable"));
        continue;
      }
      shelf = input.shelf.get(hostLink.number)!;
      // Per order the larger of cameras and cards leaves: each camera takes its card, a card ordered alone takes another.
      reserved = perOrder.reduce((sum, units) => sum + Math.max(unitsOf(units, link.hostProductId), unitsOf(units, productId)), 0);
    }

    const current = product.stockQty;
    const target = shelf - reserved;
    let applyTo: number | null = null;
    let status: FollowItemStatus = "unchanged";
    if (target < current) {
      applyTo = target;
      status = "ok";
    } else if (target > current) {
      const before = previous?.[productId];
      if (before !== undefined && before > current) {
        applyTo = Math.min(target, before);
        status = "ok";
      } else {
        status = "await_confirmation";
      }
    }
    items.push({ ...base, shelf, reserved, current, target, applyTo, delta: applyTo === null ? 0 : applyTo - current, status, reason: null });
  }

  return {
    outcome: "plan",
    reason: null,
    items,
    atWestore: input.pending.filter((order) => atWestoreIds.has(order.id)).map((order) => order.orderNumber),
    probable: [...probable].map(([orderId, westoreOrderId]) => ({
      orderNumber: input.pending.find((order) => order.id === orderId)!.orderNumber,
      westoreOrderId,
    })),
    reservedOrders: reservedOrders.map((order) => order.orderNumber),
  };
}
