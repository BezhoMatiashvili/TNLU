import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { PageKind } from "@/lib/bot/pageRows";
import { resetThreadSenderWarning, senderLabel, SENDER_LABEL, threadPageKinds, type ThreadSenderDeps } from "./threadSenders";

// The conversation page used to put "You" under every message the Page sent. Meta's own lines ("X replied to
// an ad.", the ad greeting, an ad question's automatic answer) and the messages Claude sent for the owner are
// stored as `page_human` like his own typed replies, so the owner read lines he never wrote as his own. The
// page now asks the bot's own classification (lib/bot/pageRows.ts classifyPageRows) who each Page row came from.

const BASE = Date.parse("2026-11-05T10:00:00.000Z");
const at = (seconds: number) => new Date(BASE + Math.round(seconds * 1000));
const row = (messageId: string, senderType: string, text: string | null, seconds: number) => ({ messageId, senderType, messageText: text, createdTime: at(seconds) });

const CHAT = { conversationId: "t_1", participantName: "Nino Beridze" };

type Calls = { botReplyIds: string[][]; broadcastIds: { conversationId: string; since: Date }[] };
function deps(over: { botReplyIds?: string[]; broadcastIds?: string[]; fail?: "botReplyIds" | "broadcastIds" } = {}): { deps: ThreadSenderDeps; calls: Calls } {
  const calls: Calls = { botReplyIds: [], broadcastIds: [] };
  return {
    calls,
    deps: {
      async botReplyIds(messageIds) {
        calls.botReplyIds.push([...messageIds]);
        if (over.fail === "botReplyIds") throw new Error("the reply log could not be read");
        return over.botReplyIds ?? [];
      },
      async broadcastIds(conversationId, since) {
        calls.broadcastIds.push({ conversationId, since });
        if (over.fail === "broadcastIds") throw new Error("the audit log could not be read");
        return new Set(over.broadcastIds ?? []);
      },
    },
  };
}

const realError = console.error;
let logged: string[] = [];
beforeEach(() => {
  resetThreadSenderWarning();
  logged = [];
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
});
afterEach(() => {
  console.error = realError;
});

test("the label of a message: the owner's own line is 'You', Meta's is 'Meta (automatic)', Claude's is 'Sent via Claude', the bot's is 'Bot'", () => {
  const labels: [string, PageKind | undefined, string][] = [
    ["page_human", "owner", "You"],
    ["page_human", "notice", "Meta (automatic)"],
    ["page_human", "automation", "Meta (automatic)"],
    ["page_human", "broadcast", "Sent via Claude"],
    ["page_human", "bot", "Bot"],
    ["page_bot", "bot", "Bot"],
    ["customer", undefined, "Customer"],
  ];
  for (const [senderType, kind, expected] of labels) assert.equal(senderLabel(senderType, kind), expected, `${senderType} / ${kind}`);
});

test("with no classification the labels are exactly what the page showed before", () => {
  assert.deepEqual(
    ["customer", "page_human", "page_bot", "something_else"].map((senderType) => senderLabel(senderType)),
    ["Customer", "You", "Bot", "something_else"],
  );
  assert.deepEqual(SENDER_LABEL, { customer: "Customer", page_human: "You", page_bot: "Bot" });
  // A kind this build does not know falls back the same way instead of printing "undefined".
  assert.equal(senderLabel("page_human", "from_the_future" as PageKind), "You");
  // A customer row is the customer's whatever a stray entry says.
  assert.equal(senderLabel("customer", "owner"), "Customer");
});

