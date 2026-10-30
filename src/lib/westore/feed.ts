import { prisma } from "@/lib/db";
import { stageOf, type FulfilmentStage } from "@/lib/westore/core/statusMap";

/**
 * What the Home dashboard may know about Westore — read from the database only, never live
 * HTTP, so the page never waits on (or breaks with) Westore's site. The sync job writes these
 * rows and snapshots; this is the one contract the dashboard depends on.
 */

/** A shipment as the dashboard sees it. Dates are ISO strings so the shape crosses into client props. */
export type DashShipment = {
  orderId: string;
  orderNumber: number;
  westoreOrderId: string | null;
  /** sending | unknown | sent | delivered | closed | failed | unlinked */
  state: string;
  /** Where the parcel is, from Westore's status (null until Westore has it). */
  stage: FulfilmentStage | null;
  westoreStatusId: number | null;
  westoreStatus: string | null;
  codGel: number;
  tariffGel: number | null;
  cityId: string | null;
  sentAt: string | null;
  lastStatusAt: string | null;
  returning: boolean;
  attention: string | null;
};

/** Numbers parsed from the cabinet by the sync (WestoreSnapshot kind "finance"). */
export type WestoreFinanceSnapshotData = {
  header: {
    warehouseDebtGel: number | null;
    transportDebtGel: number | null;
    monthCodGel: number | null;
    monthNetGel: number | null;
  } | null;
  /** Keyed "YYYY-MM" (Tbilisi month), from stats.php. */
  months: Record<
    string,
    {
      codGel: number | null;
      commissionPct: number | null;
      commissionGel: number | null;
      payoutGel: number | null;
      deliveryCostGel: number | null;
      completedOrders: number | null;
      totalOrders: number | null;
    }
  >;
  /** Westore's own shelf count per product number. */
  stock: { number: string; name: string; qty: number }[];
};

export type WestoreFinanceView = WestoreFinanceSnapshotData & { capturedAt: string };

/**
 * Every live shipment, plus finished ones whose last status (or send) falls on or after `since` —
 * enough for the pipeline (now) and the period figures (delivery days, returns, tariffs).
 */
export async function listShipmentsForDashboard(since: Date): Promise<DashShipment[]> {
  const rows = await prisma.westoreShipment.findMany({
    where: {
      OR: [
        { activeOrderId: { not: null } },
        { westoreStatusAt: { gte: since } },
        { sendStartedAt: { gte: since } },
        { attention: { not: null } },
      ],
      state: { not: "unlinked" },
    },
    orderBy: { createdAt: "desc" },
  });
  return rows.map((r) => ({
    orderId: r.orderId,
    orderNumber: r.orderNumber,
    westoreOrderId: r.westoreOrderId,
    state: r.state,
    stage: r.westoreStatusId == null ? null : stageOf(r.westoreStatusId),
    westoreStatusId: r.westoreStatusId,
    westoreStatus: r.westoreStatus,
    codGel: Number(r.codGel),
    tariffGel: r.deliveryTariffGel == null ? null : Number(r.deliveryTariffGel),
    cityId: r.cityId,
    sentAt: r.sendStartedAt?.toISOString() ?? null,
    lastStatusAt: r.westoreStatusAt?.toISOString() ?? null,
    returning: r.returning,
    attention: r.attention,
  }));
}

/** The latest finance snapshot, or null before the first sync. */
export async function readWestoreFinanceSnapshot(): Promise<WestoreFinanceView | null> {
  const row = await prisma.westoreSnapshot.findFirst({
    where: { kind: "finance" },
    orderBy: { capturedAt: "desc" },
  });
  if (!row) return null;
  return { ...(row.data as WestoreFinanceSnapshotData), capturedAt: row.capturedAt.toISOString() };
}
