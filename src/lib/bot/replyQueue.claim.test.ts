/**
 * The claim and the schedule, against an in-memory stand-in for the database: no connection, no network,
 * nothing written anywhere. The methods the queue calls on the `prisma` singleton are replaced (the same
 * technique scripts/verify-bot-media.ts uses), so no production code changes for the test's sake.
 *
 * What it pins, none of which any other test reached:
 *   A. a wait because the customer is still typing hands back what the owner answered (MUT-5);
 *   B. the in-flight thread-read counter is given back, and counts against the turn cap (MUT-13);
 *   C. a claim whose classification or media view throws still claims, the old way (MUT-13);
 *   D. the owner's line, the message that crossed it, and the voice note the owner recorded, end to end
 *      through the claim (CLAIM-1, PT-3), and a whole-second message in the owner's own second (R2-STAMP-1);
 *   E. a voice note still being transcribed when the owner answers is read by the safety net once it has
 *      its transcript, for as long as the net's OWN wait lasts, not the customer's hold (MEDIA-1, R2-NET-1);
 *   F. the media hold's timer is armed for the end of the hold, and only for a wait that carries media (PT-4);
 *   G. a wait whose wake is not a number arms the retry delay and not a timer of a millisecond (R2-TUNABLE-1).
 *
 * The waits of E and F run on a clock the test moves (fakeClock): timers and Date stand still until they are ticked,
 * so nothing here depends on how busy the machine is. They used to run on real timers and failed on a loaded one
 * (T2-FLAKE), and not only by a tight bound: a timer that fires a millisecond before the hold is over, by Date, makes
 * the claim wait again and settle() arm the row's own 30 s deadline, so the burst was claimed 30 s late, not 1.2 s.
 */
import { after, before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";

type Row = { messageId: string; senderType: string; messageText: string | null; createdTime: Date };
type Conv = { conversationId: string; botEnabled: boolean; participantPsid: string; platform: string; pageId: string; participantName: string };
type Attempt = { channel: string; conversationId: string; replyingToMessageId: string; status: string; createdAt: Date; sentMessageId?: string | null };
type MediaRow = {
  id: string;
  messageId: string;
  position: number;
  kind: string;
  senderType: string;
  status: string;
  reason: string | null;
  text: string | null;
  details: unknown;
  attempts: number;
  startedAt: Date | null;
  createdAt: Date;
};

const conversations = new Map<string, Conv>();
const rowsOf = new Map<string, Row[]>();
const attempts: Attempt[] = [];
const logged: string[] = [];
const mediaRows: MediaRow[] = [];
/** What each read of message_media returns, in turn; the last entry repeats. Lets a row end between two looks. */
let mediaReads: ((rows: MediaRow[]) => MediaRow[])[] = [];
let mediaReadCount = 0;

/** What the global bot switch reads as. Null is "no row": off, as in the claim. Only the timers' own claims read it. */
let globalSwitch: boolean | null = null;
/** The in-flight attempt the claim finds, when a test wants one. */
let leaseStub: { createdAt: Date } | null = null;
let gate: Promise<void> | null = null;
let readsStarted = 0;
let readsInFlight = 0;
let maxReadsInFlight = 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// How long a condition may take to come true before the test gives up. It costs nothing when the condition holds and is
// long on purpose: on a loaded machine a few hundred milliseconds of work can take seconds (T2-FLAKE).
async function until(check: () => boolean, ms = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (check()) return true;
    await sleep(5);
  }
  return check();
}

/** Lets every promise that needs no timer settle: the stand-in database answers from memory, so a few turns of the event loop are all it takes. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Flushes until `check` holds, at most a few hundred turns; it never waits on a clock. */
async function flushUntil(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 300 && !check(); i += 1) await flush();
  return check();
}

/**
 * A clock the test moves: setTimeout and Date stand still until tick(). Created at the real "now", so rows stamped with
 * ago() before and after it agree, and undone when the test ends. `finish` moves it on a step at a time, letting what
 * the promise awaits run in between, until the promise settles, and says how many fake milliseconds that took.
 */
function fakeClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  return {
    tick: (ms: number) => t.mock.timers.tick(ms),
    async finish<T>(promise: Promise<T>, stepMs = 50, limitMs = 600_000): Promise<{ value: T; tookMs: number }> {
      const result: { done: boolean; value?: T; error?: unknown; failed?: boolean } = { done: false };
      promise.then(
        (value) => Object.assign(result, { done: true, value }),
        (error: unknown) => Object.assign(result, { done: true, failed: true, error }),
      );
      const began = Date.now();
      while (!result.done && Date.now() - began <= limitMs) {
        await flush();
        if (result.done) break;
        t.mock.timers.tick(stepMs);
      }
      await flush();
      if (!result.done) assert.fail(`still waiting after ${Date.now() - began} fake ms`);
      if (result.failed) throw result.error;
      return { value: result.value as T, tookMs: Date.now() - began };
    },
  };
}

