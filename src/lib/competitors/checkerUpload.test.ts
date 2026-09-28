import { test } from "node:test";
import assert from "node:assert/strict";
import { sniffMedia } from "./checkerUpload";

const bytes = (...parts: (number[] | string)[]) =>
  Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));

test("types come from the file's bytes, not its name or declared type", () => {
  assert.deepEqual(sniffMedia(bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF")), { kind: "image", mimeType: "image/jpeg", ext: "jpg" });
  assert.equal(sniffMedia(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))?.mimeType, "image/png");
  assert.equal(sniffMedia(bytes("RIFF", [1, 2, 3, 4], "WEBPVP8 "))?.mimeType, "image/webp");
  assert.equal(sniffMedia(bytes([0, 0, 0, 0x18], "ftypisom", [0, 0]))?.mimeType, "video/mp4");
  assert.equal(sniffMedia(bytes([0, 0, 0, 0x14], "ftypqt  ", [0, 0]))?.mimeType, "video/quicktime");
});

test("anything else is rejected", () => {
  assert.equal(sniffMedia(bytes("<svg xmlns=")), null);
  assert.equal(sniffMedia(bytes("GIF89a....")), null);
  assert.equal(sniffMedia(bytes("%PDF-1.7")), null);
  assert.equal(sniffMedia(new Uint8Array(0)), null);
});
