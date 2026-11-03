import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT_CATEGORIES, CHAT_FLAGS } from "./categories";
import { countLabels, earlierOrderNumbersOf, labellingOf, labelsWhere, orderNumbersOf, resolveLabelWindow, tbilisiTime, toItem } from "./read";

// 2026-11-03 01:30 in Tbilisi: still 2 Nov in UTC.
const NOW = new Date("2026-11-02T21:30:00Z");

test("windows are Tbilisi days on the chat's last message, both ends inclusive", () => {
  assert.deepEqual(resolveLabelWindow({}, NOW, null), { from: null, to: null, gte: null, lt: null });
  const month = resolveLabelWindow({}, NOW, 30);
  assert.deepEqual([month.from, month.to], ["2026-10-05", "2026-11-03"]);
  assert.deepEqual(month.gte, new Date("2026-10-04T20:00:00Z"));
  assert.deepEqual(month.lt, new Date("2026-11-03T20:00:00Z"), "until is inclusive: up to the next Tbilisi midnight");
  const week = resolveLabelWindow({ days: 7, until: "2026-10-31" }, NOW, 30);
  assert.deepEqual([week.from, week.to], ["2026-10-25", "2026-10-31"]);
  assert.deepEqual([resolveLabelWindow({ since: "2026-10-01" }, NOW, null).from, resolveLabelWindow({ since: "2026-10-01" }, NOW, null).to], ["2026-10-01", "2026-11-03"]);
  const upTo = resolveLabelWindow({ until: "2026-10-01" }, NOW, null);
  assert.deepEqual([upTo.from, upTo.to], [null, "2026-10-01"]);
  assert.throws(() => resolveLabelWindow({ since: "2026-02-30" }, NOW, null), /since must be a Tbilisi date/);
  assert.throws(() => resolveLabelWindow({ until: "yesterday" }, NOW, null), /until must be/);
  assert.throws(() => resolveLabelWindow({ since: "2026-11-02", until: "2026-11-01" }, NOW, null), /after until/);
  assert.throws(() => resolveLabelWindow({ days: 0 }, NOW, 30), /days must be/);
});

test("the where-clause leaves Home's test chats out and filters category, flag and days", () => {
  const window = resolveLabelWindow({ since: "2026-11-01", until: "2026-11-01" }, NOW, null);
  assert.deepEqual(labelsWhere({ category: "hot_lead", flag: "needsReply", window, exclusions: { conversationIds: ["t_owner"], orderRefs: [148] } }), {
    category: "hot_lead",
    flags: { has: "needsReply" },
    lastMessageAt: { gte: new Date("2026-10-31T20:00:00Z"), lt: new Date("2026-11-01T20:00:00Z") },
    NOT: [
      { conversationId: { startsWith: "verify-" } },
      { conversationId: { startsWith: "verify:" } },
      { conversationId: { startsWith: "web:verify-" } },
      { conversationId: { in: ["t_owner"] } },
    ],
  });
  const open = labelsWhere({ window: resolveLabelWindow({}, NOW, null), exclusions: { conversationIds: [], orderRefs: [] } });
  assert.deepEqual(Object.keys(open), ["NOT"]);
});

test("counts: every category and flag (zeros too), unknown categories kept, issues include buyers' problems", () => {
  const counts = countLabels([
    { category: "sale_delivered", flags: ["issue", "leftPhone"] },
    { category: "sale_booked", flags: [] },
    { category: "issue", flags: [] },
    { category: "hot_lead", flags: ["needsReply"] },
    { category: "hot_lead", flags: ["leftPhone"] },
    { category: "future_stage", flags: [] },
  ]);
  assert.deepEqual(counts.byCategory.map((c) => c.category), [...CHAT_CATEGORIES, "future_stage"]);
  assert.equal(counts.byCategory.find((c) => c.category === "hot_lead")!.chats, 2);
  assert.equal(counts.byCategory.find((c) => c.category === "sale_booked")!.label, "Sale · booked");
  assert.equal(counts.byCategory.find((c) => c.category === "support")!.chats, 0);
  assert.deepEqual(counts.byFlag.map((f) => f.flag), [...CHAT_FLAGS]);
  assert.equal(counts.byFlag.find((f) => f.flag === "leftPhone")!.chats, 2);
  assert.equal(counts.issues, 2);
});

test("a listed label: Tbilisi time, the customer's name, order numbers read leniently", () => {
  assert.equal(tbilisiTime(new Date("2026-11-02T21:30:00Z")), "2026-11-03 01:30");
  // A label written before episodes stored the bare orders array.
  assert.deepEqual(orderNumbersOf([{ orderNumber: 151, status: "pending", totalGel: 250 }, { orderNumber: "x" }, null, 7]), [151]);
  assert.deepEqual(orderNumbersOf({ orderNumber: 1 }), []);
  const stored = { episodeStart: "2026-11-01T08:00:00.000Z", orders: [{ orderNumber: 161, status: "pending", totalGel: 250 }], earlierOrderNumbers: [120, "x", 2.5] };
  assert.deepEqual(orderNumbersOf(stored), [161]);
  assert.deepEqual(earlierOrderNumbersOf(stored), [120]);
  assert.deepEqual(earlierOrderNumbersOf([{ orderNumber: 151 }]), []);
  const row = {
    conversationId: "t_1",
    category: "sale_booked",
    flags: ["leftPhone"],
    productInterest: "solar_4g",
    lastMessageAt: new Date("2026-11-01T08:05:00Z"),
    orderFacts: [{ orderNumber: 151, status: "pending", totalGel: 250 }] as unknown,
    conversation: { participantName: "Nino" },
  };
  assert.deepEqual(toItem(row), {
    conversationId: "t_1",
    participantName: "Nino",
    category: "sale_booked",
    flags: ["leftPhone"],
    productInterest: "solar_4g",
    lastMessageAt: "2026-11-01 12:05",
    orderNumbers: [151],
  });
  // A returning buyer: the orders from before come along, only when there are some.
  assert.deepEqual(toItem({ ...row, orderFacts: stored }).orderNumbers, [161]);
  assert.deepEqual(toItem({ ...row, orderFacts: stored }).earlierOrders, [120]);
});

test("the owner's switch as summarize_chat_labels reports it", () => {
  assert.deepEqual(labellingOf({ enabled: true, changedAt: null, changedBy: null }), { switchedOn: true, changedBy: null, changedAt: null });
  assert.deepEqual(labellingOf({ enabled: false, changedAt: "2026-11-03T10:05:00.000Z", changedBy: "mcp" }), {
    switchedOn: false,
    changedBy: "mcp",
    changedAt: "2026-11-03 14:05",
  });
  assert.equal(labellingOf({ enabled: false, changedAt: "not a date", changedBy: "mcp" }).changedAt, null);
});