test("a thread read: who each Page row came from, by the same rules the bot answers by", async () => {
  const messages = [
    row("n1", "page_human", "Nino Beridze replied to an ad.", 0),
    row("g1", "page_human", "გამარჯობა Nino! 👋 მზის პანელიანი 4G კამერა — 250₾ რით შეგვიძლია დაგეხმაროთ?", 1),
    row("c1", "customer", "ფასი რა არის?", 2.4),
    row("b1", "page_bot", "250 ₾", 8.1),
    row("bc1", "page_human", "მხოლოდ დღეს 220 ₾", 100),
    row("c2", "customer", "მაშინ ვიყიდი", 130.4),
    row("o1", "page_human", "კი, ხვალ მოგიტანთ", 160),
    row("x1", "page_human", "კარგი, დავაფორმოთ", 170.2), // the bot's reply, stored as the Page's: the reply log knows it
  ];
  const { deps: reads, calls } = deps({ botReplyIds: ["x1"], broadcastIds: ["bc1"] });
  const kinds = await threadPageKinds(CHAT, messages, reads);
  const labelOf = (id: string) => senderLabel(messages.find((m) => m.messageId === id)!.senderType, kinds.get(id));
  assert.deepEqual(
    messages.map((m) => [m.messageId, labelOf(m.messageId)]),
    [
      ["n1", "Meta (automatic)"],
      ["g1", "Meta (automatic)"],
      ["c1", "Customer"],
      ["b1", "Bot"],
      ["bc1", "Sent via Claude"],
      ["c2", "Customer"],
      ["o1", "You"],
      ["x1", "Bot"],
    ],
  );
  // At most two reads beyond the thread itself: the reply log for the Page's unattributed rows, the audit log for Claude's sends.
  assert.equal(calls.botReplyIds.length, 1);
  assert.deepEqual(calls.botReplyIds[0]!.sort(), ["bc1", "g1", "n1", "o1", "x1"], "only the rows that could be the bot's: the Page's, not the bot's own and not the customer's");
  assert.equal(calls.broadcastIds.length, 1);
  assert.equal(calls.broadcastIds[0]!.conversationId, "t_1");
  assert.equal(calls.broadcastIds[0]!.since.getTime(), at(0).getTime(), "from the first Page row on");
});

test("without the audit ids Claude's message reads as the owner's, as it did before: the ids are what make it 'Sent via Claude'", async () => {
  const messages = [row("c0", "customer", "ფასი?", 0.4), row("b1", "page_bot", "250 ₾", 6.1), row("bc1", "page_human", "მხოლოდ დღეს 220 ₾", 100)];
  const without = await threadPageKinds(CHAT, messages, deps().deps);
  assert.equal(senderLabel("page_human", without.get("bc1")), "You");
  const withIds = await threadPageKinds(CHAT, messages, deps({ broadcastIds: ["bc1"] }).deps);
  assert.equal(senderLabel("page_human", withIds.get("bc1")), "Sent via Claude");
});

test("a thread with nothing the Page left unattributed costs no query at all", async () => {
  const { deps: reads, calls } = deps();
  const kinds = await threadPageKinds(CHAT, [row("c1", "customer", "გამარჯობა", 0), row("b1", "page_bot", "გამარჯობა 😊", 5), row("c2", "customer", "ფასი?", 30)], reads);
  assert.equal(kinds.size, 0);
  assert.deepEqual([calls.botReplyIds.length, calls.broadcastIds.length], [0, 0]);
  const empty = await threadPageKinds(CHAT, [], reads);
  assert.equal(empty.size, 0);
  assert.deepEqual([calls.botReplyIds.length, calls.broadcastIds.length], [0, 0]);
});

test("any failure of a read falls back to today's labels, logs once and never throws", async () => {
  const messages = [row("c1", "customer", "ფასი?", 0.4), row("n1", "page_human", "Nino Beridze replied to an ad.", 1), row("o1", "page_human", "კი", 60)];
  for (const fail of ["botReplyIds", "broadcastIds"] as const) {
    const kinds = await threadPageKinds(CHAT, messages, deps({ fail }).deps);
    assert.equal(kinds.size, 0, `${fail} failed: no classification at all, not half of one`);
    assert.deepEqual(messages.map((m) => senderLabel(m.senderType, kinds.get(m.messageId))), ["Customer", "You", "You"], "today's labels");
  }
  assert.equal(logged.length, 1, `once for the process, not once per page view: ${logged.join(" | ")}`);
  assert.match(logged[0]!, /conversation thread/);

  // A read that throws before it returns a promise is a failure too.
  const synchronous: ThreadSenderDeps = {
    botReplyIds: () => {
      throw new Error("thrown at once");
    },
    broadcastIds: async () => new Set(),
  };
  assert.equal((await threadPageKinds(CHAT, messages, synchronous)).size, 0);
});

test("a row the classification cannot be built for does not take the thread down", async () => {
  // A malformed row (no time) must not become an error page: the whole read falls back.
  const broken = [row("c1", "customer", "ფასი?", 0.4), { messageId: "o1", senderType: "page_human", messageText: "კი", createdTime: null as unknown as Date }];
  const kinds = await threadPageKinds(CHAT, broken, deps().deps);
  assert.equal(kinds.size, 0);
  assert.equal(senderLabel("page_human", kinds.get("o1")), "You");
});
