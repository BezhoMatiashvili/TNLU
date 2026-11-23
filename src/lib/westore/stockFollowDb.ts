import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isBundleKind, loadBundleContents } from "@/lib/sales/bundles";
import { applyStockDelta } from "@/lib/sales/stock";
import { FOLLOW_ACTOR, type FollowLink, type FollowProduct } from "@/lib/westore/core/stockFollow";
import { readProductLink } from "@/lib/westore/core/payload";
import {
  WESTORE_STOCK_FOLLOW_KEY,
  WESTORE_STOCK_FOLLOW_STATE_KEY,
  readFollowState,
  type FollowDeps,
  type FollowState,
  type FollowStore,
} from "@/lib/westore/stockFollow";

/**
 * The Prisma side of "stock follows Westore" (stockFollow.ts): the owner's switch, the state the
 * Settings card shows, and the store the pass reads and writes through. Kept apart so the rule and the
 * pass are tested without a database; scripts/verify-stock-follow.ts exercises this file against a
 * local one.
 */

const PRODUCT_LINKS_KEY = "westore_product_links";
const LIVE_SHIPMENT_STATES = ["sending", "unknown", "sent"];

// ── the owner's switch: same rules as lib/westore/toggles.ts (no row, or anything unreadable, is OFF) ──

export type FollowSwitch = { enabled: boolean; changedAt: string | null; changedBy: string | null };

function readSwitch(value: unknown): FollowSwitch {
  if (value === true) return { enabled: true, changedAt: null, changedBy: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { enabled: false, changedAt: null, changedBy: null };
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    changedAt: typeof v.changedAt === "string" ? v.changedAt : null,
    changedBy: typeof v.changedBy === "string" ? v.changedBy : null,
  };
}

export async function readStockFollowSwitch(): Promise<FollowSwitch> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_STOCK_FOLLOW_KEY } });
  return readSwitch(row?.value);
}

export async function isStockFollowEnabled(): Promise<boolean> {
  return (await readStockFollowSwitch()).enabled;
}

export async function saveStockFollowSwitch(enabled: boolean, actor: string): Promise<FollowSwitch> {
  const value = { enabled, changedAt: new Date().toISOString(), changedBy: actor };
  await prisma.appSetting.upsert({ where: { key: WESTORE_STOCK_FOLLOW_KEY }, create: { key: WESTORE_STOCK_FOLLOW_KEY, value }, update: { value } });
  return readSwitch(value);
}

/** The switch and the last round, for Settings. Database only: never asks Westore. */
export async function readStockFollowView(): Promise<{ switch: FollowSwitch; state: FollowState | null }> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: [WESTORE_STOCK_FOLLOW_KEY, WESTORE_STOCK_FOLLOW_STATE_KEY] } } });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return { switch: readSwitch(byKey.get(WESTORE_STOCK_FOLLOW_KEY)), state: readFollowState(byKey.get(WESTORE_STOCK_FOLLOW_STATE_KEY)) };
}

// ── the store ───────────────────────────────────────────────────────────────────────────────────

function parseLinks(value: unknown): Record<string, FollowLink> {
  const links: Record<string, FollowLink> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return links;
  for (const [productId, raw] of Object.entries(value as Record<string, unknown>)) {
    const link = readProductLink(raw);
    if (link) links[productId] = link.mode === "inside" ? { mode: "inside", hostProductId: link.hostProductId } : { mode: "product", number: link.number };
  }
  return links;
}

export const prismaFollowStore: FollowStore = {
  async liveShipments() {
    const rows = await prisma.westoreShipment.findMany({
      where: { state: { in: LIVE_SHIPMENT_STATES } },
      select: { orderId: true, state: true, westoreStatusId: true },
    });
    return rows;
  },

  async snapshot() {
    return prisma.$transaction(
      async (tx) => {
        const linkRow = await tx.appSetting.findUnique({ where: { key: PRODUCT_LINKS_KEY } });
        const links = parseLinks(linkRow?.value);
        const orders = await tx.order.findMany({
          where: { status: "pending" },
          select: {
            id: true,
            orderNumber: true,
            createdAt: true,
            customerPhone: true,
            notes: true,
            items: { select: { productId: true, quantity: true, bundleContents: true } },
          },
        });
        const productIds = new Set<string>(Object.keys(links));
        for (const link of Object.values(links)) if (link.mode === "inside") productIds.add(link.hostProductId);
        for (const order of orders) for (const item of order.items) productIds.add(item.productId);
        const rows = await tx.product.findMany({
          where: { id: { in: [...productIds] } },
          select: { id: true, sku: true, kind: true, archivedAt: true, stockQty: true },
        });
        const products = new Map<string, FollowProduct>(
          rows.map((p) => [p.id, { id: p.id, sku: p.sku, kind: p.kind, archived: p.archivedAt !== null, stockQty: p.stockQty }]),
        );
        const bundleContents = await loadBundleContents(tx, rows.filter((p) => isBundleKind(p.kind)).map((p) => p.id));
        const liveShipments = await tx.westoreShipment.findMany({
          where: { state: { in: LIVE_SHIPMENT_STATES } },
          select: { orderId: true, state: true, westoreStatusId: true },
        });
        return {
          links,
          products,
          bundleContents,
          pending: orders.map((o) => ({
            id: o.id,
            orderNumber: o.orderNumber,
            createdAt: o.createdAt,
            phone: o.customerPhone,
            notes: o.notes,
            lines: o.items.map((i) => ({ productId: i.productId, quantity: i.quantity, bundleContents: i.bundleContents })),
          })),
          liveShipments,
        };
      },
      // One moment for every read in it: a booking commits its order, its items and its stock decrement
      // together, so under this level the stock and the orders in the result always agree with each other.
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5_000, timeout: 20_000 },
    );
  },

  async applyDelta(productId, delta, note) {
    const after = await prisma.$transaction((tx) => applyStockDelta(tx, { productId, delta, reason: "adjustment", actor: FOLLOW_ACTOR, note }));
    return after.stockQty;
  },

  async readState() {
    const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_STOCK_FOLLOW_STATE_KEY } });
    return readFollowState(row?.value);
  },

  async writeState(state) {
    const value = state as unknown as Prisma.InputJsonValue;
    await prisma.appSetting.upsert({
      where: { key: WESTORE_STOCK_FOLLOW_STATE_KEY },
      create: { key: WESTORE_STOCK_FOLLOW_STATE_KEY, value },
      update: { value },
    });
  },
};

/** The real dependencies: the shelf comes from the sync's own cabinet session. */
export function productionFollowDeps(readShelf: FollowDeps["readShelf"], over: Partial<FollowDeps> = {}): FollowDeps {
  return {
    now: () => new Date(),
    enabled: isStockFollowEnabled,
    readShelf,
    store: prismaFollowStore,
    log: (message) => console.error(message),
    ...over,
  };
}