type Queue = typeof import("@/lib/bot/replyQueue");
let queue: Queue;
const realError = console.error;
const realWarn = console.warn;
const keepEnv: Record<string, string | undefined> = {};
const ENV = ["BOT_MEDIA", "BOT_MEDIA_IMAGES", "BOT_MEDIA_VOICE", "BOT_MEDIA_HOLD_MAX_MS", "BOT_NET_MEDIA_WAIT_MS", "BOT_THREAD_REFRESH", "BOT_OWNER_RULES"] as const;

function addChat(id: string, extraRows: Row[] = [], ageSeconds = 30): string {
  conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Test" });
  const customer: Row = { messageId: `${id}-m1`, senderType: "customer", messageText: "რა ღირს?", createdTime: new Date(Date.now() - ageSeconds * 1000) };
  rowsOf.set(id, [customer, ...extraRows]);
  return customer.messageId;
}
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

/** The two reads the queue makes of message rows: a conversation's newest (the claim, the media read), or rows by id. */
async function findMessages(args: {
  where: { conversationId?: string; messageId?: { in: string[] }; createdTime?: { gte: Date } };
  take?: number;
}): Promise<Row[]> {
  if (args.where.messageId) {
    const wanted = args.where.messageId.in;
    return [...rowsOf.values()].flat().filter((row) => wanted.includes(row.messageId)).sort((a, b) => a.createdTime.getTime() - b.createdTime.getTime());
  }
  const all = (rowsOf.get(args.where.conversationId ?? "") ?? []).filter((r) => !args.where.createdTime || r.createdTime >= args.where.createdTime.gte);
  // Same references, never copies: a copy would run the getter that a test uses to inject a fault.
  const sorted = [...all].sort((a, b) => b.createdTime.getTime() - a.createdTime.getTime() || (a.messageId < b.messageId ? 1 : -1));
  return sorted.slice(0, args.take ?? sorted.length);
}

before(async () => {
  for (const name of ENV) keepEnv[name] = process.env[name];
  // Read when the queue loads: a hold of 0.4 s makes "waits until the cap" a test of milliseconds. The net's own wait is
  // longer than the hold on purpose (2 s here, 120 s in production against a hold of 25 s): with the two equal, "a
  // transcript that lands after the hold and before the net gives up" cannot be told from "the net waits as long as the hold".
  process.env.BOT_MEDIA_HOLD_MAX_MS = "400";
  process.env.BOT_NET_MEDIA_WAIT_MS = "2000";
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const { prisma } = await import("@/lib/db");
  queue = await import("@/lib/bot/replyQueue");

  const tx = {
    $executeRaw: async () => 0,
    appSetting: { findUnique: async () => (globalSwitch === null ? null : { key: "bot_enabled_global", value: globalSwitch }) },
    conversation: { findUnique: async ({ where }: { where: { conversationId: string } }) => conversations.get(where.conversationId) ?? null },
    botReplyAttempt: {
      findFirst: async () => leaseStub,
      findMany: async ({ where }: { where: { replyingToMessageId?: { in: string[] }; sentMessageId?: { in: string[] } } }) => {
        if (where.sentMessageId) return [];
        const ids = where.replyingToMessageId?.in ?? [];
        return attempts.filter((a) => ids.includes(a.replyingToMessageId));
      },
      createMany: async ({ data }: { data: Attempt[] }) => {
        attempts.push(...data.map((d) => ({ ...d })));
        return { count: data.length };
      },
    },
    message: { findMany: findMessages },
  };

  // Delegates are replaced method by method; one loose type for all of them, the test's own stand-in for the client.
  type Delegate = Record<string, unknown>;
  const client = prisma as unknown as { $transaction: unknown; conversation: Delegate; botReplyAttempt: Delegate; writeActionLog: Delegate; messageMedia: Delegate; message: Delegate };
  client.$transaction = async (cb: (t: typeof tx) => unknown) => cb(tx);
  const conversationDelegate = client.conversation;
  conversationDelegate.findUnique = async (args: { where: { conversationId: string }; select?: unknown }) => {
    if (args.select) {
      // refreshThread's pageIdOf. A website conversation has no Page to read, so the read is a no-op.
      readsStarted += 1;
      readsInFlight += 1;
      maxReadsInFlight = Math.max(maxReadsInFlight, readsInFlight);
      try {
        if (gate) await gate;
      } finally {
        readsInFlight -= 1;
      }
      return { pageId: "page-1", platform: "website" };
    }
    // replyToMessage's own lookup: the bot is "switched off" for the chat, so a claimed turn fails its burst at once.
    const found = conversations.get(args.where.conversationId);
    return found ? { ...found, botEnabled: false } : null;
  };
  client.botReplyAttempt.updateMany = async ({ where, data }: { where: { replyingToMessageId: { in: string[] } }; data: { status: string } }) => {
    let count = 0;
    for (const a of attempts) {
      if (where.replyingToMessageId.in.includes(a.replyingToMessageId)) {
        a.status = data.status;
        count += 1;
      }
    }
    return { count };
  };
  client.writeActionLog.findMany = async () => [];
  // message_media, for the reads of loadMediaByMessage (which never throws) and nothing else.
  client.messageMedia.findMany = async ({ where }: { where: { messageId?: { in: string[] } } }) => {
    const step = mediaReads[Math.min(mediaReadCount, mediaReads.length - 1)];
    mediaReadCount += 1;
    const ids = where.messageId?.in;
    const rows = step ? step(mediaRows) : mediaRows;
    return ids ? rows.filter((row) => ids.includes(row.messageId)) : rows;
  };
  // The slab read of loadBurstMedia, and the by-id read of customerTextOnceUnderstood.
  client.message.findMany = findMessages;
});

