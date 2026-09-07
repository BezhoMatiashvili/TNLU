import { prisma } from "@/lib/db";
import { syncPage } from "./pageSync";
import { syncAds } from "./adsSync";
import { syncLeads } from "./leadsSync";
import { syncConversations } from "./conversationsSync";
import { syncComments } from "./commentsSync";
import { processNewComments } from "@/lib/bot/processInbox";
import { sweepPendingReplies } from "@/lib/bot/replyQueue";

export type SyncJobResult = {
  type: string;
  status: "success" | "error";
  recordsSynced: number;
  errorMessage?: string;
};

type SyncJob = { type: string; run: () => Promise<{ recordsSynced: number }> };

function buildSyncJobs(fullHistory: boolean): SyncJob[] {
  return [
    { type: "page", run: syncPage },
    { type: "ads", run: () => syncAds(fullHistory ? "maximum" : undefined) },
    { type: "leads", run: syncLeads },
    { type: "conversations", run: syncConversations },
    { type: "comments", run: syncComments },
  ];
}

async function runJob(job: SyncJob): Promise<SyncJobResult> {
  const syncRun = await prisma.syncRun.create({
    data: { syncType: job.type, status: "running" },
  });

  try {
    const { recordsSynced } = await job.run();
    await prisma.syncRun.update({
      where: { id: syncRun.id },
      data: { status: "success", finishedAt: new Date(), recordsSynced },
    });
    return { type: job.type, status: "success", recordsSynced };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.syncRun.update({
      where: { id: syncRun.id },
      data: { status: "error", finishedAt: new Date(), errorMessage: message },
    });
    return { type: job.type, status: "error", recordsSynced: 0, errorMessage: message };
  }
}

/**
 * Runs page/ads/leads/conversations/comments sync in sequence, logging one SyncRun
 * row per type. Shared by the CLI (`scripts/sync-once.ts`) and the dashboard's
 * "Sync Now" button (`/api/sync/run`) so both go through the exact same job
 * sequence and bookkeeping.
 *
 * After a successful conversations/comments sync, the bot auto-replies to any new
 * customer message/comment it hasn't attempted yet (see lib/bot/processInbox.ts).
 * A bot-processing failure is swallowed here — it must never fail the sync run
 * itself, since sync bookkeeping (SyncRun rows) reflects data ingestion, not
 * whether the bot managed to reply.
 */
export async function runAllSyncs(fullHistory = false): Promise<SyncJobResult[]> {
  const results: SyncJobResult[] = [];
  for (const job of buildSyncJobs(fullHistory)) {
    const result = await runJob(job);
    results.push(result);

    if (result.status === "success" && result.type === "conversations") {
      await sweepPendingReplies().catch((err) => console.error("[bot] sweepPendingReplies failed:", err));
    }
    if (result.status === "success" && result.type === "comments") {
      await processNewComments().catch((err) => console.error("[bot] processNewComments failed:", err));
    }
  }
  return results;
}
