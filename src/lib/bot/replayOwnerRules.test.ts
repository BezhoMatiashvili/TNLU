import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { BurstOutcome, ReplayAttempt, ReplayConversation, ReplayFns, ReplayMessage } from "../../../scripts/replay-owner-rules";

// scripts/replay-owner-rules.ts is the read-only replay the release was checked with: what would the bot have
// done over real history under the owner rules? It runs the app's own pure functions, so it can only report what
// production does if it asks the same question at the same places. CLAIM-1 of the review of 7 Nov changed the
// question: an owner row that Graph stamps in whole seconds counts from the START of its second, and a customer
// message that crossed it inside that second is still owed an answer (pageRows.ownerAnswersCustomer). The replay
// used to read the same row as the END of its second and reported "left to the owner" for exactly those messages.
//
// The script is imported as a module (REPLAY_OWNER_RULES_IMPORT_ONLY=1): no database, no network, main() never runs.
// The rows below are made up; their shapes are the ones the 24 Oct–3 Nov export showed.

let replay: typeof import("../../../scripts/replay-owner-rules");
let fns: ReplayFns;
let broadcastIdsFrom: typeof import("./broadcasts").broadcastIdsFrom;

let hadImportOnly: string | undefined;
before(async () => {
  // Static imports are hoisted above any statement, so the switch is set first and the script loaded after it:
  // without the switch the module starts main(), which needs DATABASE_URL and ends the process.
  hadImportOnly = process.env.REPLAY_OWNER_RULES_IMPORT_ONLY;
  process.env.REPLAY_OWNER_RULES_IMPORT_ONLY = "1";
  replay = await import("../../../scripts/replay-owner-rules");
  const rows = await import("./pageRows");
  const queue = await import("./replyQueue");
  ({ broadcastIdsFrom } = await import("./broadcasts"));
  fns = {
    classifyPageRows: rows.classifyPageRows,
    pageRowAnswers: rows.pageRowAnswers,
    pageStampMs: rows.pageStampMs,
    latestOwnerAnswer: rows.latestOwnerAnswer,
    ownerAnswersCustomer: rows.ownerAnswersCustomer,
    selectBurst: queue.selectBurst,
    RECENT_WINDOW_MS: queue.RECENT_WINDOW_MS,
    RESCUE_WINDOW_MS: queue.RESCUE_WINDOW_MS,
    CLAIM_SLAB_ROWS: queue.MAX_BURST_MESSAGES + 10,
  };
});

after(() => {
  if (hadImportOnly === undefined) delete process.env.REPLAY_OWNER_RULES_IMPORT_ONLY;
  else process.env.REPLAY_OWNER_RULES_IMPORT_ONLY = hadImportOnly;
});

const BASE = Date.parse("2026-11-05T10:00:00.000Z");
/** A stamp `seconds` after 10:00:00 UTC. A whole number of seconds reads as a Graph stamp. */
const at = (seconds: number) => new Date(BASE + Math.round(seconds * 1000));
const WINDOW = { from: new Date("2026-11-05T00:00:00Z"), to: new Date("2026-11-06T00:00:00Z") };

const customer = (messageId: string, text: string, seconds: number): ReplayMessage => ({ messageId, senderType: "customer", messageText: text, createdTime: at(seconds) });
const owner = (messageId: string, text: string, seconds: number): ReplayMessage => ({ messageId, senderType: "page_human", messageText: text, createdTime: at(seconds) });
const bot = (messageId: string, text: string, seconds: number): ReplayMessage => ({ messageId, senderType: "page_bot", messageText: text, createdTime: at(seconds) });
/** The reply log's row: `claimedAt` seconds is when the turn claimed the message, `sent` the bot row it ended in. */
const answered = (replyingToMessageId: string, sentMessageId: string, claimedAt: number): ReplayAttempt => ({
  replyingToMessageId,
  status: "sent",
  sentMessageId,
  createdAt: at(claimedAt),
});
const chat = (messages: ReplayMessage[], attempts: ReplayAttempt[], over: Partial<ReplayConversation> = {}): ReplayConversation => ({
  conversationId: "t_1",
  participantName: "Nino Beridze",
  messages,
  attempts,
  orderTimes: [],
  broadcastMessageIds: new Set<string>(),
  ...over,
});
const outcomes = (conversation: ReplayConversation) => replay.replayConversation(conversation, WINDOW, fns).bursts.map((burst) => burst.outcome);

