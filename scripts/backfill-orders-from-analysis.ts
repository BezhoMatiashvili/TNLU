import "dotenv/config";
import { prisma } from "../src/lib/db";

/**
 * One-off (but safely re-runnable) backfill: turn the sales the corpus already found into
 * real rows in customer_order.
 *
 * scripts/analyze-conversations.ts labelled 2,374 historical Messenger conversations, and
 * 104 of them came back "confirmed_order" — a customer who explicitly committed to buying.
 * Those sales pre-date the order system, so they live only in conversation_analysis, which
 * is an LLM's read-only opinion about a transcript and not a table anyone can total up.
 * This moves the ones that can be stated precisely into the sales table.
 *
 * WHY THIS DOES NOT GO THROUGH recordOrder. Every path through that function ends in
 * applyStockDelta, and these goods left the shelf months ago — some over a year ago.
 * Replaying them as bookings would drive a catalog that holds 0-3 units to roughly -70 and
 * write 73 lies into the stock ledger. Rows are written directly, and NO stock movement is
 * created, so Product.stockQty and SUM(stock_movement.delta) still reconcile afterwards.
 *
 * WHAT IS DELIBERATELY LOST. conversation_analysis stores hasAddress as a boolean, never
 * the address text, so deliveryAddress is null on every backfilled row even where the
 * customer gave one. The full analysis verdict is kept in rawToolCall, so nothing that was
 * recorded is thrown away — it is just not promoted to a column it cannot fill honestly.
 *
 * Usage:
 *   npx tsx scripts/backfill-orders-from-analysis.ts             # dry run, writes nothing
 *   npx tsx scripts/backfill-orders-from-analysis.ts --apply     # write the rows
 *   npx tsx scripts/backfill-orders-from-analysis.ts --undo      # remove what it wrote
 */
const APPLY = process.argv.includes("--apply");
const UNDO = process.argv.includes("--undo");
const SOURCE = "analysis-backfill";

/**
 * Only exact model names the classifier already normalised, and only where the catalog
 * holds one unambiguous match. Everything else is reported rather than guessed: an order
 * row naming the wrong camera is worse than no row, because it is indistinguishable from a
 * real one afterwards.
 *
 * Left out on purpose, though they look mappable: "4G PTZ camera" and "360-degree rotating
 * 4G camera" — the only PTZ in the catalog is solar-4g-ptz at 220 GEL, and both of those
 * were recorded at 130, which says they were probably a non-solar PTZ this shop no longer
 * lists. "4G camera" is ambiguous between 4g-ups and solar-4g; "V4" names no model here.
 */
const MODEL_TO_SKU: Record<string, string> = {
  "4G camera w/ UPS": "4g-ups",
  "Solar-panel 4G camera": "solar-4g",
  "4G camera with solar panel": "solar-4g",
  "Solar-panel 4G PTZ camera": "solar-4g-ptz",
  "WiFi indoor camera": "wifi-indoor",
  "Car dash camera / registrator": "dash-cam",
  "Car dash camera/registrator": "dash-cam",
};

/**
 * The recorded priceGel is the number the classifier saw in the chat, not a checked price:
 * the same model appears anywhere from 30 to 500 GEL, because a customer's "is it 30 lari?"
 * and a courier fee both look like prices to it. Within a quarter of what the shop charges
 * it is almost certainly the real quote — including genuine variation like 249 against a
 * 220 list price — and outside that band it is noise, so the catalog price stands in.
 */
const PRICE_TOLERANCE = 0.25;

