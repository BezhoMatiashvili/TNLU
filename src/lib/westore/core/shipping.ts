import { TBILISI_CITY_ID } from "@/lib/westore/core/cities";

/**
 * Westore delivery types (the cabinet's shipping_type select) and which ones a city allows. The
 * add-order form offers Express, Same day and warehouse Pickup only for Tbilisi (city 25);
 * everywhere else it is Standard only (cabinet, 2026-10-30). Whether Pickup works outside Tbilisi
 * is unconfirmed, so it isn't offered there.
 */
export const SHIPPING_TYPES = ["1", "2", "3", "4"] as const;
export type ShippingType = (typeof SHIPPING_TYPES)[number];

/** Westore's own Georgian names, as the cabinet's select shows them. */
export const SHIPPING_TYPE_LABELS: Record<ShippingType, string> = {
  "1": "სტანდარტული",
  "2": "სწრაფი",
  "3": "იმავე დღეს",
  "4": "საწყობიდან გატანა",
};

export const STANDARD_SHIPPING: ShippingType = "1";
/** The customer collects from Westore's warehouse, so no delivery address is needed. */
export const WAREHOUSE_PICKUP: ShippingType = "4";

export function isShippingType(value: unknown): value is ShippingType {
  return typeof value === "string" && (SHIPPING_TYPES as readonly string[]).includes(value);
}

export function allowedShippingTypes(cityId: string | null): ShippingType[] {
  return cityId === TBILISI_CITY_ID ? [...SHIPPING_TYPES] : [STANDARD_SHIPPING];
}