after(() => {
  const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
  for (const timer of timers?.values() ?? []) clearTimeout(timer);
  timers?.clear();
  console.error = realError;
  console.warn = realWarn;
  for (const name of ENV) {
    if (keepEnv[name] === undefined) delete process.env[name];
    else process.env[name] = keepEnv[name];
  }
});

const skip = { skipGlobalFlag: true } as const;
const timers = () => (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;

// --- A. MUT-5 -------------------------------------------------------------------------------------------------

test("A. a wait because the customer is still typing still carries what the owner answered", async () => {
  // The customer commits; the owner answers ("received"); the customer's next message ("thanks") is inside the quiet
  // window. The claim writes the commitment's owner_answered row (nothing will look at it again) and must hand back what
  // the owner answered, or the sale safety net never runs for it and the order is booked a turn late or never.
  const id = "wait-owner";
  conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
  rowsOf.set(id, [
    { messageId: "w-c2", senderType: "customer", messageText: "გმადლობთ", createdTime: ago(2) },
    { messageId: "w-o1", senderType: "page_human", messageText: "მიღებულია, ხვალ მოგიტანთ", createdTime: ago(40) },
    { messageId: "w-c1", senderType: "customer", messageText: "ვიყიდი, 555000111, თბილისი, ტესტის ქუჩა 1", createdTime: ago(60) },
  ]);
  const outcome = await queue.claimReadyBurst(id, skip);
  assert.equal(outcome.kind, "wait", "w-c2 is still inside the quiet window");
  assert.deepEqual(
    attempts.filter((a) => a.conversationId === id).map((a) => [a.replyingToMessageId, a.status]),
    [["w-c1", "owner_answered"]],
    "the commitment gets its owner_answered row",
  );
  assert.ok(outcome.kind === "wait" && outcome.ownerAnswered, "and the wait hands back what the owner answered, so the safety net can run");
  if (outcome.kind === "wait") {
    assert.deepEqual(outcome.ownerAnswered?.messageIds, ["w-c1"]);
    assert.equal(outcome.ownerAnswered?.ownerText, "მიღებულია, ხვალ მოგიტანთ");
    assert.equal(outcome.ownerAnswered?.awaitingMedia, undefined, "no photo or voice note is being understood");
  }
});

// --- B. MUT-13 ------------------------------------------------------------------------------------------------

test("B1. four thread reads in a row each end in a claim (the in-flight counter is given back)", async () => {
  for (let i = 1; i <= 4; i += 1) {
    const id = `acct-${i}`;
    addChat(id);
    await queue.scheduleBurstReply(id, skip);
    const claimed = await until(() => attempts.some((a) => a.conversationId === id));
    assert.ok(claimed, `read #${i}: the ready burst was claimed (a leaked slot would have armed a retry timer instead)`);
    // Let the (instantly failing) turn end so that activeTurns is back to 0 before the next conversation.
    await until(() => attempts.filter((a) => a.conversationId === id).every((a) => a.status !== "pending"));
    await sleep(30);
  }
  assert.equal(readsStarted, 4, "each of the four conversations had its thread read once");
});

test("B2. three reads in flight turn a fourth conversation away (reads count against the cap)", async () => {
  readsStarted = 0;
  maxReadsInFlight = 0;
  let release!: () => void;
  gate = new Promise<void>((resolve) => (release = resolve));
  for (let i = 1; i <= 3; i += 1) {
    addChat(`cap-${i}`);
    await queue.scheduleBurstReply(`cap-${i}`, skip);
  }
  assert.ok(await until(() => readsInFlight === 3), "three reads are out");
  addChat("cap-4");
  await queue.scheduleBurstReply("cap-4", skip);
  await sleep(150);
  assert.equal(maxReadsInFlight, 3, "the fourth conversation did not start a fourth read");
  assert.ok(timers()?.has("cap-4"), "it was turned away with a retry timer");
  gate = null;
  release();
  await until(() => ["cap-1", "cap-2", "cap-3"].every((id) => attempts.some((a) => a.conversationId === id)));
  assert.ok(["cap-1", "cap-2", "cap-3"].every((id) => attempts.some((a) => a.conversationId === id)), "the three reads end in claims");
  await sleep(50);
});

// --- C. MUT-13 ------------------------------------------------------------------------------------------------

test("C1. a claim whose classification throws still claims, the old way", async () => {
  const bad: Row = {
    messageId: "fb-bad",
    senderType: "page_human",
    createdTime: ago(20),
    get messageText(): string | null {
      throw new Error("injected: classification cannot read this row");
    },
  };
  const older: Row = { messageId: "fb-old", senderType: "customer", messageText: "გამარჯობა", createdTime: ago(40) };
  const id = "fallback-classify";
  const newest = addChat(id, [bad, older], 12);
  logged.length = 0;
  const outcome = await queue.claimReadyBurst(id, skip);
  assert.equal(outcome.kind, "claimed", `outcome: ${outcome.kind}`);
  if (outcome.kind === "claimed") assert.deepEqual(outcome.burst.messageIds, [newest]);
  assert.ok(logged.some((line) => line.includes("telling the owner's messages apart failed")), "the fallback logged why");
});

test("C2. a claim whose media view throws still claims; which fallback ran is in the log", async () => {
  const id = "fallback-media";
  const newest = addChat(id, [], 20);
  const poisoned = [
    {
      get status(): string {
        throw new Error("injected: a media row the renderer cannot read");
      },
      kind: "image",
    },
  ] as unknown as readonly import("@/lib/bot/mediaCore").MediaView[];
  logged.length = 0;
  const outcome = await queue.claimReadyBurst(id, {
    ...skip,
    media: { knownIds: new Set([newest]), byMessage: new Map([[newest, poisoned]]), overdue: false },
  });
  assert.equal(outcome.kind, "claimed", `outcome: ${outcome.kind}`);
  assert.ok(
    logged.some((line) => line.includes("reading a burst's photos and voice notes failed")),
    `the media fallback logged (log: ${JSON.stringify(logged.map((l) => l.slice(0, 70)))})`,
  );
});

// --- D. CLAIM-1 and PT-3 through the claim ----------------------------------------------------------------------

test("D1. the owner's line and a customer message that crossed it inside one Graph second: the question is answered by the bot", async () => {
  // 20 s ago the owner typed (Graph stamps whole seconds); 19.6 s ago the customer, already typing, asked the next question.
  const wholeSecond = new Date(Math.floor((Date.now() - 20_000) / 1000) * 1000);
  const id = "crossing";
  conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
  rowsOf.set(id, [
    { messageId: "x-c1", senderType: "customer", messageText: "მიწოდება?", createdTime: new Date(wholeSecond.getTime() - 25_000) },
    { messageId: "x-o", senderType: "page_human", messageText: "დიახ, გვაქვს", createdTime: wholeSecond },
    { messageId: "x-c2", senderType: "customer", messageText: "და გარანტია?", createdTime: new Date(wholeSecond.getTime() + 400) },
  ]);
  const outcome = await queue.claimReadyBurst(id, skip);
  assert.equal(outcome.kind, "claimed", `outcome: ${outcome.kind}`);
  if (outcome.kind === "claimed") assert.deepEqual(outcome.burst.messageIds, ["x-c2"], "the question that crossed the line is the burst");
  assert.deepEqual(
    attempts.filter((a) => a.conversationId === id).map((a) => [a.replyingToMessageId, a.status]).sort(),
    [["x-c1", "owner_answered"], ["x-c2", "pending"]],
    "the first question is the owner's; the one that crossed it is claimed for the bot, not stamped as answered by the owner",
  );
});

test("D3. a whole-second message in the owner's own second, next to a webhook-stamped fragment: the bot answers it, the owner has the rest, no message is in both or neither (R2-STAMP-1)", async () => {
  // A thread read stored "და მიწოდება?" with Graph's whole second (true time up to .999); its fragment "გაქვთ?" came by
  // webhook at .358, truly before it; the owner's echo is at .514. The claim used to stop at the fragment, which the
  // owner had answered, and never look at the message behind it: no burst, no owner_answered row, no reply.
  const second = Math.floor((Date.now() - 30_000) / 1000) * 1000;
  const id = "one-second";
  conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
  rowsOf.set(id, [
    { messageId: "ss-o", senderType: "page_human", messageText: "კი, გვაქვს", createdTime: new Date(second + 514) },
    { messageId: "ss-ms", senderType: "customer", messageText: "გაქვთ?", createdTime: new Date(second + 358) },
    { messageId: "ss-graph", senderType: "customer", messageText: "და მიწოდება?", createdTime: new Date(second) },
    { messageId: "ss-before", senderType: "customer", messageText: "გამარჯობა, კამერა მაინტერესებს", createdTime: new Date(second - 17_000) },
  ]);
  const outcome = await queue.claimReadyBurst(id, skip);
  assert.equal(outcome.kind, "claimed", `outcome: ${outcome.kind}`);
  if (outcome.kind === "claimed") assert.deepEqual(outcome.burst.messageIds, ["ss-graph"], "the message that may be after the owner's line is the burst");
  assert.deepEqual(
    attempts.filter((a) => a.conversationId === id).map((a) => [a.replyingToMessageId, a.status]).sort(),
    [["ss-before", "owner_answered"], ["ss-graph", "pending"], ["ss-ms", "owner_answered"]],
    "every customer message has exactly one outcome",
  );
});

const voice = (over: Partial<MediaRow>): MediaRow => ({
  id: "mm-v",
  messageId: "v",
  position: 0,
  kind: "audio",
  senderType: "page_human",
  status: "pending",
  reason: null,
  text: null,
  details: null,
  attempts: 1,
  startedAt: new Date(),
  createdAt: new Date(),
  ...over,
});

test("D2. an owner's voice note answers the customer's question through the claim, and a blank row alone does not", async () => {
  const keepMedia = process.env.BOT_MEDIA;
  process.env.BOT_MEDIA = "1";
  try {
    let n = 0;
    for (const [label, media, expected] of [
      ["a voice note being transcribed", (v: string) => [voice({ messageId: v, status: "pending" })], "none"],
      ["a transcribed voice note", (v: string) => [voice({ messageId: v, status: "done", text: "ხვალ მოგიტანთ", details: { speech: "clear" } })], "none"],
      ["a blank Page row with no evidence", () => [], "claimed"],
      ["a photo", (v: string) => [voice({ messageId: v, kind: "image", status: "done", text: "კამერა" })], "claimed"],
      ["a failed transcription", (v: string) => [voice({ messageId: v, status: "failed", reason: "model_failed" })], "claimed"],
    ] as const) {
      // Message ids are unique per case: the attempt table of this stand-in is read by message id alone.
      n += 1;
      const id = `voice-${n}`;
      const question = `ov-${n}-q`;
      const voiceId = `ov-${n}-v`;
      conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
      rowsOf.set(id, [
        { messageId: question, senderType: "customer", messageText: "რა ღირს?", createdTime: ago(30) },
        { messageId: voiceId, senderType: "page_human", messageText: "", createdTime: ago(15) },
      ]);
      const items = media(voiceId);
      const byMessage = new Map<string, import("@/lib/bot/mediaCore").MediaView[]>(items.length > 0 ? [[voiceId, items]] : []);
      const outcome = await queue.claimReadyBurst(id, { ...skip, media: { knownIds: new Set([question, voiceId]), byMessage } });
      assert.equal(outcome.kind, expected, label);
      const statuses = attempts.filter((a) => a.conversationId === id).map((a) => a.status);
      assert.deepEqual(statuses, [expected === "none" ? "owner_answered" : "pending"], label);
      // The net is told that the owner answered by voice, and never what a machine heard in it.
      if (outcome.kind === "none") assert.equal(outcome.ownerAnswered?.ownerText, "[voice message]", label);
    }
  } finally {
    if (keepMedia === undefined) delete process.env.BOT_MEDIA;
    else process.env.BOT_MEDIA = keepMedia;
  }
});

// --- E. MEDIA-1 ------------------------------------------------------------------------------------------------

test("E1. a voice note still being transcribed when the owner answers: the claim says the net must wait for it", async () => {
  const keepMedia = process.env.BOT_MEDIA;
  process.env.BOT_MEDIA = "1";
  try {
    const id = "owner-voice-wait";
    conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
    rowsOf.set(id, [
      { messageId: "ew-c0", senderType: "customer", messageText: "გამარჯობა, კამერა მაინტერესებს", createdTime: ago(34) },
      { messageId: "ew-v", senderType: "customer", messageText: "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", createdTime: ago(2.3) },
      { messageId: "ew-o", senderType: "page_human", messageText: "გასაგებია, მისამართი?", createdTime: ago(0.3) },
    ]);
    const pending: import("@/lib/bot/mediaCore").MediaView = voice({ messageId: "ew-v", senderType: "customer", status: "pending" });
    const outcome = await queue.claimReadyBurst(id, { ...skip, media: { knownIds: new Set(["ew-c0", "ew-v", "ew-o"]), byMessage: new Map([["ew-v", [pending]]]) } });
    assert.equal(outcome.kind, "none");
    const answered = outcome.kind === "none" ? outcome.ownerAnswered : undefined;
    assert.deepEqual(answered?.messageIds, ["ew-c0", "ew-v"], "the owner's line answered both");
    assert.equal(answered?.awaitingMedia, true, "one of them is a voice note that is still being understood");
    assert.ok(answered?.customerText.includes("[voice message]") && !answered.customerText.includes("auto-transcribed"), answered?.customerText);

    // A chat with nothing pending pays nothing: no flag.
    const quiet = "owner-no-voice";
    conversations.set(quiet, { conversationId: quiet, botEnabled: true, participantPsid: `${quiet}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
    rowsOf.set(quiet, [
      { messageId: "q-c", senderType: "customer", messageText: "რა ღირს?", createdTime: ago(30) },
      { messageId: "q-o", senderType: "page_human", messageText: "250 ლარი", createdTime: ago(10) },
    ]);
    const plain = await queue.claimReadyBurst(quiet, { ...skip, media: { knownIds: new Set(["q-c", "q-o"]), byMessage: new Map() } });
    assert.equal(plain.kind === "none" ? plain.ownerAnswered?.awaitingMedia : "wrong outcome", undefined);
  } finally {
    if (keepMedia === undefined) delete process.env.BOT_MEDIA;
    else process.env.BOT_MEDIA = keepMedia;
  }
});

test("E2. the net reads the transcript once it lands: the same messages, rendered again from fresh rows", async (t) => {
  const keepMedia = { media: process.env.BOT_MEDIA, voice: process.env.BOT_MEDIA_VOICE };
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_VOICE = "1";
  const clock = fakeClock(t);
  try {
    const rows: Row[] = [
      { messageId: "tx-c0", senderType: "customer", messageText: "გამარჯობა, კამერა მაინტერესებს", createdTime: ago(34) },
      { messageId: "tx-v", senderType: "customer", messageText: "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", createdTime: ago(2.3) },
    ];
    rowsOf.set("transcript-wait", rows);
    const answered = {
      messageIds: ["tx-c0", "tx-v"],
      customerText: "გამარჯობა, კამერა მაინტერესებს\n[voice message]",
      ownerMessageId: "tx-o",
      ownerText: "გასაგებია, მისამართი?",
      awaitingMedia: true,
    };
    // The row is pending at the first look, pending at the second, done at the third.
    const heard = voice({ messageId: "tx-v", senderType: "customer", status: "done", text: "ვიყიდი, გიორგი, თბილისი, ვაკე", details: { speech: "clear" } });
    mediaReads = [
      () => [voice({ messageId: "tx-v", senderType: "customer", status: "pending" })],
      () => [voice({ messageId: "tx-v", senderType: "customer", status: "pending" })],
      () => [heard],
    ];
    mediaReadCount = 0;
    const { value: text } = await clock.finish(queue.customerTextOnceUnderstood(answered));
    assert.ok(text.includes("(voice message, auto-transcribed) ვიყიდი, გიორგი, თბილისი, ვაკე"), text);
    assert.ok(text.startsWith("გამარჯობა, კამერა მაინტერესებს"), "the customer's earlier words come first, in time order");
    assert.ok(!text.includes("[voice message]"), "the placeholder is gone");
    // It looks again until the row is done and not one time more.
    assert.equal(mediaReadCount, 3, "waited for the transcript only: the row was pending twice and done the third time");

    // A transcript that never comes: the wait ends at the NET's own limit (2 s here, 120 s in production) and the text is what it was.
    // That limit is not the customer's hold (0.4 s here, 25 s in production): the net holds no lease and no turn slot (R2-NET-1).
    mediaReads = [() => [voice({ messageId: "tx-v", senderType: "customer", status: "pending" })]];
    mediaReadCount = 0;
    const { value: unchanged, tookMs } = await clock.finish(queue.customerTextOnceUnderstood(answered));
    assert.equal(queue.NET_MEDIA_WAIT_MS, 2_000, "this file's net wait: BOT_NET_MEDIA_WAIT_MS read at load");
    assert.ok(tookMs >= 2_000 && tookMs < 2_000 + 250, `${tookMs} fake ms: the net's own limit (2 s here), not the hold's 0.4 s, and not forever`);
    assert.ok(mediaReadCount > 5, `it kept looking all that time (${mediaReadCount} reads)`);
    assert.ok(unchanged.includes("[voice message]"), unchanged);

    // Never throws: a read that fails leaves the text it was given.
    mediaReads = [
      () => {
        throw new Error("injected: the media table cannot be read");
      },
    ];
    // loadMediaByMessage swallows it (no rows); the message read below then fails instead.
    const original = rowsOf.get("transcript-wait");
    rowsOf.delete("transcript-wait");
    assert.equal(await queue.customerTextOnceUnderstood(answered), answered.customerText, "nothing found: the text it was given");
    if (original) rowsOf.set("transcript-wait", original);
  } finally {
    t.mock.timers.reset();
    mediaReads = [];
    for (const [name, value] of [["BOT_MEDIA", keepMedia.media], ["BOT_MEDIA_VOICE", keepMedia.voice]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("E3. a transcript that lands after the customer's hold and inside the net's own wait is still read (R2-NET-1)", async (t) => {
  // A first transcription attempt that runs into its limit (8 s to download, 18 s for the model) and a retry that then
  // succeeds ends about 27-46 s after the job starts; the customer's hold is 25 s. The net waited only as long as the
  // hold, gave up on "[voice message]", and nothing looks at a stamped message again: a sale the customer dictated and
  // the owner answered by hand had no order and no demand row, on exactly the days the provider was slow.
  const keepMedia = { media: process.env.BOT_MEDIA, voice: process.env.BOT_MEDIA_VOICE };
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_VOICE = "1";
  const clock = fakeClock(t);
  try {
    assert.ok(queue.NET_MEDIA_WAIT_MS > queue.MEDIA_HOLD_MAX_MS, "the net waits longer than a customer would");
    rowsOf.set("late-transcript", [
      { messageId: "lt-v", senderType: "customer", messageText: "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", createdTime: ago(2.3) },
    ]);
    const answered = { messageIds: ["lt-v"], customerText: "[voice message]", ownerMessageId: "lt-o", ownerText: "გასაგებია, მისამართი?", awaitingMedia: true };
    const heard = voice({ messageId: "lt-v", senderType: "customer", status: "done", text: "ვიყიდი, გიორგი, თბილისი, ვაკე", details: { speech: "clear" } });
    // Pending until 1 s from now: 0.6 s after the hold of this file (0.4 s) is over, and 1 s before the net's wait (2 s) is.
    const doneAt = Date.now() + 1_000;
    mediaReads = [() => [Date.now() >= doneAt ? heard : voice({ messageId: "lt-v", senderType: "customer", status: "pending" })]];
    mediaReadCount = 0;
    const { value: text, tookMs } = await clock.finish(queue.customerTextOnceUnderstood(answered));
    assert.ok(text.includes("(voice message, auto-transcribed) ვიყიდი, გიორგი, თბილისი, ვაკე"), `the transcript that landed after the hold: ${text}`);
    assert.ok(!text.includes("[voice message]"), text);
    assert.ok(tookMs >= 1_000 && tookMs < 1_000 + 250, `${tookMs} fake ms: it stopped waiting when the row was done, well after the hold's 0.4 s and well before its own 2 s`);
  } finally {
    t.mock.timers.reset();
    mediaReads = [];
    rowsOf.delete("late-transcript");
    for (const [name, value] of [["BOT_MEDIA", keepMedia.media], ["BOT_MEDIA_VOICE", keepMedia.voice]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// --- F. PT-4 ---------------------------------------------------------------------------------------------------

test("F1. a wait on media is armed for the end of the hold, not for the row's own 30 s deadline, and the burst is claimed then", async (t) => {
  const keepMedia = { media: process.env.BOT_MEDIA, voice: process.env.BOT_MEDIA_VOICE };
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_VOICE = "1";
  // The timer's own claim reads the global switch (only a call made with the seam skips it).
  globalSwitch = true;
  const clock = fakeClock(t);
  try {
    assert.equal(queue.MEDIA_HOLD_MAX_MS, 400, "this file's hold: BOT_MEDIA_HOLD_MAX_MS read at load");
    const id = "hold-timer";
    conversations.set(id, { conversationId: id, botEnabled: true, participantPsid: `${id}-psid`, platform: "facebook", pageId: "page-1", participantName: "Nino Beridze" });
    rowsOf.set(id, [{ messageId: "ht-v", senderType: "customer", messageText: "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", createdTime: ago(10) }]);
    // A row being understood right now, as far as the rows can tell: its own deadline is 30 s away.
    mediaReads = [() => [voice({ messageId: "ht-v", senderType: "customer", status: "pending", startedAt: new Date(), createdAt: new Date() })]];
    mediaReadCount = 0;
    const clocks = (globalThis as unknown as { __tnluMediaWaitSince?: Map<string, number> }).__tnluMediaWaitSince;
    clocks?.delete(id);
    await queue.scheduleBurstReply(id, skip);
    const since = clocks?.get(id);
    assert.ok(typeof since === "number", "the hold clock started with the first wait on media");
    // The delay the timer was armed with: when it is due, on the fake clock, less now. (A real timer's own field is read
    // for it elsewhere in this file; this one has no idle time but a time it runs at.)
    const timer = timers()?.get(id) as unknown as { runAt?: number } | undefined;
    assert.ok(timer, "a timer is armed");
    const armedFor = (timer?.runAt ?? Infinity) - Date.now();
    assert.ok(armedFor <= 400 + 50, `armed for ${armedFor} ms: the end of the hold, not the 30 s deadline of the row`);
    assert.equal(queue.mediaHoldEndsAt(id), since! + 400);
    assert.equal(attempts.filter((a) => a.conversationId === id).length, 0, "nothing is claimed while the hold runs");

    // The hold is not over a millisecond before its end, and the timer is not due either: nothing is claimed.
    clock.tick(armedFor - 1);
    await flush();
    assert.equal(attempts.filter((a) => a.conversationId === id).length, 0, "still held, a millisecond before the end of the hold");
    // When the timer fires the hold is over: the burst is claimed with what is known, not held for another 30 s.
    clock.tick(1);
    assert.ok(await flushUntil(() => attempts.some((a) => a.conversationId === id)), "the burst was claimed by the timer at the end of the hold");
    const claimedAt = attempts.find((a) => a.conversationId === id)!.createdAt.getTime();
    assert.equal(claimedAt - since!, 400, "claimed at the end of the hold, to the millisecond on the fake clock");
    assert.equal(clocks?.has(id), false, "and the hold clock is gone with the wait");
    await flushUntil(() => attempts.filter((a) => a.conversationId === id).every((a) => a.status !== "pending"));
  } finally {
    t.mock.timers.reset();
    globalSwitch = null;
    mediaReads = [];
    for (const [name, value] of [["BOT_MEDIA", keepMedia.media], ["BOT_MEDIA_VOICE", keepMedia.voice]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// --- G. R2-TUNABLE-1 -------------------------------------------------------------------------------------------

test("G. a wait whose wake is not a number arms the retry delay, never a timer of one millisecond", async () => {
  // The claim answers "a turn is in flight, look again when its lease ends" with a wake computed from the attempt's own
  // time. A time that cannot be read makes that wake an Invalid Date and the delay NaN, and setTimeout(fn, NaN) fires after 1 ms:
  // a claim transaction per millisecond for as long as it lasts (685 in 1.5 s for one chat, measured with a quiet window of
  // "abc"; the knobs now refuse such a value, so this is the guard behind them, for whatever else feeds the delay).
  const id = "nan-wake";
  addChat(id);
  leaseStub = { createdAt: new Date(Number.NaN) };
  try {
    await queue.scheduleBurstReply(id, skip);
    const timer = timers()?.get(id) as (NodeJS.Timeout & { _idleTimeout?: number }) | undefined;
    assert.ok(timer, "a timer is armed");
    assert.equal(timer?._idleTimeout, 5_000, `armed for ${timer?._idleTimeout} ms: the retry delay of a wait that cannot say when to look again`);
  } finally {
    leaseStub = null;
    const armed = timers()?.get(id);
    if (armed) clearTimeout(armed);
    timers()?.delete(id);
  }
});
