import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEASE_MS,
  MAX_WAIT_MS,
  MEDIA_HOLD_MAX_MS,
  NET_MEDIA_WAIT_MS,
  PAGE_MEDIA_WINDOW_MS,
  QUIET_WINDOW_MS,
  RESCUE_WINDOW_MS,
  mediaHold,
  mediaWaitWakeMs,
  selectBurst,
  selectOwnerAnswered,
  timerDelayMs,
  walkBurst,
  type BurstMedia,
  type BurstRow,
} from "./replyQueue";
import { CLAIM_MARGIN_MS } from "./history";
import { classifyPageRows } from "./pageRows";
import { MAX_ATTEMPTS, MEDIA_WAIT_MS, type MediaView } from "./mediaCore";

// The rules that decide which customer messages a turn answers, as pure functions of rows and clocks. No
// database, no network: the walk, the list of messages the owner answered, and the media hold.

const BASE = Date.parse("2026-11-06T10:00:00.000Z");
const at = (seconds: number) => new Date(BASE + Math.round(seconds * 1000));

let nextId = 0;
function row(senderType: string, messageText: string | null, seconds: number, messageId = `m${(nextId += 1)}`, media?: MediaView[]): BurstRow {
  return { messageId, senderType, messageText, createdTime: at(seconds), ...(media ? { media } : {}) };
}
const customer = (text: string, seconds: number, id?: string) => row("customer", text, seconds, id);
const page = (text: string | null, seconds: number, id?: string, media?: MediaView[]) => row("page_human", text, seconds, id, media);
const bot = (text: string, seconds: number, id?: string) => row("page_bot", text, seconds, id);
const newestFirst = (rows: BurstRow[]) => [...rows].sort((a, b) => b.createdTime.getTime() - a.createdTime.getTime() || (a.messageId < b.messageId ? 1 : -1));
const ids = (rows: BurstRow[]) => rows.map((r) => r.messageId);

const AD_NOTICE = "Nino Beridze replied to an ad.";
const none = new Set<string>();

// --- the owner's line and a message that crossed it (CLAIM-1) ---------------------------------------------

test("a customer message that crossed the owner's line inside one Graph second is still answered", () => {
  // 10:00:20.2 the owner types (Graph stores 10:00:20); 10:00:20.6 the customer, already typing, asks the next question.
  const rows = [customer("მიწოდება?", 0, "c1"), page("დიახ, გვაქვს", 20, "o"), customer("და გარანტია?", 20.6, "c2")];
  const now = at(26);
  assert.deepEqual(ids(selectBurst(newestFirst(rows), none, now)), ["c2"], "the question that crossed the line is the burst");
  const answered = selectOwnerAnswered(newestFirst(rows), none, now);
  assert.deepEqual(ids(answered?.rows ?? []), ["c1"], "only the question before the line is the owner's: c2 gets no owner_answered row");
  assert.equal(answered?.owner.messageId, "o");
});

test("an owner line and a customer message on the same whole second: nobody can tell the order, the bot answers", () => {
  for (const order of [["c", "o"], ["o", "c"]]) {
    const parts: Record<string, BurstRow> = { c: customer("ფასი?", 20, "c"), o: page("250 ლარი", 20, "o") };
    const rows = [customer("გამარჯობა", 0, "c0"), ...order.map((key) => parts[key]!)];
    assert.deepEqual(ids(selectBurst(newestFirst(rows), none, at(26))), ["c"], `in the order ${order.join(",")}`);
    // And never the hole the other fix had: no burst AND no owner_answered row for that message.
    const answered = selectOwnerAnswered(newestFirst(rows), none, at(26));
    assert.ok(!ids(answered?.rows ?? []).includes("c"), "the message is not claimed as the owner's either");
  }
});

