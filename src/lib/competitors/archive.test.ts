import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { archiveCreative, archiveFilePath, mergeArchive, normalizeMimeType, parseArchive, parseRange, readArchive, resolveInRoot } from "./archive";

// mediaRoot() reads the env on every call, so setting it before the first test is enough.
process.env.COMPETITOR_MEDIA_DIR = mkdtempSync(path.join(tmpdir(), "tnlu-archive-test-"));

test("a creative is archived atomically under ads/<id>/ and read back", async () => {
  const bytes = Buffer.from("fake mp4 bytes");
  const entry = await archiveCreative("own:120212803535870098", { kind: "video", bytes, mimeType: "application/octet-stream" });
  assert.deepEqual(entry, { kind: "video", file: "ads/own_120212803535870098/video.mp4", bytes: bytes.byteLength, mimeType: "video/mp4" });
  assert.deepEqual(await readArchive(entry), bytes);
  assert.equal((await archiveFilePath(entry))?.size, bytes.byteLength);
  // Re-archiving a poster in another format replaces the old file.
  const jpg = await archiveCreative("1424467836186081", { kind: "poster", bytes: Buffer.from([0xff, 0xd8, 0xff, 0x00]), mimeType: "binary/octet-stream" });
  assert.equal(jpg.mimeType, "image/jpeg");
  const png = await archiveCreative("1424467836186081", { kind: "poster", bytes: Buffer.from("89504e470d0a1a0a", "hex"), mimeType: "" });
  assert.equal(png.file, "ads/1424467836186081/poster.png");
  assert.equal(await readArchive(jpg), null);
});

test("paths from the DB cannot escape the media root", async () => {
  assert.equal(resolveInRoot("../../etc/passwd"), null);
  assert.equal(await readArchive({ kind: "image", file: "../../etc/passwd", bytes: 1, mimeType: "image/jpeg" }), null);
});

test("archive JSON is validated and merged by kind", () => {
  const entries = parseArchive([{ kind: "video", file: "a", bytes: 1, mimeType: "video/mp4" }, { kind: "bogus" }, "x"]);
  assert.equal(entries.length, 1);
  const merged = mergeArchive(entries, [{ kind: "video", file: "b", bytes: 2, mimeType: "video/mp4" }, { kind: "poster", file: "c", bytes: 3, mimeType: "image/jpeg" }]);
  assert.deepEqual(merged.map((e) => e.file).sort(), ["b", "c"]);
  assert.equal(normalizeMimeType("image", "image/webp", Buffer.alloc(0)), "image/webp");
});

test("HTTP Range: single ranges, suffix ranges, unsatisfiable ones, and anything else means the whole file", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=500-", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=900-5000", 1000), { start: 900, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=0-1,5-6", 1000), null);
  assert.equal(parseRange(null, 1000), null);
});
