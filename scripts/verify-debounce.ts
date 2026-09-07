import "dotenv/config";
import { prisma } from "../src/lib/db";
import {
  LEASE_MS,
  MAX_WAIT_MS,
  QUIET_WINDOW_MS,
  claimReadyBurst,
} from "../src/lib/bot/replyQueue";

/**
 * The claim half of the burst reply path, checked against a real Postgres.
 *
 * claimReadyBurst is deliberately the seam: it decides and claims, then returns without
 * sending anything, so the properties that actually matter — one claim per burst, one turn
 * per conversation, the whole burst resolved together — are provable with no OpenRouter call,
 * no Meta call, and no model in the loop. The concurrency case in particular cannot be
 * checked any other way: it is two transactions racing for the same conversation.
 *
 * Two safety rules this script follows, both learned the hard way:
 *  - it NEVER writes bot_enabled_global. Flipping that arms the live poller against real
 *    customer threads. It passes { skipGlobalFlag: true } instead, which is in-process only
 *    and unreachable over HTTP.
 *  - it operates on one throwaway conversation with a synthetic page id and PSID, never a
 *    real thread, and deletes it afterwards unless --keep is passed.
 *
 * Time is data here, not sleep(): messages are inserted with backdated createdTime, so the
 * whole suite runs in well under a second.
 *
 * Usage: npm run verify:debounce
 */

