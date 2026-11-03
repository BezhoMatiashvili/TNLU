// CLI entrypoint for a one-shot sync run (`npm run sync:once`), meant to be driven by
// OS cron as an alternative to the in-process scheduler. Runs page/ads/leads/
// conversations sync in sequence via runAllSyncs, logging one SyncRun row per sync type.
import "dotenv/config";
import { prisma } from "../src/lib/db";
import { runAllSyncs } from "../src/lib/sync/runAll";

const REQUIRED_ENV = [
  "META_APP_ID",
  "META_SYSTEM_USER_TOKEN",
  "META_PAGE_ID",
  "META_BUSINESS_ID",
  "META_AD_ACCOUNT_IDS",
  "META_DEDICATED_AD_ACCOUNT_ID",
] as const;

// `--full-history` re-pulls the entire available ad-insights window
// (date_preset=maximum) instead of the default rolling 30 days ending today, and
// walks every conversation in full instead of only the threads that changed — use
// this to backfill/verify complete history, e.g. after a fresh DB.
const fullHistory = process.argv.includes("--full-history");

async function main() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    console.log(
      `Not configured yet — missing: ${missing.join(", ")}.\n` +
        "Complete the Manual setup steps in README.md, fill in .env, then re-run.",
    );
    process.exit(1);
  }

  const results = await runAllSyncs(fullHistory);
  for (const r of results) {
    if (r.status === "success") {
      console.log(`[${r.type}] synced ${r.recordsSynced} records`);
    } else if (r.status === "skipped") {
      console.log(`[${r.type}] ${r.errorMessage}`);
    } else {
      console.error(`[${r.type}] failed: ${r.errorMessage}`);
    }
  }

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
