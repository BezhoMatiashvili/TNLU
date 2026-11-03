import "dotenv/config";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/db";
import { CHAT_LABELS_SYNC_TYPE, labelChats, runLogOf, type LabelRunResult, type LabelSource } from "../src/lib/chatLabels/label";
import { readChatLabelsToggle } from "../src/lib/chatLabels/toggle";
import { TRANSCRIPT_BUDGET_TOKENS } from "../src/lib/chatLabels/transcript";
import { MIN_CREDIT_USD, remainingCredit } from "../src/lib/competitors/models";

/**
 * Labels Messenger chats with Jev (lib/chatLabels/label.ts): the history backfill, and checks.
 *
 *   npx tsx scripts/label-conversations.ts --dry-run       counts and a token estimate: no Jev call,
 *                                                          no balance read, nothing written
 *   npx tsx scripts/label-conversations.ts --calibrate     label the 10 newest due chats, print the
 *                                                          cost per chat and project the rest
 *   npx tsx scripts/label-conversations.ts [--limit=N]     label what is due, newest first
 *
 *   --margin=USD   stop below the credit floor (COMPETITOR_MIN_CREDIT_USD, default $2) + this
 *                  (default 1): the customer bot runs on the same OpenRouter balance
 *   --source=backfill|auto   what the labels record as their source (default backfill)
 *
 * A manual tool: it runs whether the owner's switch for the automatic labels (set_chat_labeling)
 * is on or off, and says which it is. At the end: what is still due and the top-up that would
 * label it all.
 */

type Args = { dryRun: boolean; calibrate: boolean; limit: number | null; margin: number; source: LabelSource };

const CALIBRATION_CHATS = 10;
const USAGE = "usage: label-conversations.ts [--dry-run | --calibrate] [--limit=N] [--margin=USD] [--source=backfill|auto]";

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, calibrate: false, limit: null, margin: 1, source: "backfill" };
  for (const arg of argv) {
    const [flag, value] = arg.split("=", 2) as [string, string | undefined];
    if (flag === "--dry-run" && value === undefined) args.dryRun = true;
    else if (flag === "--calibrate" && value === undefined) args.calibrate = true;
    else if (flag === "--limit" && value !== undefined && /^\d+$/.test(value) && Number(value) > 0) args.limit = Number(value);
    else if (flag === "--margin" && value !== undefined && /^\d+(\.\d+)?$/.test(value)) args.margin = Number(value);
    else if (flag === "--source" && (value === "backfill" || value === "auto")) args.source = value;
    else throw new Error(`Bad argument ${JSON.stringify(arg)}.\n${USAGE}`);
  }
  if (args.dryRun && args.calibrate) throw new Error(`--dry-run and --calibrate are exclusive.\n${USAGE}`);
  return args;
}

const usd = (n: number) => `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 6 : 2)}`;
const int = (n: number) => n.toLocaleString("en-US");

/** A dry run must not be able to spend, whatever label.ts does with what it is handed. */
const refuse = () => Promise.reject(new Error("dry run: no model call and no balance read"));

async function dryRun(limit: number, source: LabelSource): Promise<LabelRunResult> {
  return labelChats({ limit, source, dryRun: true, decideImpl: refuse, creditImpl: refuse });
}

function printDryRun(r: LabelRunResult) {
  const e = r.estimate!;
  console.log("Chat labels: dry run (no Jev call, no balance read, nothing written)");
  console.log(`  Test chats left out:                ${int(r.excluded.testChats)}`);
  console.log(`  Not finished (a message < 24 h ago): ${int(r.excluded.notFinished)}`);
  console.log(`  Labelled and up to date:             ${int(r.excluded.upToDate)}`);
  console.log(`  Due a label:                         ${int(r.candidates)} (${int(r.candidates - r.relabels)} new, ${int(r.relabels)} relabel)`);
  console.log(`    taken by this run (--limit):       ${int(r.attempted)}`);
  console.log(`    no customer text ("other", free):  ${int(r.otherNoText)}`);
  console.log(`    need a Jev call:                   ${int(e.jevCalls)}, ${int(e.clipped)} clipped to ${int(TRANSCRIPT_BUDGET_TOKENS)} tokens`);
  console.log(`  Labels whose orders changed (no Jev): ${int(r.factsOnly)}`);
  const avg = e.jevCalls ? Math.round(e.stateTokens / e.jevCalls) : 0;
  console.log(
    `  Estimated input tokens: ${int(e.totalTokens)} = transcripts ${int(e.stateTokens)} (avg ${int(avg)}, max ${int(e.maxStateTokens)}) ` +
      `+ questions ${int(e.questionTokensPerCall)} × ${int(e.jevCalls)}`,
  );
}

