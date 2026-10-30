import { isBundleKind } from "@/lib/sales/bundles";

/**
 * The owner's own unit cost per item: GEL for one unit landed in the warehouse (goods, shipping,
 * customs), for Home's profit and camera margins. Production lost its purchase orders with the
 * old droplet, so until a received batch is recorded again this is the only cost on record.
 * Kept in app_setting rather than on Product: the schema keeps workstream data off the shared
 * model (as westore_product_links does).
 *
 * Prisma is imported inside the functions that query, so the parser and the cost rules in
 * costs.ts can be unit-tested without loading the client.
 */

export const UNIT_COST_MANUAL_KEY = "unit_cost_manual";
export const MAX_UNIT_COST_GEL = 100_000;
export const MAX_UNIT_COST_NOTE_CHARS = 200;

export type ManualUnitCost = { gel: number; note: string | null; setAt: string };
/** productId → the owner's cost. */
export type ManualUnitCosts = Record<string, ManualUnitCost>;

/** A rejected cost. The message is Georgian: Settings shows it as is. */
export class UnitCostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitCostError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidUnitCostGel(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_UNIT_COST_GEL;
}

/** Stored JSON → costs, entry by entry, so one bad value can't blank every margin. */
export function parseManualUnitCosts(json: unknown): ManualUnitCosts {
  const costs: ManualUnitCosts = {};
  if (!isRecord(json)) return costs;
  for (const [productId, entry] of Object.entries(json)) {
    if (!productId || !isRecord(entry) || !isValidUnitCostGel(entry.gel)) continue;
    if (typeof entry.setAt !== "string" || !Number.isFinite(Date.parse(entry.setAt))) continue;
    const note = typeof entry.note === "string" ? entry.note.trim().slice(0, MAX_UNIT_COST_NOTE_CHARS) : "";
    costs[productId] = { gel: entry.gel, note: note || null, setAt: entry.setAt };
  }
  return costs;
}

export async function readManualUnitCosts(): Promise<ManualUnitCosts> {
  const { prisma } = await import("@/lib/db");
  const row = await prisma.appSetting.findUnique({ where: { key: UNIT_COST_MANUAL_KEY } });
  return parseManualUnitCosts(row?.value);
}

/**
 * Sets one item's cost (rounded to tetri), or removes it with `gel: null` — "no cost on record",
 * which Home shows as unknown, never as 0. Only items carry a cost: an offer's cost is the sum
 * of its parts.
 */
export async function saveManualUnitCost(
  productId: string,
  gel: number | null,
  note: string | null = null,
): Promise<ManualUnitCosts> {
  const amount = gel == null ? null : Math.round(gel * 100) / 100;
  if (amount != null && !isValidUnitCostGel(amount)) {
    throw new UnitCostError(`თვითღირებულება უნდა იყოს 0-დან ${MAX_UNIT_COST_GEL}-მდე ლარი.`);
  }
  const cleanNote = note?.trim() ?? "";
  if (cleanNote.length > MAX_UNIT_COST_NOTE_CHARS) {
    throw new UnitCostError(`შენიშვნა ${MAX_UNIT_COST_NOTE_CHARS} სიმბოლოზე მოკლე უნდა იყოს.`);
  }

  const { prisma } = await import("@/lib/db");
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { kind: true, archivedAt: true } });
  // Removing a cost is allowed whatever became of the product; setting one needs a live item.
  if (amount != null && (!product || isBundleKind(product.kind) || product.archivedAt)) {
    throw new UnitCostError("ეს ნივთი აღარ არსებობს ან შეთავაზებაა — განაახლეთ გვერდი.");
  }

  // Read-modify-write of one JSON row, serialised like lib/bot/skills.ts so two tabs can't
  // drop each other's edit.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${UNIT_COST_MANUAL_KEY}))`;
    const row = await tx.appSetting.findUnique({ where: { key: UNIT_COST_MANUAL_KEY } });
    const costs = parseManualUnitCosts(row?.value);
    if (amount == null) delete costs[productId];
    else costs[productId] = { gel: amount, note: cleanNote || null, setAt: new Date().toISOString() };
    await tx.appSetting.upsert({
      where: { key: UNIT_COST_MANUAL_KEY },
      create: { key: UNIT_COST_MANUAL_KEY, value: costs },
      update: { value: costs },
    });
    return costs;
  });
}