/**
 * The customer asks at 0.4 s and is answered; at 20.000 s (a Graph stamp) the owner writes; the customer
 * asks again at `secondAt`; the bot claims that message six seconds later and answers two seconds after.
 */
function crossing(secondAt: number): ReplayConversation {
  return chat(
    [
      customer("c0", "ფასი რა არის?", 0.4),
      bot("b1", "250 ₾", 6.1),
      owner("o1", "დიახ, გვაქვს", 20),
      customer("c2", "და მიწოდება?", secondAt),
      bot("b2", "მიწოდება უფასოა", secondAt + 8),
    ],
    [answered("c0", "b1", 5.5), answered("c2", "b2", secondAt + 6)],
  );
}

test("a customer message that crossed the owner's line inside the same second is still answered by the bot, at the claim and before the send", () => {
  // The owner's row is stamped :20.000, the question 0.6 s into that second: nobody can read and answer it in 0.6 s.
  assert.deepEqual(outcomes(crossing(20.6)), ["still_answered", "still_answered"]);
  const report = replay.replayConversation(crossing(20.6), WINDOW, fns);
  assert.deepEqual(report.lost, [], "nothing the bot answered is passed over");
});

test("the boundary is the predicate's: before the owner's second the owner has answered, inside it and after it the customer is still owed an answer", () => {
  // customer's stamp -> what the replay reports for the burst that answered it (the second burst of the chat)
  const table: [number, BurstOutcome][] = [
    [19.4, "left_to_owner_at_claim"],
    [19.999, "left_to_owner_at_claim"],
    [20, "still_answered"], // a whole second may be anywhere in it: the same second on both stamps proves no order
    [20.2, "still_answered"],
    [20.6, "still_answered"],
    [20.999, "still_answered"],
    [21, "still_answered"],
    [23.4, "still_answered"],
  ];
  for (const [secondAt, expected] of table) {
    assert.equal(outcomes(crossing(secondAt))[1], expected, `the customer wrote at :${secondAt}, the owner's row is :20.000`);
  }
});

test("an owner row that really precedes the messages answers them all: left to the owner, with the plain delay of the two stamps", () => {
  const conversation = chat(
    [
      customer("c1", "ფასი?", 0.4),
      customer("c2", "და მიწოდება?", 3.2),
      owner("o1", "ხვალ მოგიტანთ", 20),
      bot("b1", "კი, 250 ₾", 28),
    ],
    [answered("c1", "b1", 26), answered("c2", "b1", 26)],
  );
  const report = replay.replayConversation(conversation, WINDOW, fns);
  assert.deepEqual(report.bursts.map((burst) => burst.outcome), ["left_to_owner_at_claim"]);
  assert.equal(report.bursts[0]!.ownerAt?.getTime(), at(20).getTime());
  assert.equal(report.bursts[0]!.ownerDelayMs, 20_000 - 3_200, "owner's stamp minus the burst's last message, as stored");
  assert.deepEqual(report.lost, []);
});