test("the owner's line answers every message stamped before its own second began, Graph-stamped or not", () => {
  const rows = [customer("ა", 0, "c1"), customer("ბ", 19, "c2"), customer("გ", 19.999, "c3"), page("კი", 20, "o")];
  assert.deepEqual(ids(selectBurst(newestFirst(rows), none, at(26))), []);
  assert.deepEqual(ids(selectOwnerAnswered(newestFirst(rows), none, at(26))?.rows ?? []), ["c1", "c2", "c3"]);
  // A whole-second customer stamp sits anywhere in its second: 19.000 may be 19.999, but never 20.0+.
  assert.deepEqual(ids(selectBurst(newestFirst([customer("ა", 20, "c1"), page("კი", 20.5, "o")]), none, at(26))), ["c1"], "20.000 could be 20.9: after an owner at 20.5");
});

// --- one second, three stamps (R2-STAMP-1) -------------------------------------------------------------------

test("a whole-second message that shares its second with a webhook-stamped fragment and the owner's echo is the bot's to answer, never nobody's", () => {
  // 10:00:30.000 a thread read stored the customer's "და მიწოდება?" with Graph's whole second: it came anywhere up to 30.999.
  // 10:00:30.358 its fragment "გაქვთ?" arrived by webhook, in milliseconds, and truly BEFORE the message above.
  // 10:00:30.514 the owner's echo: it answers the fragment, and for all anybody can tell not the message in its own second.
  // The walk stopped at the first answered message it met going back, the fragment, and never looked at the older raw
  // stamp behind it; the answered list skipped it as not answered. In neither list: no reply, no record, no safety net.
  const rows = [
    customer("გამარჯობა, კამერა მაინტერესებს", 13, "c_before"),
    customer("და მიწოდება?", 30, "c_graph"),
    customer("გაქვთ?", 30.358, "c_ms"),
    page("კი, გვაქვს", 30.514, "o"),
  ];
  const now = at(37);
  const burst = ids(selectBurst(newestFirst(rows), none, now, 0, { participantName: "Nino Beridze" }));
  const answered = ids(selectOwnerAnswered(newestFirst(rows), none, now, 0, { participantName: "Nino Beridze" })?.rows ?? []);
  assert.deepEqual(burst, ["c_graph"], "the ambiguous message is the burst the bot answers");
  assert.deepEqual(answered, ["c_before", "c_ms"], "what the owner's line is after is the owner's");
  for (const id of ["c_before", "c_graph", "c_ms"]) {
    assert.equal([...burst, ...answered].filter((x) => x === id).length, 1, `${id}: in exactly one of the two lists, never both, never neither`);
  }
});

test("the message the owner's line may not cover is answered once: not after a reply of the bot's, and still owed one after a turn that was held back", () => {
  // c_ms was claimed. If a turn answered it (the bot's reply R), c_graph, stamped earlier by its whole second but possibly
  // later in truth, is behind that reply and stamped before the claim's margin: the rescue rule ends the walk at it, as
  // it does for any message the turn's history showed. If the turn was held back instead (the owner answered first and
  // nothing was sent), nothing covered c_graph and the customer is still owed one answer.
  // c_before is what makes the owner's line a typed answer and not an automatic one: a person is plainly in the chat.
  const base = [customer("გამარჯობა, კამერა მაინტერესებს", 13, "c_before"), customer("და მიწოდება?", 30, "c_graph"), customer("გაქვთ?", 30.358, "c_ms"), page("კი, გვაქვს", 30.514, "o")];
  const claimedAt = at(35).getTime();
  const claimed = new Set(["c_ms", "c_before"]);
  assert.deepEqual(ids(selectBurst(newestFirst([...base, bot("კი, გვაქვს, მიწოდება უფასოა", 40, "r")]), claimed, at(45), claimedAt)), [], "a reply followed: not answered a second time");
  assert.deepEqual(ids(selectBurst(newestFirst(base), claimed, at(45), claimedAt)), ["c_graph"], "no reply was sent: still owed one");
});

