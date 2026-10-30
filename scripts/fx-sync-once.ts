import "dotenv/config";
import { prisma } from "../src/lib/db";
import { syncFxRates } from "../src/lib/fx/sync";

/**
 * One NBG rate fetch, for the first deploy (backfill) or after the scheduler was off. The app's
 * own scheduler (TNLU_FX_SYNC=1) keeps rates current afterwards; this only fills the store.
 *
 * Usage: npx tsx scripts/fx-sync-once.ts [--backfill 365] [--max 400]
 */
function flag(name: string): number | undefined {
  const i = process.argv.indexOf(`--${name}`);
  const n = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

syncFxRates({ backfillDays: flag("backfill"), maxRequests: flag("max") })
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
