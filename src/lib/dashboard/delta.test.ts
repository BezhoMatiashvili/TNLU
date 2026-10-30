import { test } from "node:test";
import assert from "node:assert/strict";
import { toneDelta } from "./delta";
import { HOME_LABELS } from "./labels";

const VS = HOME_LABELS.vs["30d"];

test("polarity decides the tone of a rise and a fall", () => {
  assert.deepEqual(
    [
      toneDelta(112, 100, "up-good", VS)?.tone,
      toneDelta(88, 100, "up-good", VS)?.tone,
      toneDelta(112, 100, "up-bad", VS)?.tone,
      toneDelta(88, 100, "up-bad", VS)?.tone,
      toneDelta(112, 100, "neutral", VS)?.tone,
    ],
    ["good", "bad", "bad", "good", "neutral"],
  );
  const up = toneDelta(112, 100, "up-good", VS)!;
  assert.equal(up.value, "12%");
  assert.equal(up.direction, "up");
  assert.equal(up.srLabel, `12%-ით მეტი, ${VS} — კარგია`);
  const costDown = toneDelta(75, 100, "up-bad", VS)!;
  assert.equal(costDown.srLabel, `25%-ით ნაკლები, ${VS} — კარგია`);
  assert.equal(toneDelta(130, 100, "neutral", VS)!.srLabel, `30%-ით მეტი, ${VS}`);
});

test("from zero it is 'new', neutral; zero to zero is nothing", () => {
  assert.deepEqual(toneDelta(3, 0, "up-good", VS), {
    value: "ახალი",
    direction: "up",
    tone: "neutral",
    srLabel: HOME_LABELS.delta.srNew,
  });
  assert.equal(toneDelta(0, 0, "up-good", VS), null);
});

test("under half a percent is flat", () => {
  const flat = toneDelta(100.4, 100, "up-good", VS)!;
  assert.equal(flat.direction, "flat");
  assert.equal(flat.tone, "neutral");
  assert.equal(flat.value, "0%");
  assert.equal(toneDelta(100.6, 100, "up-good", VS)!.value, "1%");
});

test("hidden when the prior window was clipped, or when either side is unknown", () => {
  assert.equal(toneDelta(5, 3, "up-good", VS, true), null);
  assert.equal(toneDelta(5, null, "up-good", VS), null);
  assert.equal(toneDelta(null, 3, "up-good", VS), null);
  assert.equal(toneDelta(Number.NaN, 3, "up-good", VS), null);
});

test("a negative base (a loss) keeps the direction right", () => {
  const recovered = toneDelta(50, -100, "up-good", VS)!;
  assert.equal(recovered.direction, "up");
  assert.equal(recovered.value, "150%");
  assert.equal(recovered.tone, "good");
  const deeper = toneDelta(-150, -100, "up-good", VS)!;
  assert.equal(deeper.direction, "down");
  assert.equal(deeper.tone, "bad");
});