function priceFor(analysisPrice: number | null, catalogPrice: number): { price: number; fromAnalysis: boolean } {
  if (analysisPrice == null || !Number.isFinite(analysisPrice) || analysisPrice <= 0) {
    return { price: catalogPrice, fromAnalysis: false };
  }
  const drift = Math.abs(analysisPrice - catalogPrice) / catalogPrice;
  return drift <= PRICE_TOLERANCE ? { price: analysisPrice, fromAnalysis: true } : { price: catalogPrice, fromAnalysis: false };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

async function undo() {
  const existing = await prisma.order.findMany({ where: { source: SOURCE }, select: { id: true } });
  if (existing.length === 0) {
    console.log("\nNothing to undo — no backfilled orders in the database.\n");
    return;
  }
  const ids = existing.map((o) => o.id);
  const moved = await prisma.stockMovement.count({ where: { refType: "order", refId: { in: ids } } });
  if (moved > 0) {
    throw new Error(
      `${moved} stock movement(s) reference backfilled orders — refusing to delete, since removing ` +
        "them would leave the ledger disagreeing with stockQty. Investigate first.",
    );
  }
  await prisma.order.deleteMany({ where: { id: { in: ids } } }); // items cascade
  console.log(`\nRemoved ${ids.length} backfilled order(s).\n`);
}

async function main() {
  if (UNDO) {
    await undo();
    await prisma.$disconnect();
    return;
  }

  const products = await prisma.product.findMany({
    select: { id: true, sku: true, name: true, salePriceGel: true },
  });
  const bySku = new Map(products.map((p) => [p.sku, p]));
  for (const sku of new Set(Object.values(MODEL_TO_SKU))) {
    if (!bySku.has(sku)) throw new Error(`Mapping points at sku "${sku}", which is not in the catalog.`);
  }

  const confirmed = await prisma.conversationAnalysis.findMany({
    where: { outcomeTier: "confirmed_order" },
    orderBy: { analyzedAt: "asc" },
  });

  // Conversation dates, so a sale from August 2025 is dated August 2025. Backfilled rows
  // stamped with today would land inside every trailing-window report at once and read as
  // a year of business arriving this afternoon.
  const conversations = await prisma.conversation.findMany({
    where: { conversationId: { in: confirmed.map((c) => c.conversationId) } },
    select: { conversationId: true, updatedTime: true, participantName: true },
  });
  const convById = new Map(conversations.map((c) => [c.conversationId, c]));

  // Any order at all means this conversation is already represented — a real booking the
  // bot made, or a previous run of this script. Re-running must never double the sale.
  const alreadyOrdered = new Set(
    (
      await prisma.order.findMany({
        where: { conversationId: { in: confirmed.map((c) => c.conversationId) } },
        select: { conversationId: true },
      })
    ).map((o) => o.conversationId!),
  );

  type Planned = {
    conversationId: string;
    productId: string;
    sku: string;
    name: string;
    quantity: number;
    unitPriceGel: number;
    fromAnalysis: boolean;
    when: Date;
    customerName: string | null;
    customerPhone: string | null;
    hasAddress: boolean;
    evidenceQuote: string | null;
    analysis: (typeof confirmed)[number];
  };

  const planned: Planned[] = [];
  const skipped: { conversationId: string; model: string | null; raw: string | null; why: string }[] = [];

  for (const analysis of confirmed) {
    const conversation = convById.get(analysis.conversationId);
    if (alreadyOrdered.has(analysis.conversationId)) {
      skipped.push({
        conversationId: analysis.conversationId,
        model: analysis.productModel,
        raw: analysis.productRaw,
        why: "already has an order",
      });
      continue;
    }
    if (!conversation) {
      skipped.push({
        conversationId: analysis.conversationId,
        model: analysis.productModel,
        raw: analysis.productRaw,
        why: "conversation row is gone — no date to file it under",
      });
      continue;
    }

    const sku = MODEL_TO_SKU[(analysis.productModel ?? "").trim()];
    const product = sku ? bySku.get(sku) : undefined;
    if (!product) {
      skipped.push({
        conversationId: analysis.conversationId,
        model: analysis.productModel,
        raw: analysis.productRaw,
        why: "no catalog product can be named with confidence",
      });
      continue;
    }

    const quantity = Number.isInteger(analysis.quantity) && (analysis.quantity ?? 0) > 0 ? analysis.quantity! : 1;
    const { price, fromAnalysis } = priceFor(
      analysis.priceGel == null ? null : Number(analysis.priceGel),
      Number(product.salePriceGel),
    );

    planned.push({
      conversationId: analysis.conversationId,
      productId: product.id,
      sku: product.sku,
      name: product.name,
      quantity,
      unitPriceGel: round2(price),
      fromAnalysis,
      when: conversation.updatedTime,
      // The classifier reads a Messenger customer's name back as null (it lives in thread
      // metadata, not in anything they type), so the thread's own participantName is the
      // better answer where the verdict has none.
      customerName: analysis.customerName ?? conversation.participantName ?? null,
      customerPhone: analysis.customerPhone,
      hasAddress: analysis.hasAddress,
      evidenceQuote: analysis.evidenceQuote,
      analysis,
    });
  }

  const value = planned.reduce((sum, p) => sum + p.unitPriceGel * p.quantity, 0);
  const units = planned.reduce((sum, p) => sum + p.quantity, 0);
  const bySkuCount = new Map<string, { units: number; gel: number; rows: number }>();
  for (const p of planned) {
    const entry = bySkuCount.get(p.sku) ?? { units: 0, gel: 0, rows: 0 };
    entry.units += p.quantity;
    entry.gel += p.unitPriceGel * p.quantity;
    entry.rows += 1;
    bySkuCount.set(p.sku, entry);
  }

  console.log(`\n${APPLY ? "Backfilling" : "DRY RUN — would backfill"} from ${confirmed.length} confirmed_order analyses\n`);
  console.log(`  will write : ${planned.length} order(s), ${units} unit(s), ${round2(value)} GEL`);
  console.log(`  will skip  : ${skipped.length}`);
  console.log(
    `  prices     : ${planned.filter((p) => p.fromAnalysis).length} from the transcript, ` +
      `${planned.filter((p) => !p.fromAnalysis).length} fell back to the catalog price`,
  );
  const dates = planned.map((p) => p.when.getTime());
  if (dates.length > 0) {
    console.log(
      `  dated      : ${new Date(Math.min(...dates)).toISOString().slice(0, 10)} → ` +
        `${new Date(Math.max(...dates)).toISOString().slice(0, 10)} (the conversations' own dates)`,
    );
  }

  console.log("\n  by product:");
  for (const [sku, entry] of [...bySkuCount.entries()].sort((a, b) => b[1].rows - a[1].rows)) {
    console.log(`    ${sku.padEnd(14)} ${String(entry.rows).padStart(3)} order(s)  ${String(entry.units).padStart(3)} unit(s)  ${round2(entry.gel)} GEL`);
  }

  const skipReasons = new Map<string, number>();
  for (const s of skipped) skipReasons.set(s.why, (skipReasons.get(s.why) ?? 0) + 1);
  console.log("\n  skipped, by reason:");
  for (const [why, count] of skipReasons) console.log(`    ${String(count).padStart(3)}  ${why}`);

  console.log("\n  every skipped conversation, so none of it is lost:");
  for (const s of skipped) {
    console.log(
      `    ${s.conversationId.padEnd(22)} ${(s.model ?? "no model").padEnd(30)} ${s.why}` +
        (s.raw ? `\n      customer said: ${s.raw.replace(/\n/g, " ").slice(0, 90)}` : ""),
    );
  }

  if (!APPLY) {
    console.log("\nNothing was written. Re-run with --apply to write these rows.\n");
    await prisma.$disconnect();
    return;
  }

  const stockBefore = await prisma.product.findMany({ select: { sku: true, stockQty: true } });
  const movementsBefore = await prisma.stockMovement.count();

  await prisma.$transaction(
    async (tx) => {
      for (const p of planned) {
        const order = await tx.order.create({
          data: {
            conversationId: p.conversationId,
            channel: "messenger",
            source: SOURCE,
            // The shop's own reading: these are concluded sales from before the order
            // system existed, not orders anyone is still waiting on. "delivered" is what
            // makes them count as sales, which is the point of moving them here — but it
            // is the operator's judgement, not something the transcript proves, so notes
            // and source say so on every row.
            status: "delivered",
            customerName: p.customerName,
            customerPhone: p.customerPhone,
            deliveryAddress: null,
            evidenceQuote: p.evidenceQuote,
            notes:
              `Backfilled from conversation_analysis (${p.analysis.modelUsed}). The customer committed ` +
              `in chat; delivery and payment are assumed, not recorded. Price ` +
              `${p.fromAnalysis ? "as quoted in the transcript" : "taken from the catalog — the transcript's figure was out of range"}. ` +
              `${p.hasAddress ? "An address was given in the chat but the analysis kept only a yes/no, so it is not stored here." : "No address was given."}`,
            rawToolCall: p.analysis.rawVerdict as never,
            totalGel: round2(p.unitPriceGel * p.quantity),
            createdAt: p.when,
            deliveredAt: p.when,
          },
        });
        await tx.orderItem.create({
          data: {
            orderId: order.id,
            productId: p.productId,
            quantity: p.quantity,
            unitPriceGel: p.unitPriceGel,
          },
        });
      }
    },
    { timeout: 120_000 },
  );

  // The one invariant this script could break is the one it must not: no stock moved.
  const stockAfter = await prisma.product.findMany({ select: { sku: true, stockQty: true } });
  const movementsAfter = await prisma.stockMovement.count();
  const beforeBySku = new Map(stockBefore.map((p) => [p.sku, p.stockQty]));
  const drifted = stockAfter.filter((p) => beforeBySku.get(p.sku) !== p.stockQty);

  console.log(`\nWrote ${planned.length} order(s).`);
  console.log(
    drifted.length === 0 && movementsAfter === movementsBefore
      ? `Stock untouched: ${stockAfter.length} product(s) unchanged, ${movementsAfter} ledger row(s) unchanged.`
      : `WARNING: stock changed — ${drifted.map((p) => p.sku).join(", ")}, ledger ${movementsBefore} -> ${movementsAfter}`,
  );
  console.log("\nUndo with: npx tsx scripts/backfill-orders-from-analysis.ts --undo\n");

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(`\nbackfill failed: ${err instanceof Error ? err.message : err}\n`);
  await prisma.$disconnect();
  process.exit(1);
});