const PREFIX = "verify-debounce";
const CONVERSATION_ID = `${PREFIX}-conv`;
const PAGE_ID = `${PREFIX}-page`;
const PSID = `${PREFIX}-psid`;
const KEEP = process.argv.includes("--keep");

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail: string) {
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${label} — ${detail}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${label} — ${detail}`);
  }
}

type Seed = { id: string; sender: string; text: string | null; secondsAgo: number };

async function reset(seeds: Seed[]) {
  await prisma.botReplyAttempt.deleteMany({ where: { conversationId: CONVERSATION_ID } });
  await prisma.message.deleteMany({ where: { conversationId: CONVERSATION_ID } });
  const now = Date.now();
  for (const seed of seeds) {
    await prisma.message.create({
      data: {
        messageId: `${PREFIX}-${seed.id}`,
        conversationId: CONVERSATION_ID,
        senderType: seed.sender,
        messageText: seed.text,
        createdTime: new Date(now - seed.secondsAgo * 1000),
        rawJson: {},
      },
    });
  }
}

/** The screenshot burst: "and" / "when" / "will they bring it", typed one word at a time. */
const WORD_BY_WORD: Seed[] = [
  { id: "a", sender: "customer", text: "და", secondsAgo: 3 },
  { id: "b", sender: "customer", text: "როდის", secondsAgo: 2 },
  { id: "c", sender: "customer", text: "მომიტანენ", secondsAgo: 1 },
];

function quiet(seeds: Seed[]): Seed[] {
  // Push the same burst far enough into the past that the quiet window has elapsed.
  const shift = QUIET_WINDOW_MS / 1000 + 2;
  return seeds.map((seed) => ({ ...seed, secondsAgo: seed.secondsAgo + shift }));
}

async function main() {
  await prisma.conversation.upsert({
    where: { conversationId: CONVERSATION_ID },
    create: {
      conversationId: CONVERSATION_ID,
      pageId: PAGE_ID,
      platform: "facebook",
      participantPsid: PSID,
      participantName: "verify-debounce",
      updatedTime: new Date(),
      botEnabled: true,
      rawJson: {},
    },
    update: { botEnabled: true, participantPsid: PSID, platform: "facebook" },
  });

  console.log("\nQuiet window");
  {
    await reset(WORD_BY_WORD);
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "a customer who is still typing is not answered yet",
      outcome.kind === "wait",
      `got ${outcome.kind} — this is the bug from the screenshots: three replies to three words`,
    );
  }
  {
    await reset(quiet(WORD_BY_WORD));
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    const claimed = outcome.kind === "claimed" ? outcome.burst : null;
    check(
      "once they stop, the whole burst is claimed at once",
      claimed?.messageIds.length === 3,
      `claimed ${claimed?.messageIds.length ?? 0} message(s)`,
    );
    check(
      "the model is asked the combined question",
      claimed?.text === "და\nროდის\nმომიტანენ",
      JSON.stringify(claimed?.text ?? null),
    );
    const attempts = await prisma.botReplyAttempt.count({ where: { conversationId: CONVERSATION_ID } });
    check("every message in the burst is claimed", attempts === 3, `${attempts} attempt rows`);
  }

  console.log("\nHard cap");
  {
    await reset([
      { id: "a", sender: "customer", text: "პირველი", secondsAgo: MAX_WAIT_MS / 1000 + 5 },
      { id: "b", sender: "customer", text: "ისევ ვწერ", secondsAgo: 0 },
    ]);
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "a customer who never stops typing is still answered",
      outcome.kind === "claimed",
      `hard cap ${MAX_WAIT_MS}ms from the first message; got ${outcome.kind}`,
    );
  }

  console.log("\nConcurrency — the race that caused the duplicate replies");
  {
    await reset(quiet(WORD_BY_WORD));
    const [first, second] = await Promise.all([
      claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true }),
      claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true }),
    ]);
    const claims = [first, second].filter((o) => o.kind === "claimed").length;
    check(
      "two simultaneous claims produce exactly one reply",
      claims === 1,
      `${claims} claimed — the webhook and the sweeper can fire together`,
    );
    const attempts = await prisma.botReplyAttempt.count({ where: { conversationId: CONVERSATION_ID } });
    check("no partial or duplicate claim survives the race", attempts === 3, `${attempts} attempt rows`);
  }

  console.log("\nLease — one turn per conversation at a time");
  {
    await reset(quiet(WORD_BY_WORD));
    const claimed = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    // A new message lands while that turn is still running.
    await prisma.message.create({
      data: {
        messageId: `${PREFIX}-d`,
        conversationId: CONVERSATION_ID,
        senderType: "customer",
        messageText: "კიდევ ერთი",
        createdTime: new Date(Date.now() - (QUIET_WINDOW_MS + 2_000)),
        rawJson: {},
      },
    });
    const during = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "a message arriving mid-turn does not start a second turn",
      claimed.kind === "claimed" && during.kind === "wait",
      `got ${during.kind} while a turn holds the lease`,
    );

    // Now age the lease out, as a process killed mid-turn would leave it.
    await prisma.botReplyAttempt.updateMany({
      where: { conversationId: CONVERSATION_ID, status: "pending" },
      data: { createdAt: new Date(Date.now() - LEASE_MS - 5_000) },
    });
    const after = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "an expired lease releases the conversation",
      after.kind === "claimed",
      `a crashed turn must not block the customer forever; got ${after.kind}`,
    );
  }

  console.log("\nBurst boundaries");
  {
    await reset([
      { id: "a", sender: "customer", text: "ძველი კითხვა", secondsAgo: 40 },
      { id: "b", sender: "page_human", text: "დღესვე მოგიტანთ", secondsAgo: 30 },
    ]);
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "a colleague's reply during the window silences the bot",
      outcome.kind === "none",
      `got ${outcome.kind} — a human already answered`,
    );
  }
  {
    await reset([
      { id: "a", sender: "customer", text: "მაინტერესებს კამერა", secondsAgo: 20 },
      { id: "b", sender: "customer", text: "", secondsAgo: 0 },
    ]);
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "an attachment-only message still lets the earlier text be answered",
      outcome.kind === "claimed",
      `a blank row must not reset the window; got ${outcome.kind}`,
    );
  }

  console.log("\nKill switch");
  {
    await reset(quiet(WORD_BY_WORD));
    await prisma.conversation.update({
      where: { conversationId: CONVERSATION_ID },
      data: { botEnabled: false },
    });
    const outcome = await claimReadyBurst(CONVERSATION_ID, { skipGlobalFlag: true });
    check(
      "turning the bot off mid-window stops the reply",
      outcome.kind === "none",
      "the toggle is re-read inside the lock, after the wait",
    );
    await prisma.conversation.update({
      where: { conversationId: CONVERSATION_ID },
      data: { botEnabled: true },
    });
  }

  if (!KEEP) {
    await prisma.botReplyAttempt.deleteMany({ where: { conversationId: CONVERSATION_ID } });
    await prisma.message.deleteMany({ where: { conversationId: CONVERSATION_ID } });
    await prisma.conversation.delete({ where: { conversationId: CONVERSATION_ID } }).catch(() => {});
  } else {
    console.log(`\n(--keep) left conversation ${CONVERSATION_ID} in place`);
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
