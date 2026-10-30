import { test } from "node:test";
import assert from "node:assert/strict";
import { chatsStartedIn, cohortConversion } from "./chats";
import { makeIsTestConversation } from "./filters";
import type { DashOrder } from "./orders";
import type { OrderOutcome } from "./outcome";

const at = (iso: string) => new Date(iso);
const W = { gte: at("2026-10-23T20:00:00Z"), lt: at("2026-10-30T10:00:00Z") };

function order(conversationId: string, outcome: OrderOutcome, createdAt: string): DashOrder {
  return {
    id: `${conversationId}-${createdAt}`,
    orderNumber: 1,
    status: outcome,
    source: "bot",
    channel: "messenger",
    conversationId,
    outcome,
    reason: null,
    dismissedLost: false,
    createdAt: at(createdAt),
    updatedAt: at(createdAt),
    deliveredAt: null,
    cancelledAt: null,
    totalGel: 250,
    missing: [],
    zone: "tbilisi",
    lines: [],
  };
}

test("new chats: first customer message inside the window, test chats left out", () => {
  const starts = new Map([
    ["t_in", at("2026-10-23T20:00:00Z")], // Tbilisi midnight: in
    ["t_edge", at("2026-10-30T10:00:00Z")], // exactly "now": out
    ["t_old", at("2026-10-20T08:00:00Z")],
    ["verify-bundle-1", at("2026-10-25T08:00:00Z")],
    ["t_owner", at("2026-10-25T08:00:00Z")],
  ]);
  const chats = chatsStartedIn(starts, W, makeIsTestConversation(["t_owner"]));
  assert.deepEqual(
    chats.map((c) => c.id),
    ["t_in"],
  );
});

test("a chat converts when a BOOKED order follows its first message within the cohort's window", () => {
  const starts = new Map([
    ["a", at("2026-10-24T08:00:00Z")],
    ["b", at("2026-10-25T08:00:00Z")],
    ["c", at("2026-10-26T08:00:00Z")],
    ["d", at("2026-10-27T08:00:00Z")],
    ["e", at("2026-10-28T08:00:00Z")],
  ]);
  const byConv = new Map<string, DashOrder[]>([
    ["a", [order("a", "delivered", "2026-10-25T08:00:00Z")]],
    ["b", [order("b", "lost", "2026-10-25T09:00:00Z"), order("b", "cancelled", "2026-10-25T10:00:00Z")]],
    ["c", [order("c", "pending", "2026-10-26T07:00:00Z")]], // before the chat started
    ["d", [order("d", "pending", "2026-10-30T11:00:00Z")]], // after the window ended
    ["e", [order("e", "pending", "2026-10-28T09:00:00Z"), order("e", "delivered", "2026-10-29T09:00:00Z")]],
  ]);
  const cohort = cohortConversion(["a", "b", "c", "d", "e", "e", "missing"], starts, byConv, W.lt);
  assert.deepEqual(cohort, { chats: 6, converted: 2, delivered: 2 });
});
