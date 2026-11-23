import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  BROADCAST_ACTION_TYPE,
  BROADCAST_LOG_SKEW_MS,
  broadcastIdsFrom,
  loadBroadcastMessageIds,
  prismaBroadcastLog,
  resetBroadcastReadWarning,
  type BroadcastLog,
  type BroadcastLogRow,
} from "./broadcasts";
import { prisma } from "@/lib/db";

// The set of message ids Claude's send_message sent to one chat, read from its audit rows. The
// rows below have the shape mcp-server/src/shopManage.ts logRecipient writes.

const CHAT = "t_10161000000000001";

const logRow = (conversationId: string, messageId: unknown, tag = "price-220-2026-11-05"): BroadcastLogRow => ({
  requestedPayload: { tag, conversationId, text: "მხოლოდ დღეს 220 ₾" },
  metaResponse: messageId === undefined ? null : { messageId },
});

beforeEach(() => resetBroadcastReadWarning());

test("the ids of the messages Claude sent to this chat, and only this chat", () => {
  const rows = [
    logRow(CHAT, "m_1"),
    logRow(CHAT, "m_2", "second-tag"),
    logRow("t_other", "m_3"),
    // a conversation id that merely ends the same way (the query matches the end of targetId only)
    logRow(`x${CHAT}`, "m_4"),
  ];
  assert.deepEqual([...broadcastIdsFrom(rows, CHAT)].sort(), ["m_1", "m_2"]);
});

test("a row with no message id, or a payload nobody expected, is skipped", () => {
  const rows: BroadcastLogRow[] = [
    logRow(CHAT, undefined),
    logRow(CHAT, ""),
    logRow(CHAT, 12345),
    { requestedPayload: null, metaResponse: { messageId: "m_a" } },
    { requestedPayload: [CHAT], metaResponse: { messageId: "m_b" } },
    { requestedPayload: { conversationId: CHAT }, metaResponse: "m_c" },
    logRow(CHAT, "m_ok"),
  ];
  assert.deepEqual([...broadcastIdsFrom(rows, CHAT)], ["m_ok"]);
});

test("the read asks for this chat from a minute before the window, and returns what the log holds", async () => {
  const asked: { conversationId: string; since: Date }[] = [];
  const log: BroadcastLog = {
    async recipientRows(conversationId, since) {
      asked.push({ conversationId, since });
      return [logRow(CHAT, "m_1")];
    },
  };
  const since = new Date("2026-11-06T10:00:00Z");
  const ids = await loadBroadcastMessageIds(CHAT, since, log);
  assert.deepEqual([...ids], ["m_1"]);
  assert.equal(asked.length, 1, "one read");
  assert.equal(asked[0].conversationId, CHAT);
  assert.equal(asked[0].since.getTime(), since.getTime() - BROADCAST_LOG_SKEW_MS, "the log row is stamped after the send, Meta's stamp can run ahead");
});

test("the margin is one minute, and it is behavioural: a log row stamped a few seconds before the window opens is still found", async () => {
  // MUT-11 of the review of 7 Nov: the test above compares the window with `since - BROADCAST_LOG_SKEW_MS`, so a margin
  // of 0 (or an hour) passed it. This one asks a log that filters on performedAt the way the database does. The row is
  // stamped after the send returns while the message carries Meta's own stamp, which can run ahead of this server's
  // clock: a broadcast that is the oldest Page row of a history window has a message stamp AFTER its log row's.
  const since = new Date("2026-11-06T10:00:00Z");
  const stampedAt = (secondsBeforeSince: number) => new Date(since.getTime() - secondsBeforeSince * 1000);
  const table = [
    { performedAt: stampedAt(5), row: logRow(CHAT, "m_5s_before") },
    { performedAt: stampedAt(45), row: logRow(CHAT, "m_45s_before") },
    { performedAt: stampedAt(120), row: logRow(CHAT, "m_2min_before") },
    { performedAt: stampedAt(-30), row: logRow(CHAT, "m_inside") },
  ];
  const log: BroadcastLog = {
    async recipientRows(conversationId, from) {
      assert.equal(conversationId, CHAT);
      return table.filter((entry) => entry.performedAt.getTime() >= from.getTime()).map((entry) => entry.row);
    },
  };
  const ids = [...(await loadBroadcastMessageIds(CHAT, since, log))].sort();
  assert.deepEqual(ids, ["m_45s_before", "m_5s_before", "m_inside"], "a minute of margin: 5 s and 45 s before are found, 2 minutes before is not");
  assert.equal(BROADCAST_LOG_SKEW_MS, 60_000, "the margin the comment in broadcasts.ts and the replay's SQL window both name");
});

test("it never throws: any failure is an empty set, and the failure is logged once", async () => {
  const log: BroadcastLog = {
    recipientRows: async () => {
      throw new Error('relation "write_action_log" does not exist');
    },
  };
  const logged: unknown[][] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    assert.equal((await loadBroadcastMessageIds(CHAT, new Date(), log)).size, 0);
    assert.equal((await loadBroadcastMessageIds(CHAT, new Date(), log)).size, 0);
    assert.equal(logged.length, 1, "once for the process, not once per reply");
    const synchronous: BroadcastLog = {
      recipientRows: () => {
        throw new Error("thrown before a promise exists");
      },
    };
    assert.equal((await loadBroadcastMessageIds(CHAT, new Date(), synchronous)).size, 0);
  } finally {
    console.error = realError;
  }
});

test("the database read is one narrow query on the audit rows of successful per-recipient sends", async () => {
  const calls: unknown[] = [];
  const original = prisma.writeActionLog.findMany;
  (prisma.writeActionLog as unknown as { findMany: unknown }).findMany = async (args: unknown) => {
    calls.push(args);
    return [logRow(CHAT, "m_1")];
  };
  try {
    const since = new Date("2026-11-06T10:00:00Z");
    const ids = await loadBroadcastMessageIds(CHAT, since, prismaBroadcastLog);
    assert.deepEqual([...ids], ["m_1"]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      where: {
        actionType: BROADCAST_ACTION_TYPE,
        status: "success",
        performedAt: { gte: new Date(since.getTime() - BROADCAST_LOG_SKEW_MS) },
        targetId: { endsWith: `:${CHAT}` },
      },
      select: { requestedPayload: true, metaResponse: true },
      take: 500,
    });
    assert.equal(BROADCAST_ACTION_TYPE, "send_message_recipient", "the action type Claude's send_message writes");
  } finally {
    (prisma.writeActionLog as unknown as { findMany: unknown }).findMany = original;
  }
});

test("what this module reads is what Claude's send_message writes: the action, the target and the payload", () => {
  // If mcp-server/src/shopManage.ts renames the action or reshapes its audit row, every broadcast would
  // silently become the owner's line again. This fails first.
  const source = readFileSync(path.join(__dirname, "../../../mcp-server/src/shopManage.ts"), "utf8").replace(/\s+/g, " ");
  assert.ok(source.includes(`const RECIPIENT_ACTION = "${BROADCAST_ACTION_TYPE}";`), "the action type");
  assert.ok(source.includes("return `${tag}:${conversationId}`;"), "targetId is <tag>:<conversationId>, which the read matches by its end");
  assert.ok(source.includes("targetId: recipientTargetId(tag, conversationId)"), "the row is written under that target");
  assert.ok(source.includes("requestedPayload: { tag, conversationId, text }"), "the chat is in the payload");
  assert.ok(source.includes("metaResponse: { messageId }"), "and the sent message's id in the response");
  assert.ok(source.includes('status: "success"'), "written only for a delivered send");
});
