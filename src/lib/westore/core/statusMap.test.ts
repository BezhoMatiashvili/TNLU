import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WESTORE_STATUSES,
  badgeOf,
  decideTnluAction,
  shipmentStateFor,
  stageOf,
  statusIdFromLabel,
  type TnluDecision,
} from "./statusMap";

const none: TnluDecision = { kind: "none" };
const setDelivered: TnluDecision = { kind: "set", to: "delivered" };
const setCancelled: TnluDecision = { kind: "set", to: "cancelled" };
const attention = (code: string) => ({ kind: "attention", code }) as TnluDecision;

// Every cell of the mapping (plan A4 + design §5): Westore status × TNLU status.
//            TNLU:   pending        delivered                                  cancelled                                   lost                                        order deleted
const TABLE: [number | null, TnluDecision, TnluDecision, TnluDecision, TnluDecision, TnluDecision][] = [
  [1, none, none, attention("status_conflict"), attention("status_conflict"), none],
  [2, none, none, attention("status_conflict"), attention("status_conflict"), none],
  [4, none, none, attention("status_conflict"), attention("status_conflict"), none],
  [7, none, none, attention("status_conflict"), attention("status_conflict"), none],
  [8, none, attention("returned_after_delivered"), none, none, none],
  [6, setDelivered, none, attention("westore_delivered_tnlu_closed"), attention("westore_delivered_tnlu_closed"), none],
  [3, setCancelled, attention("returned_after_delivered"), none, none, none],
  [5, setCancelled, attention("returned_after_delivered"), none, none, none],
  [99, none, none, none, none, none],
  [null, none, none, none, none, none],
];

test("decideTnluAction: every cell of the status table", () => {
  for (const [statusId, ...expected] of TABLE) {
    const tnluStatuses = ["pending", "delivered", "cancelled", "lost", null] as const;
    tnluStatuses.forEach((tnlu, i) => {
      assert.deepEqual(decideTnluAction(statusId, tnlu), expected[i], `westore ${statusId} × tnlu ${tnlu}`);
    });
  }
});

test("an order status this table doesn't know never triggers a change", () => {
  for (const statusId of [1, 3, 5, 6, 8]) {
    assert.deepEqual(decideTnluAction(statusId, "refunded"), none, `westore ${statusId}`);
  }
});

test("labels are exactly the cabinet's status filter options", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(WESTORE_STATUSES).map(([id, s]) => [id, s.label])),
    {
      1: "ახალი",
      2: "მუშავდება",
      3: "გაუქმებული",
      4: "გამზადებული",
      5: "უკან დაბრუნებული",
      6: "დასრულებული",
      7: "ტარიფის კალკულაცია",
      8: "მობრუნების მოლოდინში",
    },
  );
});

test("statusIdFromLabel reads every label back, ignoring the page's whitespace", () => {
  for (const [id, s] of Object.entries(WESTORE_STATUSES)) {
    assert.equal(statusIdFromLabel(s.label), Number(id));
  }
  assert.equal(statusIdFromLabel("\n   უკან   დაბრუნებული \n"), 5);
  assert.equal(statusIdFromLabel("  ახალი  "), 1);
});

test("an unseen label is null: no guessing, no English, no partial match", () => {
  assert.equal(statusIdFromLabel("გზაში"), null);
  assert.equal(statusIdFromLabel("New"), null);
  assert.equal(statusIdFromLabel("დაბრუნებული"), null);
  assert.equal(statusIdFromLabel(""), null);
  assert.equal(statusIdFromLabel(null), null);
});

test("stages: registered 1/2/4/7, delivered 6, returning 8, returned 5, cancelled 3, else other", () => {
  // Nothing is "in_delivery" (Home's "on the way") until a probe shows which status is the courier pickup.
  const stages = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((id) => [id, stageOf(id)]));
  assert.deepEqual(stages, {
    1: "registered",
    2: "registered",
    3: "cancelled",
    4: "registered",
    5: "returned",
    6: "delivered",
    7: "registered",
    8: "returning",
  });
  assert.equal(stageOf(99), "other");
  assert.equal(stageOf(null), "other");
  assert.equal(stageOf(undefined), "other");
});

test("badges: in progress accent, returning warning, delivered success, cancelled/returned critical, unknown neutral", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 99, null].map((id) => badgeOf(id)),
    ["accent", "accent", "critical", "accent", "critical", "success", "accent", "warning", "neutral", "neutral"],
  );
});

test("shipment state per status: in progress stays sent, 6 delivered, 3/5 closed, unknown unchanged", () => {
  assert.deepEqual(
    [1, 2, 4, 7, 8, 6, 3, 5, 99, null].map((id) => shipmentStateFor(id)),
    ["sent", "sent", "sent", "sent", "sent", "delivered", "closed", "closed", null, null],
  );
});
