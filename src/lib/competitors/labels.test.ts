import { test } from "node:test";
import assert from "node:assert/strict";
import { HOOK_DEVICE, JEV_CREATIVE, JEV_MESSAGE, JEV_OFFER, OBJECTIONS, PRODUCT_TYPE_V2, USE_CASES } from "./taxonomy";
import {
  ANGLE_LABEL, ARCHETYPE_LABEL, CHANNEL_LABEL, DRIVER_LABEL, HOOK_DEVICE_LABEL, OBJECTION_LABEL, PRODUCT_LABEL, USE_CASE_LABEL, inSegment, resolveSegment,
} from "./labels";

const keys = (q: { criteria: Record<string, string> }) => Object.keys(q.criteria);

test("every Jev v2 vocabulary key has a display label", () => {
  const pairs: [string[], Record<string, string>][] = [
    [keys(HOOK_DEVICE), HOOK_DEVICE_LABEL],
    [keys(JEV_CREATIVE.creativeArchetype), ARCHETYPE_LABEL],
    [keys(JEV_MESSAGE.primaryAngle), ANGLE_LABEL],
    [keys(JEV_MESSAGE.emotionalDriver), DRIVER_LABEL],
    [keys(JEV_OFFER.conversionChannel), CHANNEL_LABEL],
    [keys(PRODUCT_TYPE_V2), PRODUCT_LABEL],
    [[...OBJECTIONS], OBJECTION_LABEL],
    [[...USE_CASES], USE_CASE_LABEL],
  ];
  for (const [list, labels] of pairs) for (const k of list) assert.ok(labels[k], `missing label for ${k}`);
});

test("segments: a product type is compared within its family, prices keep the focus type", () => {
  const solar = resolveSegment("solar_4g");
  assert.deepEqual([solar.family, solar.focusType], ["autonomous_outdoor", "solar_4g"]);
  assert.ok(solar.types!.includes("trail_cam") && solar.types!.includes("solar_wifi"));
  assert.deepEqual(resolveSegment("wifi").types, ["wifi_outdoor", "wifi_indoor"]);
  assert.deepEqual(resolveSegment("doorbell").types, ["doorbell"]);
  assert.equal(resolveSegment("nonsense").key, "all");
  assert.equal(resolveSegment(null).types, null);
  assert.ok(inSegment(resolveSegment(null), null), "unknown types count toward all cameras");
  assert.ok(!inSegment(resolveSegment(null), "not_camera"));
  assert.ok(!inSegment(solar, null));
});
