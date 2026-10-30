import { prisma } from "@/lib/db";
import type { WestoreOrderInput } from "@/lib/westore/client";

/**
 * The first sender's record, kept read-only for history. Orders used to go to Westore through the
 * API's POST /orders (it answers HTTP 500 and creates nothing), recorded in app_setting
 * `westore_sent_orders`, keyed by Order.id. The migration that added westore_shipment carried
 * every entry over as a shipment row, so this key is only ever read now: by the claim's
 * transition guard (an order listed here with no shipment row is never sent again) and for
 * history. Sending is lib/westore/send.ts, through the cabinet, and only from the app's route.
 */
export const WESTORE_SENT_ORDERS_KEY = "westore_sent_orders";

export type SentOrderRecord = {
  orderNumber: number;
  sentAt: string;
  outcome: "accepted" | "unknown";
  message: string;
  payload: WestoreOrderInput;
};

export async function readSentOrders(): Promise<Record<string, SentOrderRecord>> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_SENT_ORDERS_KEY } });
  return (row?.value as Record<string, SentOrderRecord> | undefined) ?? {};
}
