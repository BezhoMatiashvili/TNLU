import "dotenv/config";
import { prisma } from "../src/lib/db";

/** Read-only snapshot used while verifying the inventory feature. */
async function main() {
  const products = await prisma.product.findMany({
    select: { id: true, sku: true, name: true, stockQty: true, isActive: true, _count: { select: { images: true } } },
    orderBy: { name: "asc" },
  });
  for (const p of products) {
    console.log(`${p.sku.padEnd(16)} ${String(p.stockQty).padStart(4)}  ${p.isActive ? "active  " : "inactive"} photos=${p._count.images}  ${p.name}  [${p.id}]`);
  }
  const flag = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  console.log(`\n${products.length} products; bot_enabled_global = ${JSON.stringify(flag?.value ?? null)}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
