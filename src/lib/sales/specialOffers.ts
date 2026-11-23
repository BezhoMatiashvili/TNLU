import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

/**
 * Personal prices: one offer sold cheaper to a named list of conversations until a deadline.
 *
 * First use, 30 Oct 2026: the owner messaged the customers who were interested but did not
 * buy — "camera + 64GB card + free delivery, 220 ₾ instead of 250 ₾, only through Sunday" —
 * and everyone else keeps paying the catalog price. It lives in app_setting so a new list,
 * price or deadline needs no deploy.
 *
 * The price has to be applied in two places that must agree, or the bot tells a customer one
 * number and the order records another (see the bot truth invariant): the prompt
 * (buildSystemPrompt) and the booking (recordOrder, which also covers the safety net).
 */
export const SPECIAL_OFFERS_KEY = "bot_special_offers";

export type SpecialOffer = {
  sku: string;
  priceGel: number;
  /** ISO timestamp; the offer is over from this instant. */
  until: string;
  /** How the deadline was worded to the customer, e.g. "კვირის, 1 ნოემბრის ჩათვლით". */
  untilLabel?: string;
  conversationIds: string[];
};

function isSpecialOffer(value: unknown): value is SpecialOffer {
  if (typeof value !== "object" || value === null) return false;
  const offer = value as Record<string, unknown>;
  return (
    typeof offer.sku === "string" &&
    typeof offer.priceGel === "number" &&
    Number.isFinite(offer.priceGel) &&
    offer.priceGel >= 0 &&
    typeof offer.until === "string" &&
    !Number.isNaN(new Date(offer.until).getTime()) &&
    Array.isArray(offer.conversationIds)
  );
}

/** The offers that apply to this conversation right now. Pure, so the guard script can check it. */
export function activeSpecialOffers(raw: unknown, conversationId: string, now: Date = new Date()): SpecialOffer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isSpecialOffer)
    .filter((offer) => offer.conversationIds.includes(conversationId) && new Date(offer.until).getTime() > now.getTime());
}

export async function specialOffersFor(
  conversationId: string,
  db: Pick<Prisma.TransactionClient, "appSetting"> = prisma,
): Promise<SpecialOffer[]> {
  const row = await db.appSetting.findUnique({ where: { key: SPECIAL_OFFERS_KEY } });
  return activeSpecialOffers(row?.value, conversationId);
}
