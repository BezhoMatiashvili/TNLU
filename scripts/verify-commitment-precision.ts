import "dotenv/config";
import { prisma } from "../src/lib/db";
import { listActiveProducts } from "../src/lib/sales/catalog";
import { classifyCommitment } from "../src/lib/sales/commitmentCheck";

/**
 * Measure the safety net's FALSE POSITIVE rate against this business's own history.
 *
 * The commitment prompt in lib/sales/commitmentCheck.ts decides whether a conversation
 * becomes a row in customer_order — either a booked order or a lost sale. Its expensive
 * failure is saying yes to someone who never bought: that writes junk into the one table
 * the shop uses for analytics, and no amount of downstream filtering gets it back out.
 *
 * The corpus already holds the answer. conversation_analysis labelled 2,374 real
 * conversations with an outcomeTier, and "inquiry" / "no_interest" mean the customer did
 * NOT commit. Replaying the live prompt over those transcripts and counting how many come
 * back committed:true is a direct precision measurement, not an opinion.
 *
 * Usage: npx tsx scripts/verify-commitment-precision.ts [--limit=40] [--tier=inquiry]
 *
 * Note this measures precision only, on conversations the corpus says were not sales.
 * Recall — commitments the prompt misses — is what the safety net itself is the answer to.
 */
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const LIMIT = limitArg ? Number(limitArg.split("=")[1]) : 40;
const tierArg = process.argv.find((a) => a.startsWith("--tier="));
const TIERS = tierArg ? [tierArg.split("=")[1]] : ["inquiry", "no_interest"];
const CONCURRENCY = 6;

function buildTranscript(messages: { senderType: string; messageText: string | null }[]): string {
  return messages
    .filter((m) => m.messageText?.trim())
    .map((m) => `${m.senderType === "customer" ? "CUSTOMER" : "PAGE"}: ${m.messageText!.trim()}`)
    .join("\n");
}

async function main() {
  const products = await listActiveProducts();
  if (products.length === 0) throw new Error("No active products — run scripts/seed-products.ts first.");
  const skus = products.map((p) => p.sku);

  const labelled = await prisma.conversationAnalysis.findMany({
    where: { outcomeTier: { in: TIERS } },
    select: { conversationId: true, outcomeTier: true },
    orderBy: { analyzedAt: "desc" },
    take: LIMIT,
  });
  if (labelled.length === 0) throw new Error(`No conversations labelled ${TIERS.join("/")} to test against.`);

  const conversations = await prisma.conversation.findMany({
    where: { conversationId: { in: labelled.map((l) => l.conversationId) } },
    select: {
      conversationId: true,
      messages: { select: { senderType: true, messageText: true }, orderBy: { createdTime: "asc" } },
    },
  });
  const tierById = new Map(labelled.map((l) => [l.conversationId, l.outcomeTier]));

  console.log(
    `\nReplaying the live commitment prompt over ${conversations.length} conversation(s) the corpus ` +
      `labelled ${TIERS.join(" / ")} — every one of these SHOULD come back committed: false.\n`,
  );

  const falsePositives: { conversationId: string; tier: string; sku: string | null; quote: string | null; phone: string | null }[] = [];
  let checked = 0;
  let unreadable = 0;
  let index = 0;

  async function worker() {
    while (index < conversations.length) {
      const conv = conversations[index++];
      const transcript = buildTranscript(conv.messages);
      if (!transcript) {
        unreadable += 1;
        continue;
      }
      // classifyCommitment has a deadline now (CLASSIFIER_TIMEOUT_MS), so a stalled provider rejects
      // like any failed fetch. One conversation the model could not read must cost one line here,
      // not the whole measurement: without the catch the rejection ends this worker, Promise.all
      // rejects and every verdict already counted is lost.
      let verdict: Awaited<ReturnType<typeof classifyCommitment>> = null;
      try {
        verdict = await classifyCommitment(transcript, skus);
      } catch (err) {
        console.warn(`  ${conv.conversationId}: the classifier call failed (${err instanceof Error ? err.message : String(err)}); counted as unreadable`);
      }
      if (!verdict) {
        unreadable += 1;
        continue;
      }
      checked += 1;
      if (verdict.committed) {
        falsePositives.push({
          conversationId: conv.conversationId,
          tier: tierById.get(conv.conversationId) ?? "?",
          sku: verdict.sku,
          quote: verdict.evidenceQuote,
          phone: verdict.customerPhone,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  for (const fp of falsePositives) {
    console.log(`  ⚠️  ${fp.conversationId} (${fp.tier}) → committed to ${fp.sku ?? "no sku"}`);
    console.log(`      quote: ${fp.quote?.replace(/\n/g, " ").slice(0, 110) ?? "(none)"}`);
    console.log(`      phone: ${fp.phone ?? "none"}${fp.phone ? "" : "  ← would NOT become a lost sale"}`);
  }

  // Only a verdict carrying a phone number can become a lost row; the rest are stopped by
  // the gate in recordSaleIfMissed, so they cost nothing but a log line.
  const wouldWrite = falsePositives.filter((fp) => fp.phone && fp.sku);
  const rate = checked > 0 ? (falsePositives.length / checked) * 100 : 0;
  const writeRate = checked > 0 ? (wouldWrite.length / checked) * 100 : 0;

  console.log(
    `\n${falsePositives.length}/${checked} labelled non-buyers came back committed (${rate.toFixed(1)}%).` +
      `\n${wouldWrite.length}/${checked} would actually reach customer_order (${writeRate.toFixed(1)}%) — ` +
      "the rest lack a phone or a sku and are dropped." +
      (unreadable > 0 ? `\n${unreadable} conversation(s) had no readable transcript, no verdict or a failed call.` : ""),
  );
  console.log(`\n${wouldWrite.length === 0 ? "PASS" : "REVIEW"} — precision against ${checked} known non-buyers\n`);

  await prisma.$disconnect();
  process.exit(0);
}

main().catch(async (err) => {
  console.error(`\nprecision check could not run: ${err instanceof Error ? err.message : err}\n`);
  await prisma.$disconnect();
  process.exit(1);
});
