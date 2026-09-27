import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { setStockCount } from "@/lib/sales/stock";
import { ITEM } from "@/lib/sales/bundles";
import { PRODUCT_IMAGE_META_SELECT, type ProductImageMeta } from "@/lib/inventory/images";

/**
 * Catalog admin: validation and the create/update/activate/delete operations behind
 * /inventory and /api/products. Stock is deliberately NOT editable here — every stock
 * change goes through lib/sales/stock.ts so the StockMovement ledger stays the source
 * of truth; the only stock write in this file is the initial count on create, and
 * that too is recorded as a movement.
 */

export const PRODUCT_LIMITS = {
  name: 200,
  sku: 64,
  nameKa: 200,
  category: 80,
  description: 2000,
  aliasCount: 50,
  aliasLength: 80,
  maxStock: 1_000_000,
} as const;

const SKU_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class ProductSkuConflictError extends Error {
  constructor(sku: string) {
    super(`A product with sku "${sku}" already exists.`);
    this.name = "ProductSkuConflictError";
  }
}

export class ProductHasHistoryError extends Error {
  constructor() {
    super("This product has order, purchase or stock history — deactivate it instead of deleting it.");
    this.name = "ProductHasHistoryError";
  }
}

export class ProductNotFoundError extends Error {
  constructor() {
    super("Product not found.");
    this.name = "ProductNotFoundError";
  }
}

export type ProductInput = {
  sku: string;
  name: string;
  nameKa: string | null;
  category: string | null;
  description: string | null;
  salePriceGel: number;
  aliases: string[];
  isActive: boolean;
};

export type CreateProductInput = ProductInput & { initialStock: number; stockNote: string | null };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * "Solar-panel 4G PTZ camera" -> "solar-panel-4g-ptz-camera". Georgian-only names
 * produce "" (there is nothing Latin to keep), and the caller then requires an
 * explicit sku.
 */
export function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PRODUCT_LIMITS.sku)
    .replace(/-+$/g, "");
}

function stringField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function parseOptionalText(
  body: Record<string, unknown>,
  key: "nameKa" | "category" | "description",
): ParseResult<string | null | undefined> {
  const raw = body[key];
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return { ok: false, error: `${key} must be a string.` };
  }
  const value = stringField(raw);
  if (typeof value === "string" && value.length > PRODUCT_LIMITS[key]) {
    return { ok: false, error: `${key} must be ${PRODUCT_LIMITS[key]} characters or fewer.` };
  }
  return { ok: true, value };
}

function parsePrice(raw: unknown): ParseResult<number> {
  const value = typeof raw === "string" ? Number(raw.trim().replace(",", ".")) : raw;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return { ok: false, error: "salePriceGel (price in GEL, 0 or more) is required." };
  }
  if (value > 10_000_000) {
    return { ok: false, error: "salePriceGel is unrealistically large." };
  }
  return { ok: true, value: Math.round(value * 100) / 100 };
}

/** Accepts a string array, or one string split on newlines / commas. */
function parseAliases(raw: unknown): ParseResult<string[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\n,]/) : null;
  if (!list) return { ok: false, error: "aliases must be an array of strings." };
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") return { ok: false, error: "aliases must be an array of strings." };
    const alias = item.trim();
    if (!alias) continue;
    if (alias.length > PRODUCT_LIMITS.aliasLength) {
      return { ok: false, error: `Each alias must be ${PRODUCT_LIMITS.aliasLength} characters or fewer.` };
    }
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    aliases.push(alias);
  }
  if (aliases.length > PRODUCT_LIMITS.aliasCount) {
    return { ok: false, error: `At most ${PRODUCT_LIMITS.aliasCount} aliases are allowed.` };
  }
  return { ok: true, value: aliases };
}

function parseSku(raw: unknown, fallbackName: string | undefined): ParseResult<string | undefined> {
  const explicit = stringField(raw);
  const sku = explicit ? explicit.toLowerCase() : fallbackName !== undefined ? slugify(fallbackName) : undefined;
  if (sku === undefined) return { ok: true, value: undefined };
  if (!sku) {
    return {
      ok: false,
      error: "sku is required — the name has no Latin letters or digits to derive one from.",
    };
  }
  if (sku.length > PRODUCT_LIMITS.sku || !SKU_RE.test(sku)) {
    return {
      ok: false,
      error: `sku must be lowercase letters, digits and single hyphens (e.g. "solar-4g-ptz"), ${PRODUCT_LIMITS.sku} characters or fewer.`,
    };
  }
  return { ok: true, value: sku };
}

function parseName(raw: unknown, required: boolean): ParseResult<string | undefined> {
  if (raw === undefined && !required) return { ok: true, value: undefined };
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { ok: false, error: "name is required." };
  if (name.length > PRODUCT_LIMITS.name) {
    return { ok: false, error: `name must be ${PRODUCT_LIMITS.name} characters or fewer.` };
  }
  return { ok: true, value: name };
}