/** The average cost of the Jev labels already stored, for a projection without spending. */
async function storedCost(): Promise<{ chats: number; avgUsd: number | null }> {
  const agg = await prisma.conversationLabel.aggregate({
    where: { model: { not: null }, costUsd: { not: null } },
    _avg: { costUsd: true },
    _count: { _all: true },
  });
  const avg = agg._avg.costUsd;
  return { chats: agg._count._all, avgUsd: avg === null ? null : Number(avg) };
}

/** What finishing would cost, and the top-up that leaves the floor + margin untouched. */
function printProjection(opts: { jevCalls: number; totalTokens: number; perChat: number | null; perToken: number | null; credit: number | null; margin: number }) {
  const { jevCalls, totalTokens, perChat, perToken, credit, margin } = opts;
  if (jevCalls === 0) {
    console.log("  Nothing left that needs Jev.");
    return;
  }
  if (perChat === null) {
    console.log(`  ${int(jevCalls)} Jev calls left; no cost known yet: run --calibrate to price them.`);
    return;
  }
  const byChat = jevCalls * perChat;
  const byToken = perToken !== null ? totalTokens * perToken : null;
  const need = Math.max(byChat, byToken ?? 0);
  console.log(
    `  Projection for ${int(jevCalls)} Jev calls: ${usd(byChat)} at ${usd(perChat)} a chat` +
      (byToken !== null ? `, ${usd(byToken)} by tokens (${usd(perToken! * 1000)} per 1k)` : ""),
  );
  const floor = MIN_CREDIT_USD() + margin;
  if (credit === null) {
    console.log(`  OpenRouter balance unreadable: top-up unknown (needs ~${usd(need)} above the ${usd(floor)} floor + margin).`);
    return;
  }
  const spendable = Math.max(0, credit - floor);
  const topUp = Math.max(0, need - spendable);
  console.log(
    `  OpenRouter balance ${usd(credit)}; floor ${usd(MIN_CREDIT_USD())} + margin ${usd(margin)} → ${usd(spendable)} spendable → ` +
      (topUp > 0 ? `top up about ${usd(Math.ceil(topUp * 100) / 100)} to finish.` : "no top-up needed."),
  );
}

function printRun(r: LabelRunResult, title: string) {
  console.log(title);
  if (r.busySince) {
    console.log(`  Skipped: ${r.stopReason}. Try again when it has finished.`);
    return;
  }
  console.log(
    `  Labelled by Jev: ${int(r.labeled)} for ${usd(r.costUsd)}` +
      (r.avgCostUsd !== null ? ` (${usd(r.avgCostUsd)} a chat)` : "") +
      `; "other" without customer text: ${int(r.otherNoText)}; from changed orders: ${int(r.factsOnly)}; failed: ${int(r.failed)}`,
  );
  for (const err of r.errors) console.log(`    error: ${err}`);
  if (r.stopReason) console.log(`  Stopped: ${r.stopReason}`);
  if (r.error) console.log(`  Run failed: ${r.error}`);
  console.log(`  Still due: ${int(r.remaining)} chats`);
}

/** This script's run, as far as it got: what an interrupt closes. */
type RunInProgress = { syncRunId: string | null; progress: LabelRunResult | null };

/**
 * Ctrl-C (or a kill) mid-backfill: close this run's SyncRun, or the scheduler would take it for a
 * run in flight and wait up to an hour (label.ts RUN_IN_FLIGHT_MS). Only its own row, by id: a
 * scheduler run may have started meanwhile. Before the row's id is known, the rows started since
 * this script began (its own, unless a scheduler run started in the same instant). The counts so
 * far go in rawLog; labels already written stay. A SIGKILL can't be caught: the row then waits
 * for the hour, or for the app's next restart (scheduler.ts closes rows older than its boot).
 */
