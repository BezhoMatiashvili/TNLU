import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { aliasKeyFor, type CityAlias, type CityAliases } from "@/lib/westore/core/cities";

/**
 * Places the owner taught the send panel: a village or town Westore's city list doesn't have
 * (ხულო) and the Westore city its parcels go to (ბათუმი). core/cities.ts reads them as "alias"
 * suggestions; `approximate` ones also put "ადგილი: ხულო" in the order comment for the courier.
 *
 * Keys are stored the way aliasKeyFor normalizes them, so "ხულო " and "ხულო" are one place.
 */
export const WESTORE_CITY_ALIASES_KEY = "westore_city_aliases";

/** A place or city the owner can fix by typing something else; shown as-is. */
export class CityAliasError extends Error {}

function readAliases(value: unknown): CityAliases {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const aliases: CityAliases = {};
  for (const [place, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.cityId !== "string" || !/^\d+$/.test(entry.cityId)) continue;
    const alias: CityAlias = { cityId: entry.cityId, approximate: entry.approximate !== false };
    if (typeof entry.addedAt === "string") alias.addedAt = entry.addedAt;
    aliases[place] = alias;
  }
  return aliases;
}

export async function readCityAliases(): Promise<CityAliases> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_CITY_ALIASES_KEY } });
  return readAliases(row?.value);
}

/** Read-modify-write of the one app_setting row, serialized so two saves can't drop each other. */
async function updateAliases(change: (aliases: CityAliases) => void): Promise<CityAliases> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${WESTORE_CITY_ALIASES_KEY}))`;
    const row = await tx.appSetting.findUnique({ where: { key: WESTORE_CITY_ALIASES_KEY } });
    const aliases = readAliases(row?.value);
    change(aliases);
    const value = aliases as unknown as Prisma.InputJsonValue;
    await tx.appSetting.upsert({
      where: { key: WESTORE_CITY_ALIASES_KEY },
      create: { key: WESTORE_CITY_ALIASES_KEY, value },
      update: { value },
    });
    return aliases;
  });
}

/**
 * Remembers `place` → Westore city `cityId`. `validCityIds` (Westore's current list) refuses a city
 * it doesn't have; an alias to a city Westore dropped is ignored by the suggester anyway.
 */
export async function saveCityAlias(
  place: string,
  cityId: string,
  options: { approximate?: boolean; validCityIds?: readonly string[] } = {},
): Promise<CityAliases> {
  const key = aliasKeyFor(place);
  if (!key) throw new CityAliasError("ადგილის სახელი ცარიელია.");
  if (Array.from(key).length > 60) throw new CityAliasError("ადგილის სახელი ძალიან გრძელია.");
  if (!/^\d{1,6}$/.test(cityId)) throw new CityAliasError("Westore-ის ქალაქის ნომერი არასწორია.");
  if (options.validCityIds && !options.validCityIds.includes(cityId)) {
    throw new CityAliasError(`Westore-ის ქალაქების სიაში ${cityId} არ არის.`);
  }
  const alias: CityAlias = { cityId, approximate: options.approximate ?? true, addedAt: new Date().toISOString() };
  return updateAliases((aliases) => {
    aliases[key] = alias;
  });
}

export async function deleteCityAlias(place: string): Promise<CityAliases> {
  const key = aliasKeyFor(place);
  return updateAliases((aliases) => {
    if (key) delete aliases[key];
    // A key saved before normalization still goes when named exactly.
    delete aliases[place];
  });
}
