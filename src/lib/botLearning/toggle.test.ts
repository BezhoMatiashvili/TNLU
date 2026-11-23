import { test } from "node:test";
import assert from "node:assert/strict";
import { BOT_LEARNING_KEY, autoApplyAllowed, readBotLearningToggle, readToggleValue, saveBotLearningToggle, type ToggleClient } from "./toggle";

/** app_setting in memory: just the two calls the switch makes. */
function fakeClient(initial?: unknown) {
  const rows = new Map<string, unknown>();
  if (initial !== undefined) rows.set(BOT_LEARNING_KEY, initial);
  const client = {
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (rows.has(where.key) ? { key: where.key, value: rows.get(where.key) } : null),
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: unknown }; update: { value: unknown } }) => {
        rows.set(where.key, rows.has(where.key) ? update.value : create.value);
        return { key: where.key, value: rows.get(where.key) };
      },
    },
  } as unknown as ToggleClient;
  return { client, rows };
}

const OFF = { enabled: false, autoApply: false, changedAt: null, changedBy: null };

test("no row = off, both switches; anything unreadable = off, never on", () => {
  assert.deepEqual(readToggleValue(undefined), OFF);
  for (const value of [null, true, "on", 1, [true], [{ enabled: true }]]) assert.deepEqual(readToggleValue(value), OFF, JSON.stringify(value));
  assert.deepEqual(readToggleValue({ enabled: "true", autoApply: 1 }), OFF);
  assert.deepEqual(readToggleValue({ enabled: true }), { ...OFF, enabled: true });
  assert.deepEqual(readToggleValue({ autoApply: true }), { ...OFF, autoApply: true });
  assert.deepEqual(readToggleValue({ enabled: true, autoApply: true, changedAt: "2026-11-06T08:00:00.000Z", changedBy: "owner" }), {
    enabled: true,
    autoApply: true,
    changedAt: "2026-11-06T08:00:00.000Z",
    changedBy: "owner",
  });
  assert.deepEqual(readToggleValue({ enabled: false, changedAt: 5, changedBy: {} }), OFF);
});

test("a lesson goes live by itself only with both switches on", () => {
  assert.equal(autoApplyAllowed({ enabled: true, autoApply: true }), true);
  assert.equal(autoApplyAllowed({ enabled: true, autoApply: false }), false);
  assert.equal(autoApplyAllowed({ enabled: false, autoApply: true }), false);
});

test("reading and saving: each switch can be set alone, with who and when", async () => {
  const { client, rows } = fakeClient();
  assert.deepEqual(await readBotLearningToggle(client), OFF);
  const at = new Date("2026-11-06T09:00:00Z");
  assert.deepEqual(await saveBotLearningToggle({ enabled: true }, "owner", client, at), {
    enabled: true,
    autoApply: false,
    changedAt: "2026-11-06T09:00:00.000Z",
    changedBy: "owner",
  });
  const later = new Date("2026-11-07T09:00:00Z");
  assert.deepEqual(await saveBotLearningToggle({ autoApply: true }, "mcp", client, later), {
    enabled: true,
    autoApply: true,
    changedAt: "2026-11-07T09:00:00.000Z",
    changedBy: "mcp",
  });
  // Switching learning off keeps the other choice for when it is switched back on.
  assert.deepEqual(await saveBotLearningToggle({ enabled: false }, "owner", client, later), { enabled: false, autoApply: true, changedAt: later.toISOString(), changedBy: "owner" });
  assert.deepEqual(await saveBotLearningToggle({ enabled: true, autoApply: false }, "owner", client, later), { enabled: true, autoApply: false, changedAt: later.toISOString(), changedBy: "owner" });
  assert.deepEqual([...rows.keys()], [BOT_LEARNING_KEY]);
  assert.equal(BOT_LEARNING_KEY, "bot_learning");
});

test("saving over an unreadable value starts from off", async () => {
  const { client } = fakeClient("on");
  assert.deepEqual(await readBotLearningToggle(client), OFF);
  const saved = await saveBotLearningToggle({ autoApply: true }, "owner", client, new Date("2026-11-06T09:00:00Z"));
  assert.deepEqual([saved.enabled, saved.autoApply], [false, true]);
});