/** A seeded generator: the same threads every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("over thousands of threads with several messages inside one second, mixed stamp precision and an owner line: every customer message is in the burst or the owner's list, never both, never neither", () => {
  // Graph stamps a message in whole seconds and the webhook in milliseconds, so within one second the older raw stamp can
  // be the later message, and "answered" is not a function of the raw stamp alone. The clusters inside a second are the
  // point: 113 of 193,785 such threads lost a message before the fix, every one with a whole-second customer stamp in the
  // owner's own second (the review's property test; this is a seeded slice of the same generator).
  const base = Date.parse("2026-11-07T10:00:00.000Z");
  const problems: string[] = [];
  let scenarios = 0;
  for (let seed = 1; seed <= 60_000; seed += 1) {
    const random = seeded(seed);
    const thread: BurstRow[] = [];
    let t = 0;
    const count = 2 + Math.floor(random() * 6);
    for (let i = 1; i <= count; i += 1) {
      t += random() < 0.4 ? random() * 1.2 : 1 + random() * 20;
      const kind = random() < 0.65 ? "customer" : random() < 0.7 ? "owner" : random() < 0.5 ? "notice" : "auto";
      const stamp = base + (random() < 0.5 ? Math.floor(t) * 1000 : Math.round(t * 1000));
      const common = { messageId: `m${i}`, createdTime: new Date(stamp) };
      if (kind === "customer") thread.push({ ...common, senderType: "customer", messageText: `q${i}` });
      else if (kind === "owner") thread.push({ ...common, senderType: "page_human", messageText: "დიახ გვაქვს" });
      else if (kind === "notice") thread.push({ ...common, senderType: "page_human", messageText: "Nino Beridze replied to an ad." });
      else thread.push({ ...common, senderType: "page_human", messageText: "250 ლარში მიიღებთ მზის პანელიან 4G კამერას" });
    }
    const customers = thread.filter((r) => r.senderType === "customer").sort((a, b) => a.createdTime.getTime() - b.createdTime.getTime());
    if (customers.length === 0) continue;
    const claimed = new Set(random() < 0.3 ? [customers[0]!.messageId] : []);
    const rows = newestFirst(thread);
    const now = new Date(base + (t + 6) * 1000);
    const opts = { kinds: classifyPageRows(rows, { participantName: "Nino Beridze" }) };
    const inBurst = new Set(ids(walkBurst(rows, claimed, now, 0, opts).burst));
    const inAnswered = new Set(ids(selectOwnerAnswered(rows, claimed, now, 0, opts)?.rows ?? []));
    scenarios += 1;
    const newestClaimed = Math.max(0, ...customers.filter((c) => claimed.has(c.messageId)).map((c) => c.createdTime.getTime()));
    for (const id of inBurst) if (inAnswered.has(id)) problems.push(`seed ${seed}: ${id} in both`);
    for (const c of customers) {
      if (claimed.has(c.messageId) || c.createdTime.getTime() <= newestClaimed) continue;
      if (!inBurst.has(c.messageId) && !inAnswered.has(c.messageId)) problems.push(`seed ${seed}: ${c.messageId} in neither (${rows.map((r) => `${r.messageId}@${(r.createdTime.getTime() - base) / 1000}`).join(" ")})`);
    }
  }
  assert.ok(scenarios > 50_000, `${scenarios} threads`);
  assert.deepEqual(problems.slice(0, 5), [], `${problems.length} threads lose or double-book a message`);
});

// --- the margin between a claim and its history (CLAIM-2) -------------------------------------------------

test("a message stamped just after a claim, or in the two seconds before it, is rescued after the turn; an older one was in the history", () => {
  assert.equal(CLAIM_MARGIN_MS, -2_000);
  const claimAt = 10; // the burst "a" was claimed at 10:00:10
  const lastClaimAt = at(claimAt).getTime();
  const reply = bot("გასაგებია", 22, "r");
  const base = [customer("როგორ მუშაობს?", 0, "a")];
  const claimed = new Set(["a"]);
  const rescued = (seconds: number) => ids(selectBurst(newestFirst([...base, customer("და რა ღირს?", seconds, "b"), reply]), claimed, at(23), lastClaimAt));
  assert.deepEqual(rescued(10.2), ["b"], "stamped 0.2 s after the claim: it reached the database after the history read, and nothing else would answer it");
  assert.deepEqual(rescued(10), ["b"], "stamped at the claim: the break is not inclusive of it");
  assert.deepEqual(rescued(9), ["b"], "stamped 1 s before the claim: the history hides it too");
  assert.deepEqual(rescued(8.001), ["b"], "just inside the two seconds");
  assert.deepEqual(rescued(8), [], "2 s before the claim: it was in the history of the turn");
  assert.deepEqual(rescued(7.5), [], "2.5 s before the claim: in the history, not answered twice");
  // The owner-answered list reads the same bound.
  const owner = page("დიახ", 40, "o");
  const listed = (seconds: number) =>
    ids(selectOwnerAnswered(newestFirst([...base, customer("და რა ღირს?", seconds, "b"), reply, owner]), claimed, at(41), lastClaimAt)?.rows ?? []);
  assert.deepEqual(listed(10.2), ["b"]);
  assert.deepEqual(listed(7.5), []);
});

test("a pure greeting claimed alone does not lose the question stamped a moment after it", () => {
  // The greeting turn never reads the history, so a message stamped 0.3 s after the claim was never shown to anyone.
  const rows = [customer("გამარჯობა", 0, "g"), customer("ფასი რა არის?", 10.3, "q"), bot("გამარჯობა 😊", 10.65, "r")];
  assert.deepEqual(ids(selectBurst(newestFirst(rows), new Set(["g"]), at(12), at(10).getTime())), ["q"]);
});

// --- nothing old is answered late (MUT-11) -----------------------------------------------------------------

test("what the rescue rules leave alone, and what they answer, at 11 and 9 minutes", () => {
  assert.equal(RESCUE_WINDOW_MS, 600_000);
  const minutes = (m: number) => m * 60;
  // Behind a Meta notice (never a reply): the customer message is revived only while it is young.
  const behindNotice = (age: number) => ids(selectBurst(newestFirst([customer("ფასი?", 0, "a"), page(AD_NOTICE, 1, "n")]), none, at(age)));
  assert.deepEqual(behindNotice(minutes(11)), [], "11 minutes: left alone");
  assert.deepEqual(behindNotice(minutes(9)), ["a"], "9 minutes: answered");
  // Behind a bot reply, inside one lease of it: the same bound, which is the only test of that clause.
  const behindBot = (age: number) => ids(selectBurst(newestFirst([customer("ფასი?", 0, "a"), bot("250 ₾", 60, "r")]), none, at(age)));
  assert.ok(60_000 < LEASE_MS);
  assert.deepEqual(behindBot(minutes(11)), [], "11 minutes behind a reply: left alone");
  assert.deepEqual(behindBot(minutes(9)), ["a"], "9 minutes behind a reply: answered");
  // A message further than a lease behind the bot's reply is not a mid-turn message at all.
  assert.deepEqual(ids(selectBurst(newestFirst([customer("ფასი?", 0, "a"), bot("250 ₾", 130, "r")]), none, at(150))), []);
  // The owner-answered list: stamped only while the message is young.
  const listed = (age: number) => ids(selectOwnerAnswered(newestFirst([customer("ფასი?", 0, "a"), page("250 ლარი", 30, "o")]), none, at(age))?.rows ?? []);
  assert.deepEqual(listed(minutes(11)), [], "11 minutes: no row, no safety net");
  assert.deepEqual(listed(minutes(9)), ["a"], "9 minutes: recorded");
});

// --- the media hold (PT-4) ---------------------------------------------------------------------------------

test("the media hold ends by the plan's budget, about 25 s, not by 2 x 2 x 30 s", () => {
  assert.equal(MEDIA_HOLD_MAX_MS, 25_000, "BOT_MEDIA_HOLD_MAX_MS unset: the default");
  assert.ok(MEDIA_HOLD_MAX_MS >= 20_000 && MEDIA_HOLD_MAX_MS <= 30_000, "the plan says up to 20 s for the media, with the quiet window alongside");
  assert.ok(MEDIA_HOLD_MAX_MS <= 10 * 60_000, "never a number that makes the guard a dead letter");
  assert.ok(MEDIA_HOLD_MAX_MS < 2 * 2 * MEDIA_WAIT_MS, "tighter than the rows' own limits, which are the bound against a hanging provider only");
  assert.equal(QUIET_WINDOW_MS, 5_000);
  assert.equal(MAX_WAIT_MS, 45_000, "BOT_MAX_WAIT_MS unset: the hard cap measured from the first message");
  assert.equal(PAGE_MEDIA_WINDOW_MS, 600_000);
});

test("a timer's delay is never NaN, never a few milliseconds and never past the longest a timer can wait (R2-TUNABLE-1)", () => {
  // setTimeout(fn, NaN) fires after 1 ms, and so does a delay above 2^31-1: either one is a claim transaction per
  // millisecond for as long as the wait lasts (685 in 1.5 s for ONE chat, with a quiet window of "abc").
  assert.equal(timerDelayMs(Number.NaN), 5_000, "not a number: the retry delay, never 1 ms");
  assert.equal(timerDelayMs(Number.POSITIVE_INFINITY), 5_000);
  assert.equal(timerDelayMs(Number.NEGATIVE_INFINITY), 5_000);
  assert.equal(timerDelayMs(-10_000), 250, "a wake in the past: the floor, as before");
  assert.equal(timerDelayMs(0), 250);
  assert.equal(timerDelayMs(100), 250);
  assert.equal(timerDelayMs(250), 250);
  assert.equal(timerDelayMs(1_234), 1_234, "an ordinary delay is untouched");
  assert.equal(timerDelayMs(45_000), 45_000);
  assert.equal(timerDelayMs(2 ** 31 - 1), 2 ** 31 - 1);
  assert.equal(timerDelayMs(2 ** 31), 2 ** 31 - 1, "one more would overflow the timer to 1 ms");
  assert.equal(timerDelayMs(1e15), 2 ** 31 - 1);
});

test("the safety net's own wait for a transcript is its own number, longer than a customer's hold (R2-NET-1)", () => {
  // The net holds no lease and no turn slot, so its wait costs one table read a second; a customer's hold is a person
  // waiting. When the hold was cut from 120 s to 25 s the net went with it and gave up on a transcript a row can still
  // deliver: 8 s to download and 18 s for the model on a first attempt, the retry at once with up to 18 s more.
  if (process.env.BOT_NET_MEDIA_WAIT_MS === undefined) {
    assert.equal(NET_MEDIA_WAIT_MS, 2 * MAX_ATTEMPTS * MEDIA_WAIT_MS, "unset: two attempts of two rows' worth, the bound the net's fix was written for");
    if (process.env.BOT_MEDIA_WAIT_MS === undefined) assert.equal(NET_MEDIA_WAIT_MS, 120_000);
  }
  if (process.env.BOT_MEDIA_HOLD_MAX_MS === undefined) assert.ok(NET_MEDIA_WAIT_MS > MEDIA_HOLD_MAX_MS, "never tied to the customer's hold");
  assert.ok(NET_MEDIA_WAIT_MS >= MAX_ATTEMPTS * MEDIA_WAIT_MS, "at least one row's own two attempts");
});

test("a wait that carries media work wakes no later than the end of the hold; others keep their own wake", () => {
  const now = 1_000_000;
  const holdEnd = now + 6_000;
  assert.equal(mediaWaitWakeMs(now + 30_000, holdEnd, now), holdEnd, "the gate's wake is at the end of a 30 s row deadline: the hold ends first");
  assert.equal(mediaWaitWakeMs(now + 1_000, holdEnd, now), now + 1_000, "a nearer wake stays");
  assert.equal(mediaWaitWakeMs(now + 30_000, null, now), now + 30_000, "no hold running: nothing to clamp to");
  assert.equal(mediaWaitWakeMs(now + 30_000, now, now), now + 30_000, "a hold that has run out is not clamped: a wake in the past would re-arm at the floor forever");
  assert.equal(mediaWaitWakeMs(now + 30_000, now - 5_000, now), now + 30_000);
});

const voiceRow = (over: Partial<MediaView> = {}): MediaView => ({
  id: "mm1",
  messageId: "v1",
  position: 0,
  kind: "audio",
  senderType: "customer",
  status: "pending",
  reason: null,
  text: null,
  details: null,
  attempts: 1,
  startedAt: at(0),
  createdAt: at(0),
  ...over,
});

test("the pure hold is unchanged by the cap: it waits for a pending row, and the overdue flag ends it", () => {
  const rows = [row("customer", "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", 0, "v1", [voiceRow()])];
  const media = (overdue: boolean): BurstMedia => ({ knownIds: new Set(["v1"]), byMessage: new Map([["v1", rows[0]!.media!]]), overdue });
  const hold = (overdue: boolean) => mediaHold({ burst: rows, blank: [], rows, media: media(overdue), now: at(8) });
  const waiting = hold(false);
  assert.equal(waiting.state, "wait");
  assert.equal(waiting.state === "wait" ? waiting.wakeAt.getTime() : 0, at(0).getTime() + MEDIA_WAIT_MS, "the gate itself still wakes at the row's deadline: the clamp is the queue's");
  assert.equal(hold(true).state, "ready");
});

// --- an owner's voice note answers the customer, on positive evidence (PT-3) --------------------------------

const ownerVoice = (status: string, over: Partial<MediaView> = {}): MediaView =>
  voiceRow({ id: "mm2", messageId: "ov", senderType: "page_human", status, text: status === "done" ? "ხვალ მოგიტანთ" : null, details: status === "done" ? { speech: "clear" } : null, ...over });

test("an owner's voice note answers the messages before it; a blank Page row alone does not", () => {
  const question = customer("ფასი?", 0, "c1");
  const withVoice = (media: MediaView[] | undefined) => newestFirst([question, page("", 20, "ov", media)]);
  const now = at(26);
  for (const status of ["pending", "done"]) {
    assert.deepEqual(ids(selectBurst(withVoice([ownerVoice(status)]), none, now)), [], `${status}: the owner answered by voice`);
    const answered = selectOwnerAnswered(withVoice([ownerVoice(status)]), none, now);
    assert.deepEqual([ids(answered?.rows ?? []), answered?.owner.messageId], [["c1"], "ov"], status);
  }
  // Without evidence the bot answers, as it does for any blank Page row (the bot's own photo is one for an instant).
  for (const media of [undefined, [], [ownerVoice("pending", { kind: "image" })], [ownerVoice("failed")], [ownerVoice("skipped", { reason: "disabled" })], [ownerVoice("pending", { senderType: "customer" })]]) {
    assert.deepEqual(ids(selectBurst(withVoice(media), none, now)), ["c1"]);
    assert.equal(selectOwnerAnswered(withVoice(media), none, now), null);
  }
  // A customer message after the voice note is the next burst.
  const after = newestFirst([question, page("", 20, "ov", [ownerVoice("done")]), customer("და მიწოდება?", 24, "c2")]);
  assert.deepEqual(ids(selectBurst(after, none, now)), ["c2"]);
});

test("the walk with the owner rules off reads sender types alone, as it did before the release", () => {
  const rows = newestFirst([customer("ფასი?", 0, "a"), page("250 ლარი", 20, "o"), customer("და მიწოდება?", 30, "b")]);
  assert.deepEqual(ids(walkBurst(rows, none, at(36), 0, { ownerRules: false }).burst), ["b"]);
  assert.equal(selectOwnerAnswered(rows, none, at(36), 0, { ownerRules: false }), null);
  // And the Page row that ends the old walk is any row, a notice included: the reason BOT_OWNER_RULES=0 must switch off the thread read too.
  const noticeLast = newestFirst([customer("რა ღირს?", 0, "a"), page(AD_NOTICE, 1, "n")]);
  assert.deepEqual(ids(walkBurst(noticeLast, none, at(6), 0, { ownerRules: false }).burst), []);
  assert.deepEqual(ids(walkBurst(noticeLast, none, at(6), 0, { ownerRules: true }).burst), ["a"]);
});
