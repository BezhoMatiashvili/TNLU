import { test } from "node:test";
import assert from "node:assert/strict";
import { CATEGORY_KA, CATEGORY_TEXT, CHAT_CATEGORIES, FLAG_TEXT, isIssue } from "@/lib/chatLabels/categories";
import {
  CATEGORY_FILTERS,
  CHAT_ISSUES_HREF,
  CHAT_LABEL_PERIOD,
  CONVERSATIONS_RANGE_DAYS,
  ISSUES_FILTER,
  buildChatLabelsView,
  categoryBadge,
  chatIssuesOf,
  chatLabelWindow,
  conversationsHref,
  detailBadges,
  filterText,
  flagBadge,
  formatTbilisiDay,
  labelWhere,
  listBadges,
  parseCategoryFilter,
  summarizeChatLabels,
  type ChatLabelRow,
} from "./chatLabels";
import { makeIsTestConversation } from "./filters";
import { HOME_LABELS } from "./labels";

// Tuesday 3 Nov 2026, 14:00 in Tbilisi.
const NOW = new Date("2026-11-03T10:00:00Z");

test("the window is Home's 7 დღე: Tbilisi midnight six days back, up to now", () => {
  const w = chatLabelWindow(NOW);
  assert.equal(w.gte.toISOString(), "2026-10-27T20:00:00.000Z", "28 Oct 00:00 in Tbilisi");
  assert.equal(w.lt.toISOString(), NOW.toISOString());
  assert.equal(CHAT_LABEL_PERIOD, "7d");
  // The Georgian copy hardcodes the number; keep it in step with the window.
  assert.match(HOME_LABELS.chats.summary(1), /ბოლო 7 დღე/);
  assert.match(HOME_LABELS.todo.kinds.chat_issues.hint, /7 დღე/);
  assert.equal(CONVERSATIONS_RANGE_DAYS, 7);
});

let seq = 0;
function row(category: string, flags: string[] = [], lastMessageAt = "2026-11-01T12:00:00Z", conversationId?: string): ChatLabelRow {
  seq += 1;
  return { conversationId: conversationId ?? `t_${seq}`, category, flags, lastMessageAt: new Date(lastMessageAt) };
}

test("summary: counts by category, issues include a sale whose customer reported a problem, tests left out", () => {
  const rows = [
    row("sale_delivered"),
    row("sale_delivered", ["issue", "needsReply"]), // a sale with a complaint still waiting: an issue
    row("sale_booked", ["leftPhone"]),
    row("hot_lead", ["leftPhone"]),
    row("hot_lead"),
    row("issue"),
    row("issue", ["issue"]), // counted once
    row("request", ["priceObjection"]),
    row("other"),
    row("teleported"), // a category from a newer labeler: no row to sit in, left out of the total
    row("hot_lead", [], "2026-10-27T19:59:59Z"), // 27 Oct 23:59 Tbilisi: before the window
    row("hot_lead", [], "2026-10-27T20:00:00Z"), // 28 Oct 00:00 Tbilisi: in
    row("hot_lead", [], NOW.toISOString()), // exactly now: out
    row("issue", ["needsReply"], "2026-11-02T08:00:00Z", "verify-bundle-1"),
    row("sale_delivered", [], "2026-11-02T08:00:00Z", "t_owner"),
  ];
  const summary = summarizeChatLabels(rows, chatLabelWindow(NOW), makeIsTestConversation(["t_owner"]));
  assert.deepEqual(summary.byCategory, {
    sale_delivered: 2,
    sale_booked: 1,
    cancelled_lost: 0,
    hot_lead: 3,
    request: 1,
    issue: 2,
    support: 0,
    other: 1,
  });
  assert.equal(summary.total, 10);
  assert.equal(
    summary.total,
    Object.values(summary.byCategory).reduce((a, b) => a + b, 0),
    "the rows add up to the total",
  );
  assert.equal(summary.issues, 3, "issue ×2 + the delivered sale with a complaint");
  assert.equal(summary.issuesAwaitingReply, 1);
  assert.deepEqual(chatIssuesOf(summary), { count: 3, awaitingReply: 1 });
});

test("Home view: every category listed in contract order, sold and booked apart, links only where there are chats", () => {
  const summary = summarizeChatLabels(
    [row("sale_delivered"), row("sale_booked"), row("sale_booked"), row("hot_lead"), row("support", ["issue"])],
    chatLabelWindow(NOW),
    makeIsTestConversation(),
  );
  const vm = buildChatLabelsView(summary, true);
  assert.equal(vm.emptyText, null);
  assert.equal(vm.summary, "ბოლო 7 დღე: 5 დასრულებული ჩატი");
  assert.deepEqual(
    vm.stages.map((s) => [s.key, s.label, s.count, s.href ?? null]),
    CHAT_CATEGORIES.map((c) => {
      const count = summary.byCategory[c];
      return [c, CATEGORY_KA[c], count, count > 0 ? `/conversations?category=${c}&range=7` : null];
    }),
  );
  // Owner rule: delivered is sold, pending is booked — never one "sales" number.
  const byKey = Object.fromEntries(vm.stages.map((s) => [s.key, s]));
  assert.equal(byKey.sale_delivered.label, "გაყიდული");
  assert.equal(byKey.sale_delivered.count, 1);
  assert.equal(byKey.sale_booked.label, "დაჯავშნილი");
  assert.equal(byKey.sale_booked.count, 2);
  assert.ok(!vm.stages.some((s) => s.key === "sales"));

  assert.deepEqual(vm.highlights, [
    { key: "issues", text: "1 ჩატი პრობლემით", href: CHAT_ISSUES_HREF },
    { key: "hot_lead", text: "1 ცხელი ლიდი შეკვეთის გარეშე", href: "/conversations?category=hot_lead&range=7" },
  ]);
  assert.equal(vm.caption, HOME_LABELS.chats.caption);
  assert.deepEqual(JSON.parse(JSON.stringify(vm)), vm, "serializable: no undefined hrefs on empty rows");
});

