import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  parseCreateInput,
  parseUpdateInput,
  type ParseResult,
  type ProductInput,
} from "@/lib/inventory/products";
import { BUNDLE, ITEM, bundleAvailability } from "@/lib/sales/bundles";
import { PRODUCT_IMAGE_META_SELECT, type ProductImageMeta } from "@/lib/inventory/images";

/**
 * Admin side of offers (bundles): what the /offers pages and /api/offers read and write.
 * The selling side — availability, stock moves, what the bot sees — is lib/sales/bundles.ts
 * and the places that call it; this file only creates and edits the offer rows.
 *
 * An offer is a Product row with kind "bundle", so its name, sku, price, description,
 * aliases and photos are the same fields a product has and are parsed by the same code
 * (lib/inventory/products.ts). What is its own: the contents and free delivery.
 */

export const OFFER_LIMITS = { parts: 10, partQuantity: 100 } as const;

export class OfferError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "OfferError";
  }
}

export type OfferPartInput = { productId: string; quantity: number };

export type OfferInput = Omit<ProductInput, "category"> & {
  freeDelivery: boolean;
  parts: OfferPartInput[];
};

function parseFreeDelivery(raw: unknown): ParseResult<boolean | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "boolean") return { ok: false, error: "freeDelivery must be true or false." };
  return { ok: true, value: raw };
}

function parseParts(raw: unknown): ParseResult<OfferPartInput[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, error: "parts must be a list of { productId, quantity }." };
  const parts: OfferPartInput[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const productId = typeof record.productId === "string" ? record.productId.trim() : "";
    const quantity = typeof record.quantity === "string" ? Number(record.quantity) : record.quantity;
    if (!productId) return { ok: false, error: "Every part needs a product." };
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > OFFER_LIMITS.partQuantity) {
      return { ok: false, error: `Each part's quantity must be a whole number from 1 to ${OFFER_LIMITS.partQuantity}.` };
    }
    if (seen.has(productId)) return { ok: false, error: "The same product is listed twice — set its quantity instead." };
    seen.add(productId);
    parts.push({ productId, quantity });
  }
  if (parts.length === 0) return { ok: false, error: "An offer needs at least one product in it." };
  if (parts.length > OFFER_LIMITS.parts) return { ok: false, error: `An offer can hold at most ${OFFER_LIMITS.parts} products.` };
  return { ok: true, value: parts };
}

export function parseOfferCreate(body: Record<string, unknown>): ParseResult<OfferInput> {
  const base = parseCreateInput({ ...body, initialStock: undefined, category: undefined });
  if (!base.ok) return base;
  const freeDelivery = parseFreeDelivery(body.freeDelivery);
  if (!freeDelivery.ok) return freeDelivery;
  const parts = parseParts(body.parts ?? []);
  if (!parts.ok) return parts;
  const { sku, name, nameKa, description, salePriceGel, aliases, isActive } = base.value;
  return {
    ok: true,
    value: {
      sku,
      name,
      nameKa,
      description,
      salePriceGel,
      aliases,
      isActive,
      freeDelivery: freeDelivery.value ?? false,
      parts: parts.value!,
    },
  };
}

export function parseOfferUpdate(
  body: Record<string, unknown>,
): ParseResult<Partial<Omit<ProductInput, "category">> & { freeDelivery?: boolean; parts?: OfferPartInput[] }> {
  const freeDelivery = parseFreeDelivery(body.freeDelivery);
  if (!freeDelivery.ok) return freeDelivery;
  const parts = parseParts(body.parts);
  if (!parts.ok) return parts;

  // Everything else is a product field, parsed by the same code products use. category is
  // dropped: an offer has no category, its contents do.
  const rest = Object.fromEntries(
    Object.entries(body).filter(([key]) => !["action", "freeDelivery", "parts", "category"].includes(key)),
  );
  const hasBase = Object.keys(rest).length > 0;
  let fields: Partial<ProductInput> = {};
  if (hasBase) {
    const base = parseUpdateInput(rest);
    if (!base.ok) return base;
    fields = base.value;
  }
  const patch = {
    ...fields,
    ...(freeDelivery.value !== undefined ? { freeDelivery: freeDelivery.value } : {}),
    ...(parts.value !== undefined ? { parts: parts.value } : {}),
  };
  if (Object.keys(patch).length === 0) return { ok: false, error: "Nothing to update." };
  return { ok: true, value: patch };
}

/**
 * Parts must be existing ITEMS. An offer inside an offer is refused: availability and
 * stock moves expand one level, and a nested set would sell without moving anything.
 */
