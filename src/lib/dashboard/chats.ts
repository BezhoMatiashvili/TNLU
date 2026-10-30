import { memoTtl } from "./memo";
import { isBooked } from "./outcome";
import type { DashOrder } from "./orders";
import type { Window } from "./period";
import { DAY_MS } from "./tbilisi";

/**
 * When each chat started — its FIRST customer message ever (Conversation.updatedTime is the last
 * activity, not the start) — for "new chats" and the chat → order cohort.
 *
 * message has no index on createdTime alone, so this is a full scan: memoised process-wide for
 * 5 minutes (stale copies served up to 10 while one refresh runs), as the design budgets. Test
 * chats are filtered at read time, never inside the memo, so a changed exclusion list applies on
 * the next request rather than after the memo expires.
 */

/** Covers the 90-day period's prior window (180 days) with room to spare. */
export const CHAT_STARTS_HORIZON_DAYS = 200;
const CHAT_STARTS_TTL_MS = 5 * 60_000;
const CHAT_STARTS_STALE_MS = 10 * 60_000;

export type ChatStarts = {
  /** When the scan ran (ISO): the figures are as of then, not live. */
  asOf: string;
  /** conversationId → its first customer message. Only chats that started within the horizon. */
  starts: Map<string, Date>;
};

export function loadChatStarts(): Promise<ChatStarts> {
  return memoTtl("dashboard:chat-starts", { ttlMs: CHAT_STARTS_TTL_MS, staleMs: CHAT_STARTS_STALE_MS }, async () => {
    const [{ prisma }, { epochMsSql, ident, utcTs }] = await Promise.all([import("@/lib/db"), import("./sql")]);
    const now = new Date();
    const horizon = new Date(now.getTime() - CHAT_STARTS_HORIZON_DAYS * DAY_MS);
    const rows = await prisma.$queryRaw<{ id: string; firstMs: number }[]>`
      SELECT m."conversationId" AS id, ${epochMsSql(ident("first_at"))} AS "firstMs"
      FROM (
        SELECT "conversationId", min("createdTime") AS first_at
        FROM message
        WHERE "senderType" = 'customer'
        GROUP BY "conversationId"
      ) m
      WHERE m.first_at >= ${utcTs(horizon)}`;
    return { asOf: now.toISOString(), starts: new Map(rows.map((r) => [r.id, new Date(r.firstMs)])) };
  });
}

/** Chats whose first customer message falls in the window, tests left out. Pure. */
export function chatsStartedIn(
  starts: ReadonlyMap<string, Date>,
  window: Window,
  isTestConversation: (id: string | null | undefined) => boolean,
): { id: string; first: Date }[] {
  const lo = window.gte.getTime();
  const hi = window.lt.getTime();
  const chats: { id: string; first: Date }[] = [];
  for (const [id, first] of starts) {
    const t = first.getTime();
    if (t >= lo && t < hi && !isTestConversation(id)) chats.push({ id, first });
  }
  return chats;
}

export type Cohort = { chats: number; converted: number; delivered: number };

/**
 * Chat → order for a cohort of chats: a chat converted if a booked (pending or delivered) order
 * on its conversation was created between its first message and `asOf` — the end of the
 * window it was taken from. Measuring every cohort "as of its own end" keeps a current and a
 * prior period equally mature. `delivered`: converted chats whose order is now delivered.
 */
export function cohortConversion(
  chatIds: readonly string[],
  starts: ReadonlyMap<string, Date>,
  ordersByConv: ReadonlyMap<string, readonly DashOrder[]>,
  asOf: Date,
): Cohort {
  let converted = 0;
  let delivered = 0;
  const end = asOf.getTime();
  for (const id of new Set(chatIds)) {
    const first = starts.get(id)?.getTime();
    if (first == null) continue;
    const orders = (ordersByConv.get(id) ?? []).filter((o) => {
      const t = o.createdAt.getTime();
      return isBooked(o.outcome) && t >= first && t < end;
    });
    if (orders.length === 0) continue;
    converted += 1;
    if (orders.some((o) => o.outcome === "delivered")) delivered += 1;
  }
  return { chats: new Set(chatIds).size, converted, delivered };
}
