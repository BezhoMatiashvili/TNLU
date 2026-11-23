import { test } from "node:test";
import assert from "node:assert/strict";
import { botHealthFromRows, buildBotView, coverageFromRows, coverageSegments, coverageTotal } from "./bot";
import { HOME_LABELS } from "./labels";

test("coverage folds status rows; an unknown status is kept, not dropped", () => {
  const c = coverageFromRows([
    { status: "sent", n: 40 },
    { status: "sent_fallback", n: 3 },
    { status: "failed", n: 2 },
    { status: "stuck", n: 1 },
    { status: "abandoned", n: 1 },
    { status: "blocked_by_meta", n: 14 },
    { status: "owner_answered", n: 7 },
    { status: "none", n: 5 },
    { status: null, n: 1 },
    { status: "a_new_status", n: 2 },
  ]);
  assert.equal(c.sent, 40);
  assert.equal(c.owner_answered, 7);
  assert.equal(c.none, 6);
  assert.equal(c.other, 2);
  assert.equal(coverageTotal(c), 76);
  const segments = coverageSegments(c);
  assert.deepEqual(
    segments.map((s) => [s.key, s.value, s.tone]),
    [
      ["sent", 40, "primary"],
      ["sent_fallback", 3, "secondary"],
      ["failed", 4, "negative"],
      ["owner_answered", 7, "muted"],
      ["blocked_by_meta", 14, "muted"],
      ["none", 8, "muted"],
    ],
  );
  assert.equal(
    segments.reduce((s, x) => s + x.value, 0),
    coverageTotal(c),
    "every message lands in exactly one segment",
  );
});

test("answered by the owner is its own segment with its own label, never part of 'no reply recorded'", () => {
  const c = coverageFromRows([{ status: "owner_answered", n: 3 }, { status: "sent", n: 1 }]);
  assert.equal(c.other, 0, "a known status");
  const segments = coverageSegments(c);
  const owner = segments.find((s) => s.key === "owner_answered");
  assert.deepEqual([owner?.value, owner?.label], [3, HOME_LABELS.bot.statuses.owner_answered]);
  assert.equal(segments.find((s) => s.key === "none")?.value, 0);
  assert.equal(segments.find((s) => s.key === "failed")?.value, 0, "not a failure");
});

test("bot health: the bot's own failures in the last day, Meta's blocks against the week before", () => {
  const health = botHealthFromRows([
    { status: "failed", recent: true, n: 2 },
    { status: "stuck", recent: true, n: 1 },
    { status: "failed", recent: false, n: 9 },
    { status: "sent", recent: true, n: 30 },
    // Left to the owner on purpose: never a failure, so it never raises the To-do.
    { status: "owner_answered", recent: true, n: 6 },
    { status: "blocked_by_meta", recent: true, n: 3 },
    { status: "blocked_by_meta", recent: false, n: 14 },
  ]);
  assert.deepEqual(health, { failures24h: 3, blocked24h: 3, blockedDailyAvgPrior7d: 2 });
});

test("bot view: summary, comment replies and JSON-safe", () => {
  const vm = buildBotView(coverageFromRows([{ status: "sent", n: 5 }, { status: "none", n: 1 }]), { sent: 2, failed: 1 });
  assert.equal(vm.total, 6);
  assert.equal(vm.summary, HOME_LABELS.bot.summary(5, 6));
  assert.deepEqual(vm.comments, { total: 3, sent: 2, text: HOME_LABELS.bot.comments(2) });
  assert.equal(vm.empty, false);
  assert.deepEqual(JSON.parse(JSON.stringify(vm)), vm);
  assert.equal(buildBotView(coverageFromRows([]), {}).empty, true);
});
