import { cache } from "react";
import { prisma } from "@/lib/db";
import {
  TRACKING_START_SETTING_KEY,
  resolvePeriod,
  trackingStartFromSetting,
  type PeriodKey,
  type ResolvedPeriod,
} from "./period";

/**
 * Per-request values shared by every Home section. React's cache() lasts one server render,
 * so the eight sections streaming in parallel agree on "now", on the tracking start and on
 * every window, and the AppSetting is read once. Arguments are primitives on purpose:
 * cache() matches arguments by identity, so a Date or an object would miss every time.
 * (Outside a server render — a script, a route handler — cache() just calls through.)
 */

/** One "now" per request. */
export const requestNow = cache((): Date => new Date());

/**
 * Tbilisi midnight that order tracking starts at: the orders_tracking_start AppSetting,
 * else the 24 Oct 2026 cutover (critique M7). Floored to the day, so an order at 01:00
 * Tbilisi on the first day still counts.
 */
export const loadTrackingStart = cache(async (): Promise<Date> => {
  const row = await prisma.appSetting.findUnique({ where: { key: TRACKING_START_SETTING_KEY } });
  return trackingStartFromSetting(row?.value);
});

/** The resolved period for this request, clipped to the tracking start. */
export const getPeriod = cache(
  async (key: PeriodKey): Promise<ResolvedPeriod> => resolvePeriod(key, requestNow(), await loadTrackingStart()),
);
