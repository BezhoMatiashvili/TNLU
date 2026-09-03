import { prisma } from "@/lib/db";
import { PurchasingError } from "./errors";
import { toSupplierDto, type SupplierDto } from "./dto";
import type { SupplierInput } from "./schemas";

const WITH_COUNT = { _count: { select: { purchaseOrders: true } } } as const;

export async function listSuppliers(opts: { activeOnly?: boolean } = {}): Promise<SupplierDto[]> {
  const rows = await prisma.supplier.findMany({
    where: opts.activeOnly ? { isActive: true } : undefined,
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    include: WITH_COUNT,
  });
  return rows.map(toSupplierDto);
}

export async function createSupplier(input: SupplierInput): Promise<SupplierDto> {
  const row = await prisma.supplier.create({ data: input, include: WITH_COUNT });
  return toSupplierDto(row);
}

export async function updateSupplier(id: string, input: SupplierInput): Promise<SupplierDto> {
  const existing = await prisma.supplier.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw new PurchasingError("No supplier with that id.", 404);
  const row = await prisma.supplier.update({ where: { id }, data: input, include: WITH_COUNT });
  return toSupplierDto(row);
}

/** Suppliers are never deleted — past orders point at them — only hidden from pickers. */
export async function setSupplierActive(id: string, isActive: boolean): Promise<SupplierDto> {
  const existing = await prisma.supplier.findUnique({ where: { id }, select: { id: true } });
  if (!existing) throw new PurchasingError("No supplier with that id.", 404);
  const row = await prisma.supplier.update({ where: { id }, data: { isActive }, include: WITH_COUNT });
  return toSupplierDto(row);
}