test("Home view: empty states say whether nothing was labeled yet or nothing finished this week", () => {
  const none = summarizeChatLabels([], chatLabelWindow(NOW), makeIsTestConversation());
  assert.equal(buildChatLabelsView(none, false).emptyText, HOME_LABELS.chats.noLabelsYet);
  assert.match(HOME_LABELS.chats.noLabelsYet, /24 საათის/, "says when labels appear");
  assert.equal(buildChatLabelsView(none, true).emptyText, HOME_LABELS.chats.noChats);
  const vm = buildChatLabelsView(none, true);
  assert.deepEqual(
    vm.highlights.map((h) => h.href),
    [null, null],
    "zero counts link nowhere",
  );
  assert.ok(vm.stages.every((s) => s.count === 0 && s.href === undefined));
});

test("?category= filter: each category or 'issues'; anything else is no filter", () => {
  assert.deepEqual(CATEGORY_FILTERS, [...CHAT_CATEGORIES, "issues"]);
  for (const filter of CATEGORY_FILTERS) assert.equal(parseCategoryFilter(filter), filter);
  assert.equal(parseCategoryFilter(["hot_lead", "issue"]), "hot_lead", "a repeated param: the first wins");
  for (const junk of [undefined, "", "HOT_LEAD", "sale", "toString", "__proto__", []]) {
    assert.equal(parseCategoryFilter(junk as string | string[] | undefined), null, String(junk));
  }
});

test("the filter's where-clause goes through the label relation; 'issues' is isIssue() in query form", () => {
  assert.deepEqual(labelWhere(null), {});
  assert.deepEqual(labelWhere("hot_lead"), { label: { is: { category: "hot_lead" } } });
  assert.deepEqual(labelWhere(ISSUES_FILTER), {
    label: { is: { OR: [{ category: "issue" }, { flags: { has: "issue" } }] } },
  });
  // The query's two branches are exactly the predicate's.
  assert.equal(isIssue({ category: "issue", flags: [] }), true);
  assert.equal(isIssue({ category: "sale_delivered", flags: ["issue"] }), true);
  assert.equal(isIssue({ category: "support", flags: ["needsReply"] }), false);
});

test("links carry the category and the 7-day range", () => {
  assert.equal(conversationsHref("sale_booked"), "/conversations?category=sale_booked&range=7");
  assert.equal(CHAT_ISSUES_HREF, "/conversations?category=issues&range=7");
  assert.equal(filterText("issues").label, "Any issue");
  assert.equal(filterText("hot_lead"), CATEGORY_TEXT.hot_lead);
});

test("badges: list rows say why they are under 'Any issue'; the detail page shows every flag once", () => {
  assert.deepEqual(listBadges({ category: "hot_lead", flags: ["leftPhone"] }), [
    { key: "category:hot_lead", text: "Hot lead", tone: "warning", title: CATEGORY_TEXT.hot_lead.meaning },
  ]);
  assert.deepEqual(
    listBadges({ category: "sale_delivered", flags: ["issue"] }).map((b) => [b.text, b.tone]),
    [
      [CATEGORY_TEXT.sale_delivered.label, "success"],
      [FLAG_TEXT.issue, "critical"],
    ],
  );
  assert.equal(listBadges({ category: "issue", flags: ["issue"] }).length, 1, "no second 'issue' badge on an Issue chat");
  assert.equal(categoryBadge("sale_booked").tone, "accent");

  assert.deepEqual(
    detailBadges({ category: "sale_booked", flags: ["needsReply", "leftPhone", "leftPhone", "brandNewFlag"] }).map((b) => [
      b.key,
      b.text,
      b.tone,
    ]),
    [
      ["category:sale_booked", CATEGORY_TEXT.sale_booked.label, "accent"],
      ["flag:needsReply", FLAG_TEXT.needsReply, "warning"],
      ["flag:leftPhone", FLAG_TEXT.leftPhone, "neutral"],
      ["flag:brandNewFlag", "brandNewFlag", "neutral"],
    ],
  );
  // Unknown keys show as themselves, never blank, and never resolve through the prototype.
  assert.deepEqual(categoryBadge("teleported"), { key: "category:teleported", text: "teleported", tone: "neutral" });
  assert.deepEqual(flagBadge("toString"), { key: "flag:toString", text: "toString", tone: "neutral" });
});

test("the labeled date is the Tbilisi calendar day, whatever the server's zone", () => {
  assert.equal(formatTbilisiDay(new Date("2026-11-02T19:59:59Z")), "2 Nov 2026");
  assert.equal(formatTbilisiDay(new Date("2026-11-02T20:00:00Z")), "3 Nov 2026", "midnight in Tbilisi, 20:00 UTC");
  assert.equal(formatTbilisiDay(new Date("2026-12-31T21:30:00Z")), "1 Jan 2027");
});
