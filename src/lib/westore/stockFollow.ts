import type { BundleContents } from "@/lib/sales/bundles";
import {
  ledgerNote,
  planFollow,
  signatureOf,
  type CabinetOrderInput,
  type FollowItemStatus,
  type FollowLink,
  type FollowProduct,
  type LiveShipmentInput,
  type PendingOrderInput,
} from "@/lib/westore/core/stockFollow";

/**
 * Stock follows Westore (rule: core/stockFollow.ts): after every full sync, read Westore's shelf and
 * bring TNLU's free stock for the products it holds into line with it.
 *
 * Order of work, chosen so that nothing here can make the bot sell what isn't there:
 *  1. note the live shipments, then read the shelf from the cabinet (no database lock is held across
 *     a cabinet request);
 *  2. read the shipments, orders, stock and product links in ONE consistent snapshot (REPEATABLE READ),
 *     and give up for this round if the shipments are not what they were before the shelf was read (a
 *     send or a link happened in between: the shelf and the orders would describe two different
 *     moments);
 *  3. plan, then apply each change as a stock DELTA in its own short transaction (applyStockDelta, the
 *     one sanctioned writer, with a ledger row). A delta keeps whatever the bot booked or the owner
 *     typed after the snapshot, and no lock is held across products, so it cannot deadlock a booking.
 *
 * The switch westore_stock_follow is OFF until the owner turns it on in Settings. While off the pass
 * still reads and plans, and records what it WOULD change, so the owner (and we) can see the first
 * change before it happens. Nothing here throws into the sync: the caller wraps it, and a failed read
 * or write only leaves the numbers as they were.
 */

export const WESTORE_STOCK_FOLLOW_KEY = "westore_stock_follow";
export const WESTORE_STOCK_FOLLOW_STATE_KEY = "westore_stock_follow_state";

export type FollowStateItem = {
  sku: string;
  mode: "product" | "inside";
  shelf: number | null;
  reserved: number;
  current: number;
  target: number | null;
  status: FollowItemStatus;
  /** True when this round changed the stock. */
  applied: boolean;
  reason: string | null;
};

/** What the owner sees in Settings, and what the next round reads to confirm an increase. */
export type FollowState = {
  v: 1;
  /** The last round, whatever came of it. */
  at: string;
  mode: "apply" | "dry_run";
  /** applied: stock changed | nothing: already right | dry_run: switch off | skipped: see reason. */
  outcome: "applied" | "nothing" | "dry_run" | "skipped";
  reason: string | null;
  /** The last round that computed a plan, and each product's raw target then. */
  computedAt: string | null;
  targets: Record<string, number>;
  items: FollowStateItem[];
  probable: { orderNumber: number; westoreOrderId: string }[];
  atWestore: number[];
  reservedOrders: number[];
  /** Live Westore orders no TNLU order is linked to (the owner's "link them" list). */
  unlinkedLive: number;
  errors: string[];
};

/** A stored state, read leniently: anything unreadable is "no state", never a crash. */
export function readFollowState(value: unknown): FollowState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || typeof v.at !== "string" || !Array.isArray(v.items)) return null;
  const targets: Record<string, number> = {};
  if (v.targets && typeof v.targets === "object" && !Array.isArray(v.targets)) {
    for (const [id, n] of Object.entries(v.targets as Record<string, unknown>)) if (typeof n === "number" && Number.isFinite(n)) targets[id] = n;
  }
  return {
    ...(v as unknown as FollowState),
    computedAt: typeof v.computedAt === "string" ? v.computedAt : null,
    targets,
    probable: Array.isArray(v.probable) ? (v.probable as FollowState["probable"]) : [],
    atWestore: Array.isArray(v.atWestore) ? (v.atWestore as number[]) : [],
    reservedOrders: Array.isArray(v.reservedOrders) ? (v.reservedOrders as number[]) : [],
    unlinkedLive: typeof v.unlinkedLive === "number" ? v.unlinkedLive : 0,
    errors: Array.isArray(v.errors) ? (v.errors as string[]) : [],
  };
}

export type FollowSnapshot = {
  links: Record<string, FollowLink>;
  products: Map<string, FollowProduct>;
  bundleContents: BundleContents;
  pending: PendingOrderInput[];
  liveShipments: LiveShipmentInput[];
};

export type FollowStore = {
  /** The live shipments, cheaply: read before the cabinet is asked, to notice a send or link in between. */
  liveShipments(): Promise<LiveShipmentInput[]>;
  /** Everything the rule needs, as of one moment. */
  snapshot(): Promise<FollowSnapshot>;
  /** One whole-number change to a product's stock, with its ledger row. Returns the new stock. */
  applyDelta(productId: string, delta: number, note: string): Promise<number>;
  readState(): Promise<FollowState | null>;
  writeState(state: FollowState): Promise<void>;
};