async function assertParts(tx: Prisma.TransactionClient, parts: OfferPartInput[]): Promise<void> {
  const found = await tx.product.findMany({
    where: { id: { in: parts.map((part) => part.productId) } },
    select: { id: true, name: true, kind: true },
  });
  const byId = new Map(found.map((p) => [p.id, p]));
  for (const part of parts) {
    const product = byId.get(part.productId);
    if (!product) throw new OfferError(`Unknown product ${part.productId}.`);
    if (product.kind !== ITEM) throw new OfferError(`"${product.name}" is itself an offer — an offer can only contain items.`);
  }
}

const OFFER_SELECT = {
  id: true,
  sku: true,
  name: true,
  nameKa: true,
  description: true,
  aliases: true,
  salePriceGel: true,
  freeDelivery: true,
  isActive: true,
  updatedAt: true,
  images: {
    orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
    select: PRODUCT_IMAGE_META_SELECT,
  },
  bundleComponents: {
    orderBy: { product: { salePriceGel: "desc" as const } },
    select: {
      quantity: true,
      product: {
        select: {
          id: true,
          sku: true,
          name: true,
          nameKa: true,
          salePriceGel: true,
          stockQty: true,
          isActive: true,
          images: {
            orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
            take: 1,
            select: { id: true, width: true, height: true },
          },
        },
      },
    },
  },
  _count: { select: { orderItems: true } },
} satisfies Prisma.ProductSelect;

type OfferRow = Prisma.ProductGetPayload<{ select: typeof OFFER_SELECT }>;

export type OfferPart = {
  productId: string;
  sku: string;
  name: string;
  nameKa: string | null;
  quantity: number;
  salePriceGel: number;
  stockQty: number;
  /** false = not sold on its own; it can still go out inside this offer. */
  isActive: boolean;
};

export type Offer = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  description: string | null;
  aliases: string[];
  salePriceGel: number;
  freeDelivery: boolean;
  isActive: boolean;
  updatedAt: Date;
  parts: OfferPart[];
  /** Complete sets the shelf can make right now — what the bot treats as this offer's stock. */
  availableSets: number;
  /** What the parts would cost bought one by one, at their own prices. */
  partsValueGel: number;
  orderCount: number;
  /** Its own first photo, or its most valuable part's — the one the bot would send. */
  primaryImage: { id: string; width: number; height: number } | null;
  images: ProductImageMeta[];
};

function toOffer(row: OfferRow): Offer {
  const parts: OfferPart[] = row.bundleComponents.map((c) => ({
    productId: c.product.id,
    sku: c.product.sku,
    name: c.product.name,
    nameKa: c.product.nameKa,
    quantity: c.quantity,
    salePriceGel: Number(c.product.salePriceGel),
    stockQty: c.product.stockQty,
    isActive: c.product.isActive,
  }));
  const own = row.images[0];
  const fallback = row.bundleComponents.flatMap((c) => c.product.images)[0];
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    nameKa: row.nameKa,
    description: row.description,
    aliases: row.aliases,
    salePriceGel: Number(row.salePriceGel),
    freeDelivery: row.freeDelivery,
    isActive: row.isActive,
    updatedAt: row.updatedAt,
    parts,
    availableSets: bundleAvailability(
      parts.map((part) => ({ productId: part.productId, quantity: part.quantity })),
      new Map(parts.map((part) => [part.productId, part.stockQty])),
    ),
    partsValueGel: Math.round(parts.reduce((sum, part) => sum + part.salePriceGel * part.quantity, 0) * 100) / 100,
    orderCount: row._count.orderItems,
    primaryImage: own ? { id: own.id, width: own.width, height: own.height } : fallback ?? null,
    images: row.images,
  };
}

export async function listOffers(): Promise<Offer[]> {
  const rows = await prisma.product.findMany({
    where: { kind: BUNDLE, archivedAt: null },
    orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
    select: OFFER_SELECT,
  });
  return rows.map(toOffer);
}

export async function getOffer(id: string): Promise<Offer | null> {
  const row = await prisma.product.findFirst({ where: { id, kind: BUNDLE, archivedAt: null }, select: OFFER_SELECT });
  return row ? toOffer(row) : null;
}

/** What an offer can be built from: every item, including ones not sold on their own. */
export async function listOfferPartChoices() {
  const rows = await prisma.product.findMany({
    where: { kind: ITEM },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    select: { id: true, sku: true, name: true, nameKa: true, salePriceGel: true, stockQty: true, isActive: true },
  });
  return rows.map((row) => ({ ...row, salePriceGel: Number(row.salePriceGel) }));
}
export type OfferPartChoice = Awaited<ReturnType<typeof listOfferPartChoices>>[number];