function closeRunOnInterrupt(since: Date): RunInProgress {
  const run: RunInProgress = { syncRunId: null, progress: null };
  const close = async (signal: string, exitCode: number) => {
    await prisma.syncRun
      .updateMany({
        where: run.syncRunId
          ? { id: run.syncRunId, status: "running" }
          : { syncType: CHAT_LABELS_SYNC_TYPE, status: "running", startedAt: { gte: since } },
        data: {
          status: "error",
          finishedAt: new Date(),
          errorMessage: `interrupted (${signal})`,
          ...(run.progress ? { rawLog: runLogOf(run.progress) as unknown as Prisma.InputJsonValue } : {}),
        },
      })
      .catch(() => undefined);
    console.log(`\nInterrupted (${signal}): the run is closed; labels written so far are kept.`);
    process.exit(exitCode);
  };
  process.once("SIGINT", () => void close("SIGINT", 130));
  process.once("SIGTERM", () => void close("SIGTERM", 143));
  return run;
}

async function printSwitch() {
  const toggle = await readChatLabelsToggle();
  const by = toggle.changedBy ? ` by ${toggle.changedBy}${toggle.changedAt ? ` at ${toggle.changedAt}` : ""}` : " (never set)";
  console.log(`Automatic labelling (the scheduler) is switched ${toggle.enabled ? "on" : "off"}${by}; this script runs either way.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await printSwitch();

  if (args.dryRun) {
    const r = await dryRun(args.limit ?? Number.POSITIVE_INFINITY, args.source);
    printDryRun(r);
    const past = await storedCost();
    console.log(past.avgUsd !== null ? `  Stored Jev labels: ${int(past.chats)}, ${usd(past.avgUsd)} a chat on average.` : "  No stored Jev label has a cost yet.");
    printProjection({ jevCalls: r.estimate!.jevCalls, totalTokens: r.estimate!.totalTokens, perChat: past.avgUsd, perToken: null, credit: null, margin: args.margin });
    return;
  }

  const limit = args.calibrate ? CALIBRATION_CHATS : (args.limit ?? Number.POSITIVE_INFINITY);
  const inProgress = closeRunOnInterrupt(new Date());
  const run = await labelChats({
    limit,
    source: args.source,
    minCreditMarginUsd: args.margin,
    onRunStarted: (id) => {
      inProgress.syncRunId = id;
    },
    onProgress: (p) => {
      inProgress.progress = p;
      if (!args.calibrate) {
        console.log(`  … ${int(p.labeled)} labelled (${usd(p.costUsd)}), ${int(p.otherNoText)} other, ${int(p.failed)} failed, ${int(p.remaining)} due`);
      }
    },
  });
  printRun(run, args.calibrate ? `Calibration: the ${CALIBRATION_CHATS} newest due chats` : "Chat labels");
  if (run.busySince) return;

  // What is left, priced from this run: a second, read-only pass counts the Jev calls still needed.
  const left = await dryRun(Number.POSITIVE_INFINITY, args.source);
  const perToken = run.pricedTokens > 0 && run.costUsd > 0 ? run.costUsd / run.pricedTokens : null;
  const credit = await remainingCredit({ fresh: true });
  // Jev reports each call's cost; the balance read before the last batch and now is the cross-check.
  if (args.calibrate && run.creditUsd !== null && credit !== null) {
    console.log(`  Balance before ${usd(run.creditUsd)} → now ${usd(credit)} (OpenRouter's figure can lag a minute)`);
  }
  console.log(`Left: ${int(left.candidates)} due chats, ${int(left.otherNoText)} without customer text, ${int(left.estimate!.jevCalls)} need Jev (~${int(left.estimate!.totalTokens)} tokens)`);
  printProjection({
    jevCalls: left.estimate!.jevCalls,
    totalTokens: left.estimate!.totalTokens,
    perChat: run.avgCostUsd ?? (await storedCost()).avgUsd,
    perToken,
    credit,
    margin: args.margin,
  });
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