function parseIsActive(raw: unknown): ParseResult<boolean | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "boolean") return { ok: false, error: "isActive must be a boolean." };
  return { ok: true, value: raw };
}

function parseStock(raw: unknown): ParseResult<number> {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: 0 };
  const value = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > PRODUCT_LIMITS.maxStock) {
    return { ok: false, error: "initialStock must be a whole number of 0 or more." };
  }
  return { ok: true, value };
}

export function parseCreateInput(body: Record<string, unknown>): ParseResult<CreateProductInput> {
  const name = parseName(body.name, true);
  if (!name.ok) return name;
  const sku = parseSku(body.sku, name.value);
  if (!sku.ok) return sku;
  const price = parsePrice(body.salePriceGel);
  if (!price.ok) return price;
  const aliases = parseAliases(body.aliases);
  if (!aliases.ok) return aliases;
  const isActive = parseIsActive(body.isActive);
  if (!isActive.ok) return isActive;
  const stock = parseStock(body.initialStock);
  if (!stock.ok) return stock;
  const optional = {} as Record<"nameKa" | "category" | "description", string | null>;
  for (const key of ["nameKa", "category", "description"] as const) {
    const parsed = parseOptionalText(body, key);
    if (!parsed.ok) return parsed;
    optional[key] = parsed.value ?? null;
  }
  const stockNote = stringField(body.stockNote) ?? null;

  return {
    ok: true,
    value: {
      sku: sku.value!,
      name: name.value!,
      nameKa: optional.nameKa,
      category: optional.category,
      description: optional.description,
      salePriceGel: price.value,
      aliases: aliases.value ?? [],
      isActive: isActive.value ?? true,
      initialStock: stock.value,
      stockNote,
    },
  };
}

export function parseUpdateInput(body: Record<string, unknown>): ParseResult<Partial<ProductInput>> {
  if (body.stockQty !== undefined || body.initialStock !== undefined) {
    return {
      ok: false,
      error: "Stock cannot be edited here — use the stock editor (POST /api/sales/stock) so the change is recorded in the ledger.",
    };
  }
  const patch: Partial<ProductInput> = {};

  const name = parseName(body.name, false);
  if (!name.ok) return name;
  if (name.value !== undefined) patch.name = name.value;

  const sku = parseSku(body.sku, undefined);
  if (!sku.ok) return sku;
  if (sku.value !== undefined) patch.sku = sku.value;

  if (body.salePriceGel !== undefined) {
    const price = parsePrice(body.salePriceGel);
    if (!price.ok) return price;
    patch.salePriceGel = price.value;
  }

  const aliases = parseAliases(body.aliases);
  if (!aliases.ok) return aliases;
  if (aliases.value !== undefined) patch.aliases = aliases.value;

  const isActive = parseIsActive(body.isActive);
  if (!isActive.ok) return isActive;
  if (isActive.value !== undefined) patch.isActive = isActive.value;

  for (const key of ["nameKa", "category", "description"] as const) {
    const parsed = parseOptionalText(body, key);
    if (!parsed.ok) return parsed;
    if (parsed.value !== undefined) patch[key] = parsed.value;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "Nothing to update." };
  }
  return { ok: true, value: patch };
}

const PRODUCT_LIST_SELECT = {
  id: true,
  sku: true,
  name: true,
  nameKa: true,
  category: true,
  description: true,
  salePriceGel: true,
  stockQty: true,
  isActive: true,
  aliases: true,
  createdAt: true,
  updatedAt: true,
  images: {
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    take: 1,
    select: { id: true, width: true, height: true },
  },
  _count: { select: { images: true, orderItems: true, stockMovements: true, purchaseOrderItems: true, partOfBundles: true } },
} satisfies Prisma.ProductSelect;

type ProductListRow = Prisma.ProductGetPayload<{ select: typeof PRODUCT_LIST_SELECT }>;

function canDeleteProduct(counts: {
  orderItems: number;
  stockMovements: number;
  purchaseOrderItems: number;
  partOfBundles: number;
}): boolean {
  // partOfBundles: an item inside an offer can't go while the offer still lists it — the
  // database refuses (bundle_component restricts), so the button must not promise it.
  return (
    counts.orderItems === 0 &&
    counts.stockMovements === 0 &&
    counts.purchaseOrderItems === 0 &&
    counts.partOfBundles === 0
  );
}

/** Prisma Decimal -> number once, at the edge, for JSON responses and client components. */
export type ProductSummary = Omit<ProductListRow, "salePriceGel" | "images" | "_count"> & {
  salePriceGel: number;
  primaryImage: { id: string; width: number; height: number } | null;
  imageCount: number;
  canDelete: boolean;
};

function toSummary(row: ProductListRow): ProductSummary {
  const { images, _count, ...rest } = row;
  return {
    ...rest,
    salePriceGel: Number(row.salePriceGel),
    primaryImage: images[0] ?? null,
    imageCount: _count.images,
    canDelete: canDeleteProduct(_count),
  };
}

