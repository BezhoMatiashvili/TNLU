import sharp from "sharp";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { BUNDLE, ITEM, bundleAvailability } from "@/lib/sales/bundles";

/**
 * Product photo storage.
 *
 * Every upload is normalized to a JPEG that fits inside FULL_EDGE px (auto-rotated from
 * EXIF, transparency flattened onto white) plus a THUMB_EDGE px thumbnail, and both are
 * stored as bytea on ProductImage. Two reasons for normalizing rather than storing the
 * original: the Messenger Send API is only guaranteed to accept jpg/png/gif, and a
 * 12 MB phone photo would otherwise be shipped to every customer who asks for it.
 *
 * The bytes columns are omitted from every query by default (lib/db.ts); the only
 * readers are getImageBytes() below — used by the public serving route and the
 * Messenger uploader.
 */

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_IMAGES_PER_PRODUCT = 8;
export const ACCEPTED_UPLOAD_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const FULL_EDGE = 1600;
const THUMB_EDGE = 320;

export class InvalidImageError extends Error {
  constructor(message = "Not a readable image.") {
    super(message);
    this.name = "InvalidImageError";
  }
}

export class ProductImageLimitError extends Error {
  constructor() {
    super(`A product can have at most ${MAX_IMAGES_PER_PRODUCT} photos.`);
    this.name = "ProductImageLimitError";
  }
}

export class ProductImageNotFoundError extends Error {
  constructor() {
    super("Image not found.");
    this.name = "ProductImageNotFoundError";
  }
}

export const PRODUCT_IMAGE_META_SELECT = {
  id: true,
  productId: true,
  mimeType: true,
  width: true,
  height: true,
  sizeBytes: true,
  sortOrder: true,
  metaAttachmentId: true,
  createdAt: true,
} as const satisfies Prisma.ProductImageSelect;

export type ProductImageMeta = Prisma.ProductImageGetPayload<{ select: typeof PRODUCT_IMAGE_META_SELECT }>;

export type ImageVariant = "full" | "thumb";

/** Active products that have at least one photo — what the bot is allowed to send. */
export type ProductWithImages = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  images: { id: string; width: number; height: number }[];
};

