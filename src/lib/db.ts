import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";


function createClient() {
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  return new PrismaClient({
    adapter,
    // Product photo bytes are never fetched by accident: a product list that includes
    // its images must not drag bytea through the query. The two readers that need the
    // bytes select them explicitly (lib/inventory/images.ts).
    // Competitor ad thumbnails likewise: only /api/competitors/media reads them.
    omit: { productImage: { data: true, thumbData: true }, competitorAd: { thumb: true } },
  });
}

// Typed from the factory, not as a bare PrismaClient, so the global omit above is
// reflected in result types — otherwise `data`/`thumbData` would look present in
// types while being absent at runtime.
type Db = ReturnType<typeof createClient>;

const globalForPrisma = globalThis as unknown as { prisma?: Db };

export const prisma: Db = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
