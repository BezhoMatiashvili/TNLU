import { test } from "node:test";
import assert from "node:assert/strict";
import { WESTORE_STATUSES, type FulfilmentStage } from "@/lib/westore/core/statusMap";
import { STATUS_RANK } from "@/lib/purchasing/restockPlan";
import {
  BOT_COVERAGE_KEYS,
  HOME_LABELS,
  HOME_SECTION_IDS,
  KA_MONTHS_LONG,
  KA_MONTHS_SHORT,
  TODO_KINDS,
  attentionLabel,
  homeLabels,
  labelOf,
  stageLabel,
  todoKindLabel,
} from "./labels";
import { ORDER_OUTCOMES } from "./outcome";
import { PERIOD_KEYS } from "./period";

// Compile-time contract with the Westore side: every stage its statusMap can produce has a label.
const stageLabels: Record<FulfilmentStage, string> = HOME_LABELS.delivery.stages;

const GEORGIAN = /[Ⴀ-ჿ]/;
/** Leaves that are deliberately not Georgian: brand/metric names and pure layout templates. */
const NOT_GEORGIAN = new Set([
  "sales.channel.messenger",
  "ads.ctr",
  "poRef",
  "kpi.adSpend.caption",
  "ads.rateSourceOn",
  "todo.orderRef",
  "pnl.atMost",
]);

function leaves(value: unknown, path: string, out: [string, unknown][]): [string, unknown][] {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) leaves(v, path ? `${path}.${k}` : k, out);
  } else {
    out.push([path, value]);
  }
  return out;
}

test("the section chips and periods are exactly the owner-approved Georgian", () => {
  assert.deepEqual(
    HOME_SECTION_IDS.map((id) => HOME_LABELS.nav[id]),
    ["შეჯამება", "გასაკეთებელი", "გაყიდვები", "მოგება", "მიწოდება", "კამერები", "რეკლამა", "ჩატები", "ბოტი"],
  );
  assert.deepEqual(
    PERIOD_KEYS.map((k) => HOME_LABELS.periods[k]),
    ["დღეს", "7 დღე", "30 დღე", "90 დღე", "ეს თვე"],
  );
  for (const k of PERIOD_KEYS) {
    assert.ok(HOME_LABELS.vs[k], `vs label for ${k}`);
    assert.ok(HOME_LABELS.periodCaption[k], `caption for ${k}`);
  }
});

test("every string the dashboard shows is Georgian (functions included, called with sample values)", () => {
  for (const [path, value] of leaves(HOME_LABELS, "", [])) {
    if (NOT_GEORGIAN.has(path)) continue;
    const text =
      typeof value === "function"
        ? String((value as (...args: unknown[]) => unknown)(...Array.from({ length: value.length }, (_, i) => i + 2)))
        : value;
    assert.equal(typeof text, "string", path);
    assert.ok((text as string).trim().length > 0, `${path} is empty`);
    assert.match(text as string, GEORGIAN, `${path} has no Georgian: ${JSON.stringify(text)}`);
  }
});

test("templates read right", () => {
  const t = homeLabels();
  assert.equal(t.notes.trackingSince("24 ოქტ"), "შეკვეთები აღირიცხება 24 ოქტ-დან");
  assert.equal(t.kpi.chatToOrder.caption(3, 40), "3 შეკვეთა 40 ჩატიდან");
  assert.equal(t.kpi.codInTransit.caption(2, 4), "2 ამანათი · უძველესი 4 დღის");
  assert.equal(t.ago.days(2), "2 დღის წინ");
  assert.equal(t.delta.srUp("12%", t.vs["7d"]), "12%-ით მეტი, წინა 7 დღესთან შედარებით");
  assert.equal(t.common.loadError(t.nav.profit), "„მოგება“ ვერ ჩაიტვირთა.");
});

test("label maps cover every key the data can produce", () => {
  for (const kind of TODO_KINDS) assert.ok(HOME_LABELS.todo.kinds[kind].title, kind);
  for (const outcome of ORDER_OUTCOMES) assert.ok(HOME_LABELS.outcomes[outcome], outcome);
  for (const status of Object.keys(STATUS_RANK)) {
    assert.ok((HOME_LABELS.cameras.restock as Record<string, string>)[status], `restock status ${status}`);
  }
  for (const key of BOT_COVERAGE_KEYS) assert.ok(HOME_LABELS.bot.statuses[key], key);
  for (const info of Object.values(WESTORE_STATUSES)) assert.ok(stageLabels[info.stage], info.stage);
  assert.equal(KA_MONTHS_SHORT.length, 12);
  assert.equal(KA_MONTHS_LONG.length, 12);
});

test("open-ended keys never render blank", () => {
  assert.equal(stageLabel("registered"), "Westore-შია");
  assert.equal(stageLabel("teleported"), HOME_LABELS.delivery.stages.other);
  assert.equal(stageLabel(null), HOME_LABELS.delivery.stages.other);
  assert.equal(labelOf(HOME_LABELS.sales.source, "bot", "?"), "ბოტი");
  assert.equal(labelOf(HOME_LABELS.sales.source, "toString", "?"), "?", "no prototype lookups");
  assert.equal(todoKindLabel("restock").title, "მარაგის შევსების დროა");
  assert.equal(todoKindLabel("brand_new_kind").title, HOME_LABELS.common.other);
  assert.equal(attentionLabel("status_conflict"), HOME_LABELS.todo.westoreAttention.status_conflict);
  assert.equal(attentionLabel("something_new"), HOME_LABELS.todo.kinds.westore_attention.title);
});
