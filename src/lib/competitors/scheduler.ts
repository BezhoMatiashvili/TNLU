import { prisma } from "@/lib/db";
import { ScanBusyError, executeScan, startScan } from "@/lib/competitors/scan";

/**
 * Daily competitor scan. Deliberately NOT part of the 60s sync tick (lib/sync/scheduler.ts): that
 * tick opens with the bot's reply sweep, and a multi-minute scan inside it would delay customer
 * replies. This has its own timer and its own lock (startScan).
 *
 * Opt-in per server with TNLU_COMPETITOR_AUTOSCAN=1, so only ONE machine scans: the local box and
 * the droplet both run the app against their own databases, and every scan spends facebook.com
 * requests from that machine's IP.
 */

const CHECK_EVERY_MS = 30 * 60 * 1000;
const SCAN_EVERY_MS = 24 * 60 * 60 * 1000;

const g = globalThis as unknown as { __tnluCompetitorScheduler?: boolean };

async function maybeScan() {
  const last = await prisma.competitorScanRun.findFirst({ orderBy: { startedAt: "desc" }, select: { startedAt: true } });
  if (last && Date.now() - last.startedAt.getTime() < SCAN_EVERY_MS) return;
  try {
    const runId = await startScan("scheduled");
    await executeScan(runId);
  } catch (err) {
    if (!(err instanceof ScanBusyError)) console.error("[competitors] scheduled scan failed to start:", err);
  }
}

export function startCompetitorScheduler() {
  if (process.env.TNLU_COMPETITOR_AUTOSCAN !== "1" || g.__tnluCompetitorScheduler) return;
  g.__tnluCompetitorScheduler = true;
  console.info("[competitors] daily scan enabled (TNLU_COMPETITOR_AUTOSCAN=1)");
  // First check a few minutes after boot, so a deploy restart never competes with warm-up.
  setTimeout(() => void maybeScan(), 5 * 60 * 1000);
  setInterval(() => void maybeScan(), CHECK_EVERY_MS);
}