function isPrismaError(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}

export async function createOffer(input: OfferInput): Promise<Offer> {
  const { parts, ...fields } = input;
  try {
    const id = await prisma.$transaction(async (tx) => {
      await assertParts(tx, parts);
      // stockQty is left at its default 0 and never written — see lib/sales/bundles.ts.
      const offer = await tx.product.create({ data: { ...fields, kind: BUNDLE }, select: { id: true } });
      await tx.bundleComponent.createMany({
        data: parts.map((part) => ({ bundleId: offer.id, productId: part.productId, quantity: part.quantity })),
      });
      return offer.id;
    });
    return (await getOffer(id))!;
  } catch (err) {
    if (isPrismaError(err, "P2002")) throw new OfferError(`sku "${fields.sku}" is already used by another product or offer.`, 409);
    throw err;
  }
}

function sameParts(a: OfferPartInput[], b: OfferPartInput[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(a.map((part) => [part.productId, part.quantity]));
  return b.every((part) => byId.get(part.productId) === part.quantity);
}

/**
 * Every field is editable at any time, contents included. An order line snapshots the
 * contents it was sold with (OrderItem.bundleContents), so a change here only shapes orders
 * booked from now on; an existing order still ships — and, if cancelled, hands back —
 * exactly the set it was sold as.
 */
export async function updateOffer(
  id: string,
  patch: Partial<Omit<ProductInput, "category">> & { freeDelivery?: boolean; parts?: OfferPartInput[] },
): Promise<Offer> {
  const { parts, ...fields } = patch;
  try {
    await prisma.$transaction(async (tx) => {
      const offer = await tx.product.findFirst({ where: { id, kind: BUNDLE, archivedAt: null }, select: { id: true } });
      if (!offer) throw new OfferError("Offer not found.", 404);

      if (parts) {
        const current = await tx.bundleComponent.findMany({
          where: { bundleId: id },
          select: { productId: true, quantity: true },
        });
        if (!sameParts(current, parts)) {
          await assertParts(tx, parts);
          await tx.bundleComponent.deleteMany({ where: { bundleId: id } });
          await tx.bundleComponent.createMany({
            data: parts.map((part) => ({ bundleId: id, productId: part.productId, quantity: part.quantity })),
          });
        }
      }
      if (Object.keys(fields).length > 0) await tx.product.update({ where: { id }, data: fields });
    });
  } catch (err) {
    if (isPrismaError(err, "P2002")) throw new OfferError(`sku "${fields.sku}" is already used by another product or offer.`, 409);
    throw err;
  }
  return (await getOffer(id))!;
}

/**
 * Delete always succeeds for the owner; what happens underneath depends on history.
 *
 * Never ordered: the row goes for real, with its contents and photos (both cascade).
 * Ordered: its order lines reference it (order_item restricts deletion) and must keep
 * showing what was sold, so it is ARCHIVED instead — switched off, hidden from the Offers
 * page, the bot and every picker, its contents dropped (each order line carries its own
 * snapshot) and its sku renamed so a new offer can reuse it. To the owner it is gone.
 */
export async function deleteOffer(id: string): Promise<{ archived: boolean }> {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.product.findFirst({
      where: { id, kind: BUNDLE, archivedAt: null },
      select: { sku: true, _count: { select: { orderItems: true } } },
    });
    if (!offer) throw new OfferError("Offer not found.", 404);

    if (offer._count.orderItems === 0) {
      await tx.product.delete({ where: { id } });
      return { archived: false };
    }

    // Every line must carry its own snapshot before the contents go, or cancelling one
    // later would hand back nothing. Lines booked since snapshots exist already have one;
    // this only fills any that predate them.
    const contents = await tx.bundleComponent.findMany({
      where: { bundleId: id },
      select: { productId: true, quantity: true },
    });
    await tx.orderItem.updateMany({
      where: { productId: id, bundleContents: { equals: Prisma.DbNull } },
      data: { bundleContents: contents },
    });

    const suffix = `-deleted-${Date.now().toString(36)}`;
    await tx.bundleComponent.deleteMany({ where: { bundleId: id } });
    await tx.product.update({
      where: { id },
      data: { archivedAt: new Date(), isActive: false, sku: `${offer.sku.slice(0, 64 - suffix.length)}${suffix}` },
    });
    return { archived: true };
  });
}
