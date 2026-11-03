import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatLabelsToggle } from "../../src/lib/chatLabels/toggle";
import { setChatLabeling, type SetChatLabelingDeps } from "./chatLabelTools.js";

/** The switch in memory: what set_chat_labeling reads and writes. */
function fakeSwitch(initial: ChatLabelsToggle) {
  let current = initial;
  const saves: [boolean, string][] = [];
  const deps: SetChatLabelingDeps = {
    read: async () => current,
    save: async (enabled, actor) => {
      saves.push([enabled, actor]);
      current = { enabled, changedAt: "2026-11-03T10:05:00.000Z", changedBy: actor };
      return current;
    },
  };
  return { deps, saves, current: () => current };
}

const NEVER_SET: ChatLabelsToggle = { enabled: true, changedAt: null, changedBy: null };

test("without confirm: a preview of the change, nothing written", async () => {
  const s = fakeSwitch(NEVER_SET);
  const preview = await setChatLabeling({ enabled: false }, s.deps);
  if (preview.applied) return assert.fail("a call without confirm applied");
  assert.equal(preview.change, "on → off");
  assert.equal(preview.already, undefined);
  assert.match(preview.note, /^PREVIEW ONLY/);
  assert.match(preview.note, /confirm:true/);
  assert.deepEqual(s.saves, []);
  const on = await setChatLabeling({ enabled: true, confirm: false }, s.deps);
  if (on.applied) return assert.fail("confirm:false applied");
  assert.equal(on.already, "Labelling is already on.");
  assert.match(on.note, /OpenRouter balance/);
  assert.deepEqual(s.saves, []);
});

test("with confirm: written as the MCP, applied:true with the new state", async () => {
  const s = fakeSwitch(NEVER_SET);
  const off = await setChatLabeling({ enabled: false, confirm: true }, s.deps);
  assert.deepEqual(off, { applied: true, change: "on → off", changedAt: "2026-11-03T10:05:00.000Z", changedBy: "mcp" });
  assert.deepEqual(s.saves, [[false, "mcp"]]);
  assert.equal(s.current().enabled, false);
  // The preview now shows who switched it off.
  const preview = await setChatLabeling({ enabled: true }, s.deps);
  if (preview.applied) return assert.fail("a call without confirm applied");
  assert.deepEqual({ change: preview.change, lastChange: preview.lastChange }, {
    change: "off → on",
    lastChange: { by: "mcp", at: "2026-11-03T10:05:00.000Z" },
  });
  // Confirming the state it already has still records the decision (no row reads as on).
  const s2 = fakeSwitch(NEVER_SET);
  assert.equal((await setChatLabeling({ enabled: true, confirm: true }, s2.deps)).applied, true);
  assert.deepEqual(s2.saves, [[true, "mcp"]]);
});