export type FollowDeps = {
  now(): Date;
  /** The owner's switch. Off: plan and record only. */
  enabled(): Promise<boolean>;
  /** One read of Westore's shelf (product number → quantity). Throws when the cabinet can't be read. */
  readShelf(): Promise<Map<string, number>>;
  store: FollowStore;
  log(message: string): void;
};

/** What the sync hands over: facts it already has this round. */
export type FollowContext = {
  /** Unclaimed cabinet orders of its window that are not cancelled or returned and name no TNLU order. */
  cabinetRows: CabinetOrderInput[];
  /** Live cabinet orders nobody has linked (for the owner's hint). */
  unlinkedLive: number;
};

export type FollowResult = {
  outcome: FollowState["outcome"];
  reason: string | null;
  /** Products whose stock this round changed. */
  changed: number;
  /** Short codes for the sync run's log. */
  warnings: string[];
};

export async function runStockFollow(deps: FollowDeps, ctx: FollowContext): Promise<FollowResult> {
  const now = deps.now();
  const [enabled, saved] = await Promise.all([deps.enabled(), deps.store.readState()]);
  const base = { v: 1 as const, at: now.toISOString(), mode: enabled ? ("apply" as const) : ("dry_run" as const), unlinkedLive: ctx.unlinkedLive };
  const carried = { computedAt: saved?.computedAt ?? null, targets: saved?.targets ?? {} };

  // A round that couldn't compute anything keeps the last plan's items and targets: the card still says
  // what it last knew, and the next round can still confirm an increase against it.
  const skipped = async (reason: string, warnings: string[] = []): Promise<FollowResult> => {
    await deps.store.writeState({
      ...base,
      outcome: "skipped",
      reason,
      ...carried,
      items: saved?.items ?? [],
      probable: saved?.probable ?? [],
      atWestore: saved?.atWestore ?? [],
      reservedOrders: saved?.reservedOrders ?? [],
      errors: [],
    });
    return { outcome: "skipped", reason, changed: 0, warnings };
  };

  const before = signatureOf(await deps.store.liveShipments());
  let shelf: Map<string, number>;
  try {
    shelf = await deps.readShelf();
  } catch (err) {
    deps.log(`stock follow: the shelf couldn't be read: ${err instanceof Error ? err.message : String(err)}`);
    return skipped("shelf_unreadable", ["stock_follow_shelf_unreadable"]);
  }

  const snap = await deps.store.snapshot();
  if (signatureOf(snap.liveShipments) !== before) return skipped("changed_during_read");

  const plan = planFollow({
    links: snap.links,
    products: snap.products,
    bundleContents: snap.bundleContents,
    pending: snap.pending,
    liveShipments: snap.liveShipments,
    cabinetRows: ctx.cabinetRows,
    shelf,
    previous: saved?.computedAt ? { at: new Date(saved.computedAt), targets: saved.targets } : null,
    now,
  });
  if (plan.outcome === "skipped") return skipped(plan.reason ?? "skipped");

  const applied = new Set<string>();
  const errors: string[] = [];
  const warnings: string[] = [];
  if (enabled) {
    for (const item of plan.items) {
      if (item.delta === 0) continue;
      try {
        await deps.store.applyDelta(item.productId, item.delta, ledgerNote(item));
        applied.add(item.productId);
      } catch (err) {
        errors.push(`apply:${item.sku}`);
        warnings.push(`stock_follow_apply_failed:${item.sku}`);
        deps.log(`stock follow: couldn't change ${item.sku}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const targets: Record<string, number> = {};
  for (const item of plan.items) if (item.target !== null) targets[item.productId] = item.target;
  const outcome: FollowState["outcome"] = !enabled ? "dry_run" : applied.size > 0 ? "applied" : "nothing";
  await deps.store.writeState({
    ...base,
    outcome,
    reason: null,
    computedAt: now.toISOString(),
    targets,
    items: plan.items.map((item) => ({
      sku: item.sku,
      mode: item.mode,
      shelf: item.shelf,
      reserved: item.reserved,
      current: item.current,
      target: item.target,
      status: item.status,
      applied: applied.has(item.productId),
      reason: item.reason,
    })),
    probable: plan.probable,
    atWestore: plan.atWestore,
    reservedOrders: plan.reservedOrders,
    errors,
  });
  return { outcome, reason: null, changed: applied.size, warnings };
}
