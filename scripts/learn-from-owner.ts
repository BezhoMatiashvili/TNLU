import "dotenv/config";
import { prisma } from "../src/lib/db";
import { DAILY_CAP_USD, LEARNING_EFFORT, LEARNING_MODEL, learningProvider, openRouterModel } from "../src/lib/botLearning/model";
import { LEARNING_FLOOR, learnFromOwnerReplies, type RunResult, type SittingReport } from "../src/lib/botLearning/run";
import { LIMIT_PER_RUN } from "../src/lib/botLearning/scheduler";
import { autoApplyAllowed, readBotLearningToggle } from "../src/lib/botLearning/toggle";

/**
 * Examines the owner's hand-typed Messenger replies by hand (src/lib/botLearning/run.ts): the same
 * run the scheduler makes every 15 minutes, for a first look before the job is switched on and for
 * draining a backlog.
 *
 *   npx tsx scripts/learn-from-owner.ts --dry-run            list the sittings that are due and exactly
 *                                                            what would be sent: no model call, nothing written
 *   npx tsx scripts/learn-from-owner.ts [--limit=N]          examine up to N sittings (default 8), oldest first
 *   npx tsx scripts/learn-from-owner.ts --since=2026-11-01   only replies from that day on (UTC; a time
 *                                                            may follow: 2026-11-01T09:00)
 *
 * Nothing before 25 Oct 2026 is ever examined, whatever --since says. A manual tool: it runs whether
 * the owner's switch is on or off, and says which it is. A card goes live by itself only when both
 * of the owner's switches are on, exactly as in a scheduled run; otherwise every card waits for him.
 */

type Args = { dryRun: boolean; since: Date | null; limit: number };

const USAGE = "usage: learn-from-owner.ts [--dry-run] [--since=YYYY-MM-DD[THH:MM]] [--limit=N]";

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, since: null, limit: LIMIT_PER_RUN };
  for (const arg of argv) {
    const [flag, value] = arg.split("=", 2) as [string, string | undefined];
    if (flag === "--dry-run" && value === undefined) args.dryRun = true;
    else if (flag === "--limit" && value !== undefined && /^\d+$/.test(value) && Number(value) > 0) args.limit = Number(value);
    else if (flag === "--since" && value !== undefined && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(value)) {
      const at = new Date(value.includes("T") ? `${value}Z` : `${value}T00:00:00Z`);
      if (Number.isNaN(at.getTime())) throw new Error(`Bad date ${JSON.stringify(value)}.\n${USAGE}`);
      args.since = at;
    } else throw new Error(`Bad argument ${JSON.stringify(arg)}.\n${USAGE}`);
  }
  return args;
}

const usd = (n: number) => `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 4 : 2)}`;

function printExcerpt(sitting: SittingReport) {
  console.log(`\n  ${sitting.conversationId} — ${sitting.turnAt.toISOString()} — ${sitting.ownerMessageIds.length} owner line(s)`);
  // The excerpt is masked already: this is what would leave for the model, letter for letter.
  for (const line of sitting.window.lines) console.log(`    ${line.target ? "*" : " "}[${line.n}] ${line.who}: ${line.text}`);
  if (sitting.window.productsNamed.length > 0) console.log(`    products named: ${sitting.window.productsNamed.join(", ")}`);
}

function printSitting(sitting: SittingReport) {
  console.log(`\n  ${sitting.conversationId} — ${sitting.turnAt.toISOString()} — ${sitting.outcome}${sitting.error ? `: ${sitting.error}` : ""} (${usd(sitting.costUsd)})`);
  let made = 0;
  for (const decision of sitting.decisions) {
    if (decision.action === "create") {
      const id = sitting.lessonIds[made++];
      const live = id !== undefined && sitting.activated.includes(id) ? " — APPLIED AUTOMATICALLY" : "";
      console.log(`    card [${decision.lane}]${live} ${decision.lesson.sku ?? "whole shop"}: ${decision.lesson.question} → ${decision.lesson.answer}`);
      if (decision.risks.length > 0) console.log(`      waits because: ${decision.risks.join(", ")}`);
      for (const conflict of decision.lesson.conflicts) console.log(`      contradicts ${conflict.with} ${conflict.ref}: ${conflict.why}`);
      console.log(`      owner: ${decision.lesson.ownerQuote}`);
    } else if (decision.action === "repeat") {
      console.log(`    said before (lesson ${decision.lessonId.slice(0, 8)}): ${decision.ownerQuote}`);
    } else if (decision.action === "known") {
      console.log(`    already known (${decision.where}${decision.ref ? ` ${decision.ref}` : ""}): ${decision.ownerQuote}`);
    } else {
      console.log(`    not a lesson (${decision.reason}${decision.detail ? `: ${decision.detail}` : ""}): ${decision.ownerQuote}`);
    }
  }
}

function printRun(result: RunResult) {
  if (result.busySince) {
    console.log(`Skipped: ${result.stopReason}. Try again when it has finished.`);
    return;
  }
  console.log(
    `Examined ${result.examined} of ${result.candidates} due sitting(s) for ${usd(result.costUsd)}: ${result.lessons} new card(s), ` +
      `${result.activated} applied automatically, ${result.repeats} said before, ${result.known} already known, ${result.ignored} not lessons, ${result.failed} failed.`,
  );
  for (const sitting of result.sittings) printSitting(sitting);
  console.log(`\nStill due: ${result.remaining} sitting(s); ${result.waiting} more are younger than 20 minutes.`);
  if (result.stopReason) console.log(`Stopped: ${result.stopReason}`);
  if (result.error) console.log(`Run failed: ${result.error}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const toggle = await readBotLearningToggle();
  const by = toggle.changedBy ? ` by ${toggle.changedBy}${toggle.changedAt ? ` at ${toggle.changedAt}` : ""}` : " (never set)";
  console.log(`Learning from the owner's replies is switched ${toggle.enabled ? "on" : "off"}${by}; this script runs either way.`);
  console.log(
    `Automatic lessons: ${autoApplyAllowed(toggle) ? "ON: a card nothing risky was found in goes live after a second check, when the owner's reply is under 3 days old (an older one waits, with a note)" : "off: every card waits for the owner"}.`,
  );
  if (args.since && args.since.getTime() < LEARNING_FLOOR.getTime()) {
    console.log(`--since is before ${LEARNING_FLOOR.toISOString().slice(0, 10)}: nothing earlier than that day is ever examined.`);
  }

  if (args.dryRun) {
    const result = await learnFromOwnerReplies({ limit: args.limit, noModel: true, ...(args.since ? { since: args.since } : {}) });
    console.log(`Dry run (no model call, nothing written): ${result.candidates} sitting(s) due, ${result.waiting} younger than 20 minutes; showing ${result.sittings.length}.`);
    for (const sitting of result.sittings) printExcerpt(sitting);
    return;
  }

  const provider = learningProvider();
  console.log(
    `Model: ${provider === "anthropic" ? LEARNING_MODEL() : openRouterModel()} through ${provider}, effort ${LEARNING_EFFORT()}; daily cap ${usd(DAILY_CAP_USD())}.`,
  );
  printRun(await learnFromOwnerReplies({ limit: args.limit, ...(args.since ? { since: args.since } : {}) }));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
