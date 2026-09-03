import { z } from "zod";

/** GEL amount with at most two decimals. Non-negative: refunds are not a PO concept. */
export const money2 = z
  .number()
  .finite()
  .min(0)
  .max(99_999_999)
  .refine((x) => Math.abs(x * 100 - Math.round(x * 100)) < 1e-6, "at most 2 decimal places");

const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

/** "YYYY-MM-DD" from <input type="date">; empty string means unset. */
const isoDate = z
  .union([z.iso.date(), z.literal("")])
  .nullable()
  .optional()
  .transform((v) => (v ? v : null));

export const newProductSchema = z.object({
  sku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  nameKa: optText(200),
  category: optText(100),
  salePriceGel: money2,
});
export type NewProductInput = z.output<typeof newProductSchema>;

const lineBase = {
  quantity: z.number().int().min(1).max(100_000),
  unitCostGel: money2,
};

export const poLineSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), productId: z.uuid(), ...lineBase }),
  z.object({ kind: z.literal("new"), newProduct: newProductSchema, ...lineBase }),
]);
export type PoLineInput = z.output<typeof poLineSchema>;

export const purchaseOrderInputSchema = z
  .object({
    supplierId: z.uuid().nullable().optional().transform((v) => v ?? null),
    orderedAt: isoDate,
    expectedAt: isoDate,
    shippingCostGel: money2.default(0),
    customsCostGel: money2.default(0),
    otherCostGel: money2.default(0),
    trackingNumber: optText(100),
    invoiceNumber: optText(100),
    notes: optText(2000),
    lines: z.array(poLineSchema).max(200).default([]),
  })
  .superRefine((value, ctx) => {
    const seenProducts = new Map<string, number>();
    const seenSkus = new Map<string, number>();
    value.lines.forEach((line, i) => {
      if (line.kind === "existing") {
        const prev = seenProducts.get(line.productId);
        if (prev !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["lines", i],
            message: `Line ${i + 1} repeats the product from line ${prev + 1}; merge the quantities.`,
          });
        }
        seenProducts.set(line.productId, i);
      } else {
        const key = line.newProduct.sku.toLowerCase();
        const prev = seenSkus.get(key);
        if (prev !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["lines", i],
            message: `Line ${i + 1} repeats new SKU "${line.newProduct.sku}" from line ${prev + 1}.`,
          });
        }
        seenSkus.set(key, i);
      }
    });
  });
export type PurchaseOrderInput = z.output<typeof purchaseOrderInputSchema>;

export const notesSchema = z.object({ notes: optText(2000) });

export const setStatusSchema = z.object({ status: z.enum(["ordered", "shipped"]) });

export const supplierInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  contactName: optText(200),
  phone: optText(50),
  email: z
    .union([z.email(), z.literal("")])
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
  wechat: optText(100),
  website: optText(200),
  notes: optText(2000),
});
export type SupplierInput = z.output<typeof supplierInputSchema>;