test("a message passed over for another reason is reported as lost, not as the owner's: only the predicate says who answered", () => {
  // The question lands in the owner's own second, and a Meta notice follows it. The claim is only made 12 minutes
  // later: an old message with a Page row after it is not revived (pageRows / replyQueue RESCUE_WINDOW_MS), and the
  // owner did NOT answer it. The old reading (the end of the owner's second) called it the owner's.
  const conversation = chat(
    [
      customer("c0", "ფასი?", 0.4),
      bot("b1", "250 ₾", 6.1),
      owner("o1", "დიახ", 20),
      customer("c2", "და მიწოდება?", 20.6),
      owner("n1", "Nino Beridze replied to an ad.", 40),
      bot("b2", "მიწოდება უფასოა", 740),
    ],
    [answered("c0", "b1", 5.5), answered("c2", "b2", 730)],
  );
  const report = replay.replayConversation(conversation, WINDOW, fns);
  assert.deepEqual(report.bursts.map((burst) => burst.outcome), ["still_answered", "no_answer"]);
  assert.equal(report.lost.length, 1);
  assert.equal(report.lost[0]!.messageAt.getTime(), at(20.6).getTime());
  assert.match(report.lost[0]!.reason, /older than 10 min behind a Page row/);
});

test("a customer message with no attempt row counts as answered by the owner only when the owner's row is stamped after it", () => {
  const unattempted = (secondAt: number) =>
    chat(
      [customer("c0", "ფასი რა არის?", 0.4), bot("b1", "250 ₾", 6.1), owner("o1", "დიახ, გვაქვს", 20), customer("c2", "და მიწოდება?", secondAt)],
      [answered("c0", "b1", 5.5)],
    );
  const counts = (secondAt: number) => replay.replayConversation(unattempted(secondAt), WINDOW, fns).neverAttempted;
  // Inside the owner's own second: that row does not answer it (the bot would, had it been asked), and nobody else wrote.
  assert.deepEqual(counts(20.6), { total: 1, ownerWroteWithin10Min: 0, pageNeverWrote: 0 });
  assert.deepEqual(counts(20), { total: 1, ownerWroteWithin10Min: 0, pageNeverWrote: 0 }, "a whole second proves no order either");
  // Before the owner's second, it is the owner's.
  assert.deepEqual(counts(19.4), { total: 1, ownerWroteWithin10Min: 1, pageNeverWrote: 0 });
  // A later owner row answers everything before it, the crossing message included.
  const later = chat([...unattempted(20.6).messages, owner("o2", "კი, ვაგზავნით", 101)], [answered("c0", "b1", 5.5)]);
  assert.equal(replay.replayConversation(later, WINDOW, fns).neverAttempted.ownerWroteWithin10Min, 1);
  // ... but not after ten minutes.
  const tooLate = chat([...unattempted(20.6).messages, owner("o2", "კი, ვაგზავნით", 20.6 + 11 * 60)], [answered("c0", "b1", 5.5)]);
  assert.equal(replay.replayConversation(tooLate, WINDOW, fns).neverAttempted.ownerWroteWithin10Min, 0);
});

test("a message Claude sent still never counts as the owner answering: the replay keeps passing the audit ids to the classification", () => {
  // The owner-less broadcast lands 6 s after the customer's message and before the claim (F1's check, kept).
  const messages = [
    customer("c1", "ფასი რა არის?", 0.4),
    bot("b1", "გამარჯობა, 250 ₾", 6.1),
    customer("c2", "მაშინ ვიყიდი", 240.4),
    owner("bc1", "მხოლოდ დღეს 220 ₾", 246), // Graph's whole second
    bot("b2", "კარგი, დავაფორმოთ", 258),
  ];
  const attempts = [answered("c1", "b1", 3), answered("c2", "b2", 250)];
  const ids = broadcastIdsFrom([{ requestedPayload: { conversationId: "t_1" }, metaResponse: { messageId: "bc1" } }], "t_1");

  const withIds = replay.replayConversation(chat(messages, attempts, { broadcastMessageIds: ids }), WINDOW, fns);
  assert.deepEqual([withIds.pageRows.owner, withIds.pageRows.broadcast], [0, 1]);
  assert.deepEqual(withIds.bursts.map((burst) => burst.outcome), ["still_answered", "still_answered"]);

  const without = replay.replayConversation(chat(messages, attempts), WINDOW, fns);
  assert.deepEqual([without.pageRows.owner, without.pageRows.broadcast], [1, 0]);
  assert.deepEqual(without.bursts.map((burst) => burst.outcome), ["still_answered", "left_to_owner_at_claim"]);
});
