import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { mediaRoot } from "@/lib/competitors/archive";

/**
 * A draft's creative, as uploaded for a pre-flight check: the type is decided by the file's own
 * bytes (the browser's declared MIME type is ignored), and it is stored under
 * COMPETITOR_MEDIA_DIR/checks — a folder the archive's size cap never touches.
 */

/** Request bodies above 20 MB are silently truncated by the proxy, so the file itself stays safely below. */
export const MAX_DRAFT_BYTES = 19 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 20 * 1024 * 1024;

export type SniffedMedia = { kind: "video" | "image"; mimeType: string; ext: string };

export function sniffMedia(bytes: Uint8Array): SniffedMedia | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: "image", mimeType: "image/jpeg", ext: "jpg" };
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", mimeType: "image/png", ext: "png" };
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return { kind: "image", mimeType: "image/webp", ext: "webp" };
  if (b.length >= 12 && b.toString("latin1", 4, 8) === "ftyp") {
    return b.toString("latin1", 8, 12) === "qt  " ? { kind: "video", mimeType: "video/quicktime", ext: "mov" } : { kind: "video", mimeType: "video/mp4", ext: "mp4" };
  }
  return null;
}

/** Writes the file and returns its path relative to the media root (what competitor_ad_check.mediaFile stores). */
export async function saveDraftMedia(checkId: string, bytes: Uint8Array, media: SniffedMedia): Promise<string> {
  const relative = path.posix.join("checks", `${checkId}.${media.ext}`);
  const abs = path.join(mediaRoot(), relative);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
  return relative;
}
