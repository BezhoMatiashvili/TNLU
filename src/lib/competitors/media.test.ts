import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { hamming, keyFrameTimes, reduceAspect, thumbAspect, visualHash } from "./media";

/** A synthetic "creative": a gradient with a bright block, so re-encodes keep its structure. */
async function picture(width: number, height: number, blockX: number, quality = 90): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const inBlock = x > blockX * width && x < (blockX + 0.25) * width && y > height * 0.3 && y < height * 0.7;
      const v = inBlock ? 250 : Math.round((x / width) * 120 + (y / height) * 60);
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
}

test("dHash: the same creative re-encoded and resized stays within a few bits; a different one does not", async () => {
  const original = (await visualHash(await picture(360, 640, 0.1)))!;
  const reencoded = (await visualHash(await sharp(await picture(360, 640, 0.1, 40)).resize(180, 320).jpeg({ quality: 50 }).toBuffer()))!;
  const other = (await visualHash(await picture(360, 640, 0.65)))!;
  assert.match(original, /^[0-9a-f]{16}$/);
  assert.ok(hamming(original, reencoded) <= 6, `re-encode moved ${hamming(original, reencoded)} bits`);
  assert.ok(hamming(original, other) > 6, `different creative only ${hamming(original, other)} bits apart`);
});

test("hamming counts differing bits and rejects malformed hashes", () => {
  assert.equal(hamming("0000000000000000", "0000000000000000"), 0);
  assert.equal(hamming("0000000000000000", "000000000000000f"), 4);
  assert.equal(hamming("ffffffffffffffff", "0000000000000000"), 64);
  assert.equal(hamming("xyz", "0000000000000000"), Number.POSITIVE_INFINITY);
});

test("reduceAspect snaps Meta's odd encodes to the shape they display as", () => {
  assert.equal(reduceAspect(360, 640), "9:16");
  assert.equal(reduceAspect(360, 598), "9:16"); // 0.602 — a cropped vertical, not a new shape
  assert.equal(reduceAspect(391, 480), "4:5");
  assert.equal(reduceAspect(480, 480), "1:1");
  assert.equal(reduceAspect(1280, 720), "16:9");
  assert.equal(reduceAspect(492, 360), "41:30"); // nothing standard within 8 %
});

test("thumbAspect ignores Meta's 64×64 previews (their square says nothing about the creative)", async () => {
  assert.equal(await thumbAspect(await picture(64, 64, 0.1)), null);
  assert.equal(await thumbAspect(await picture(270, 480, 0.1)), "9:16");
});

test("key frames: hook moments plus 25/50/75 %, at least 0.5 s apart, at most 6", () => {
  assert.deepEqual(keyFrameTimes(36.2), [0.3, 1.5, 3, 9.1, 18.1, 27.2]);
  const short = keyFrameTimes(5);
  assert.ok(short.length <= 6 && short.every((t, i) => i === 0 || t - short[i - 1]! >= 0.5));
  assert.ok(short.every((t) => t < 5));
  assert.deepEqual(keyFrameTimes(null), [0.3, 1.5, 3, 6]);
});