type NormalizedImage = {
  data: Uint8Array<ArrayBuffer>;
  thumbData: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
  sizeBytes: number;
  mimeType: "image/jpeg";
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function productImageUrl(imageId: string, variant: ImageVariant = "full"): string {
  return `/api/product-images/${imageId}?v=${variant}`;
}

export async function normalizeImage(input: Uint8Array): Promise<NormalizedImage> {
  try {
    const base = sharp(input, { limitInputPixels: 50_000_000, failOn: "error" })
      .rotate()
      .flatten({ background: "#ffffff" });

    const full = await base
      .clone()
      .resize({ width: FULL_EDGE, height: FULL_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    const thumb = await base
      .clone()
      .resize({ width: THUMB_EDGE, height: THUMB_EDGE, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    return {
      // Copy out of Node's Buffer: Prisma's Bytes type is Uint8Array<ArrayBuffer>, and a
      // Buffer may be a view over a shared/pooled ArrayBuffer.
      data: new Uint8Array(full.data),
      thumbData: new Uint8Array(thumb.data),
      width: full.info.width,
      height: full.info.height,
      sizeBytes: full.info.size,
      mimeType: "image/jpeg",
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new InvalidImageError(`Not a readable image (${detail}).`);
  }
}

export async function listProductImages(productId: string): Promise<ProductImageMeta[]> {
  return prisma.productImage.findMany({
    where: { productId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    select: PRODUCT_IMAGE_META_SELECT,
  });
}

export async function addProductImage(productId: string, input: Uint8Array): Promise<ProductImageMeta> {
  const normalized = await normalizeImage(input);

  return prisma.$transaction(async (tx) => {
    const count = await tx.productImage.count({ where: { productId } });
    if (count >= MAX_IMAGES_PER_PRODUCT) {
      throw new ProductImageLimitError();
    }
    const last = await tx.productImage.findFirst({
      where: { productId },
      orderBy: { sortOrder: "desc" },
      select: { sortOrder: true },
    });
    return tx.productImage.create({
      data: { productId, ...normalized, sortOrder: (last?.sortOrder ?? -1) + 1 },
      select: PRODUCT_IMAGE_META_SELECT,
    });
  });
}

export async function deleteProductImage(productId: string, imageId: string): Promise<void> {
  const result = await prisma.productImage.deleteMany({ where: { id: imageId, productId } });
  if (result.count === 0) {
    throw new ProductImageNotFoundError();
  }
}

/** Rewrites sortOrder as 0..n-1 in the given id order (also closes any gaps left by deletes). */
async function persistOrder(tx: Prisma.TransactionClient, orderedIds: string[]): Promise<void> {
  for (let index = 0; index < orderedIds.length; index += 1) {
    await tx.productImage.update({ where: { id: orderedIds[index] }, data: { sortOrder: index } });
  }
}

async function reorderWithin(
  productId: string,
  imageId: string,
  move: (ids: string[], index: number) => string[],
): Promise<ProductImageMeta[]> {
  return prisma.$transaction(async (tx) => {
    const images = await tx.productImage.findMany({
      where: { productId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    const ids = images.map((image) => image.id);
    const index = ids.indexOf(imageId);
    if (index === -1) {
      throw new ProductImageNotFoundError();
    }
    await persistOrder(tx, move(ids, index));
    return tx.productImage.findMany({
      where: { productId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: PRODUCT_IMAGE_META_SELECT,
    });
  });
}

export async function moveProductImage(
  productId: string,
  imageId: string,
  direction: "up" | "down",
): Promise<ProductImageMeta[]> {
  return reorderWithin(productId, imageId, (ids, index) => {
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= ids.length) return ids;
    const next = [...ids];
    [next[index], next[target]] = [next[target], next[index]];
    return next;
  });
}

export async function makePrimaryImage(productId: string, imageId: string): Promise<ProductImageMeta[]> {
  return reorderWithin(productId, imageId, (ids, index) => [
    ids[index],
    ...ids.slice(0, index),
    ...ids.slice(index + 1),
  ]);
}

/** One of the two sanctioned reads of the bytes columns (see lib/db.ts). */
export async function getImageBytes(
  imageId: string,
  variant: ImageVariant,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string } | null> {
  if (!isUuid(imageId)) return null;

  if (variant === "thumb") {
    const row = await prisma.productImage.findUnique({
      where: { id: imageId },
      select: { thumbData: true, mimeType: true },
    });
    return row ? { bytes: new Uint8Array(row.thumbData), mimeType: row.mimeType } : null;
  }

  const row = await prisma.productImage.findUnique({
    where: { id: imageId },
    select: { data: true, mimeType: true },
  });
  // Copied into a fresh Uint8Array<ArrayBuffer>: the driver may hand back a view over
  // a shared buffer, which Response/Blob refuse as a body.
  return row ? { bytes: new Uint8Array(row.data), mimeType: row.mimeType } : null;
}

/**
 * The products the bot may show photos of — in stock only.
 *
 * Stock is part of this filter, not just `isActive`, because this list becomes the
 * send_product_images sku enum AND the "photos: yes" flags in the prompt, and the tool
 * layer then tells the model to "call send_product_images with those skus NOW" whenever
 * one is relevant. That turned into an instruction to illustrate a camera the same prompt
 * forbids offering — a customer being shown a photo of something the shop then has to
 * refuse them. A product that cannot be sold has no business being advertised in the
 * chat, so it leaves the photo catalog entirely until it is back in stock.
 */
export async function listActiveProductsWithImages(): Promise<ProductWithImages[]> {
  const imageSelect = {
    orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
    select: { id: true, width: true, height: true },
  };
  const [items, bundles] = await Promise.all([
    prisma.product.findMany({
      where: { kind: ITEM, isActive: true, stockQty: { gt: 0 }, images: { some: {} } },
      select: { id: true, sku: true, name: true, nameKa: true, images: imageSelect },
    }),
    prisma.product.findMany({
      where: { kind: BUNDLE, isActive: true },
      select: {
        id: true,
        sku: true,
        name: true,
        nameKa: true,
        images: imageSelect,
        bundleComponents: {
          orderBy: { product: { salePriceGel: "desc" } },
          select: { quantity: true, product: { select: { id: true, stockQty: true, images: imageSelect } } },
        },
      },
    }),
  ]);

  // An offer follows the same in-stock rule, judged by whether a complete set can be
  // made (its own stockQty is always 0 — lib/sales/bundles.ts). It shows its own photos
  // when it has any, and otherwise its contents' — most valuable part first, so the kit
  // shows the camera — which means an offer is photographable the moment it is created,
  // and still is if the camera itself is later taken off sale on its own.
  const offers = bundles.flatMap(({ bundleComponents, images, ...offer }) => {
    const parts = bundleComponents.map((c) => ({ productId: c.product.id, quantity: c.quantity }));
    const stock = new Map(bundleComponents.map((c) => [c.product.id, c.product.stockQty]));
    if (bundleAvailability(parts, stock) <= 0) return [];
    const shown = images.length > 0 ? images : bundleComponents.flatMap((c) => c.product.images);
    return shown.length > 0 ? [{ ...offer, images: shown }] : [];
  });

  return [...items, ...offers].sort((a, b) => a.name.localeCompare(b.name));
}
