import { prisma } from "@/lib/db";
import { parseFaqs } from "./core/faqs";
import { CODE_RULES, OWNER_INSTRUCTIONS_RULE, type KnowledgeSnapshot, type SnapshotProduct } from "./core/prompt";

/**
 * What the bot knows right now, for the learner to compare an owner's reply with: the FAQs, the
 * owner's own prompt, the active products with their facts, and the rules written in code. Read
 * once per run, so every sitting of a run is judged against the same knowledge and the model's
 * first system block stays the same bytes (it is the cached half of the call).
 *
 * Read straight from the tables, not through lib/sales/catalog.ts: the learner needs every active
 * product whatever its stock (a lesson about a sold-out camera is still a lesson), and nothing
 * about one conversation's reservations.
 */

// parseFaqs lives in core/faqs.ts (pure); it is re-exported so that what reads the snapshot keeps one place to import it from.
export { parseFaqs };

type ProductRow = {
  sku: string;
  name: string;
  nameKa: string | null;
  aliases: string[];
  description: string | null;
  kind: string;
  salePriceGel: unknown;
  /** An offer's parts, the most valuable first. */
  bundleComponents: { product: { sku: string } }[];
};

/**
 * Catalog rows as the learner sees them. An offer counts as the product it is built around (its
 * most valuable part: the camera, not the card), and a product that is only ever a lesser part of
 * an offer is an accessory. Pure, exported for tests.
 */
export function toSnapshotProducts(rows: readonly ProductRow[]): SnapshotProduct[] {
  const heroes = new Set<string>();
  const lesserParts = new Set<string>();
  for (const row of rows) {
    const [hero, ...rest] = row.bundleComponents.map((component) => component.product.sku);
    if (hero) heroes.add(hero);
    for (const sku of rest) lesserParts.add(sku);
  }
  return rows
    .map((row) => {
      const contents = row.bundleComponents.map((component) => component.product.sku);
      const bundle = row.kind === "bundle";
      return {
        sku: row.sku,
        name: row.name,
        nameKa: row.nameKa,
        aliases: row.aliases,
        kind: bundle ? ("bundle" as const) : ("item" as const),
        priceGel: Number(row.salePriceGel),
        facts: row.description?.trim() || null,
        contents,
        family: bundle && contents[0] ? contents[0] : row.sku,
        accessory: !bundle && lesserParts.has(row.sku) && !heroes.has(row.sku),
      };
    })
    .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
}

export async function loadKnowledgeSnapshot(): Promise<KnowledgeSnapshot> {
  const [promptSetting, faqSetting, products] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: "bot_system_prompt" } }),
    prisma.appSetting.findUnique({ where: { key: "bot_faqs" } }),
    prisma.product.findMany({
      where: { isActive: true, archivedAt: null },
      select: {
        sku: true,
        name: true,
        nameKa: true,
        aliases: true,
        description: true,
        kind: true,
        salePriceGel: true,
        bundleComponents: { orderBy: { product: { salePriceGel: "desc" } }, select: { product: { select: { sku: true } } } },
      },
    }),
  ]);
  const ownerInstructions = typeof promptSetting?.value === "string" && promptSetting.value.trim() ? promptSetting.value.trim() : null;
  return {
    faqs: parseFaqs(faqSetting?.value),
    ownerInstructions,
    products: toSnapshotProducts(products),
    rules: [...CODE_RULES, ...(ownerInstructions ? [OWNER_INSTRUCTIONS_RULE] : [])],
  };
}