function searchWhere(q: string | undefined): Prisma.ProductWhereInput {
  const needle = q?.trim();
  if (!needle) return {};
  return {
    OR: [
      { name: { contains: needle, mode: "insensitive" } },
      { nameKa: { contains: needle, mode: "insensitive" } },
      { sku: { contains: needle.toLowerCase() } },
      { category: { contains: needle, mode: "insensitive" } },
      { aliases: { has: needle } },
      { aliases: { has: needle.toLowerCase() } },
    ],
  };
}

export async function listProducts(opts: { q?: string; page?: number; pageSize?: number } = {}) {
  const pageSize = opts.pageSize ?? 50;
  const page = Math.max(1, opts.page ?? 1);
  // Physical items only. Offers (kind "bundle") live on /offers: they hold no shelf count,
  // and listing them here would show a stock of 0 next to an editor that must refuse it.
  const where: Prisma.ProductWhereInput = { ...searchWhere(opts.q), kind: ITEM };
  const [totalCount, rows] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.findMany({
      where,
      orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: PRODUCT_LIST_SELECT,
    }),
  ]);
  return { totalCount, products: rows.map(toSummary) };
}

export async function getInventoryStats() {
  const [total, active, outOfStock, activeRows] = await Promise.all([
    prisma.product.count({ where: { kind: ITEM } }),
    prisma.product.count({ where: { kind: ITEM, isActive: true } }),
    prisma.product.count({ where: { kind: ITEM, isActive: true, stockQty: { lte: 0 } } }),
    prisma.product.findMany({ where: { kind: ITEM, isActive: true }, select: { stockQty: true, salePriceGel: true } }),
  ]);
  const stockValueGel = activeRows.reduce(
    (sum, row) => sum + Math.max(0, row.stockQty) * Number(row.salePriceGel),
    0,
  );
  return { total, active, outOfStock, stockValueGel };
}

export type ProductDetail = ProductSummary & {
  images: ProductImageMeta[];
  history: { orderItems: number; stockMovements: number; purchaseOrderItems: number };
  stockMovements: {
    id: string;
    delta: number;
    reason: string;
    actor: string;
    note: string | null;
    balanceAfter: number;
    createdAt: Date;
  }[];
};

export async function getProductDetail(productId: string): Promise<ProductDetail | null> {
  const row = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      ...PRODUCT_LIST_SELECT,
      images: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: PRODUCT_IMAGE_META_SELECT },
      _count: { select: { images: true, orderItems: true, stockMovements: true, purchaseOrderItems: true, partOfBundles: true } },
      stockMovements: {
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          delta: true,
          reason: true,
          actor: true,
          note: true,
          balanceAfter: true,
          createdAt: true,
        },
      },
    },
  });
  if (!row) return null;
  const { images, _count, stockMovements, ...rest } = row;
  return {
    ...rest,
    salePriceGel: Number(row.salePriceGel),
    primaryImage: images[0] ? { id: images[0].id, width: images[0].width, height: images[0].height } : null,
    imageCount: _count.images,
    images,
    history: {
      orderItems: _count.orderItems,
      stockMovements: _count.stockMovements,
      purchaseOrderItems: _count.purchaseOrderItems,
    },
    canDelete: canDeleteProduct(_count),
    stockMovements,
  };
}

function isPrismaError(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}

export async function createProduct(input: CreateProductInput): Promise<ProductSummary> {
  const { initialStock, stockNote, ...fields } = input;
  try {
    const created = await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({ data: fields, select: { id: true } });
      if (initialStock > 0) {
        await setStockCount(tx, {
          productId: product.id,
          newQty: initialStock,
          reason: "initial_count",
          actor: "dashboard-ui",
          note: stockNote ?? "initial count entered with the product",
        });
      }
      return tx.product.findUniqueOrThrow({ where: { id: product.id }, select: PRODUCT_LIST_SELECT });
    });
    return toSummary(created);
  } catch (err) {
    if (isPrismaError(err, "P2002")) throw new ProductSkuConflictError(fields.sku);
    throw err;
  }
}

export async function updateProduct(productId: string, patch: Partial<ProductInput>): Promise<ProductSummary> {
  try {
    const updated = await prisma.product.update({
      where: { id: productId },
      data: patch,
      select: PRODUCT_LIST_SELECT,
    });
    return toSummary(updated);
  } catch (err) {
    if (isPrismaError(err, "P2025")) throw new ProductNotFoundError();
    if (isPrismaError(err, "P2002")) throw new ProductSkuConflictError(patch.sku ?? "");
    throw err;
  }
}

export async function deleteProduct(productId: string): Promise<void> {
  try {
    await prisma.product.delete({ where: { id: productId } });
  } catch (err) {
    if (isPrismaError(err, "P2025")) throw new ProductNotFoundError();
    if (isPrismaError(err, "P2003")) throw new ProductHasHistoryError();
    throw err;
  }
}
