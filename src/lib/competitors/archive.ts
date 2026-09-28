import { Prisma } from "@prisma/client";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { downloadAdAsset, type AdMedia } from "@/lib/competitors/adLibrary";

/**
 * Creative files kept on disk, so an ad can be re-watched after Meta forgets it.
 *
 * Meta's CDN links expire within days and a stopped ad vanishes from the Ad Library, so the file an
 * analysis watched is saved at analysis time. Re-analysis, teardowns and the ad page's video player
 * read from here. Files live under COMPETITOR_MEDIA_DIR (default <cwd>/.data/competitor-media,
 * git-ignored) in `ads/<ad id>/` — other features (the pre-flight checker) keep their own
 * sub-folders there, which the size cap never touches.
 */

export type ArchiveKind = "video" | "image" | "poster";
/** One archived file, as stored in competitor_ad.archive. `file` is relative to the media root. */
export type ArchiveEntry = { kind: ArchiveKind; file: string; bytes: number; mimeType: string };

const ADS_DIR = "ads";
export const MAX_VIDEO_BYTES = 45 * 1024 * 1024; // Gemini 3 accepted a 44 MB data URI; Meta's SD encodes are 0.2-2.3 MB
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const GB = 1024 ** 3;

export function mediaRoot(): string {
  return path.resolve(process.env.COMPETITOR_MEDIA_DIR || path.join(process.cwd(), ".data", "competitor-media"));
}

/** Absolute path of a root-relative file, or null when it would escape the root (the path comes from the DB). */
export function resolveInRoot(relative: string): string | null {
  const root = mediaRoot();
  const abs = path.resolve(root, relative);
  return abs.startsWith(root + path.sep) ? abs : null;
}

const Entry = z.object({
  kind: z.enum(["video", "image", "poster"]),
  file: z.string().min(1),
  bytes: z.number(),
  mimeType: z.string(),
});

/** The archive column, validated (it is JSON from the DB); malformed entries are dropped. */
export function parseArchive(json: unknown): ArchiveEntry[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((e) => {
    const parsed = Entry.safeParse(e);
    return parsed.success ? [parsed.data] : [];
  });
}

/** `added` replaces entries of the same kind. */
export function mergeArchive(existing: ArchiveEntry[], added: ArchiveEntry[]): ArchiveEntry[] {
  const kinds = new Set(added.map((e) => e.kind));
  return [...existing.filter((e) => !kinds.has(e.kind)), ...added];
}

const EXTENSION: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** CDNs sometimes answer application/octet-stream: trust the kind for video, the magic bytes for images. */
export function normalizeMimeType(kind: ArchiveKind, declared: string, bytes: Buffer): string {
  const mime = declared.toLowerCase().split(";")[0]!.trim();
  if (kind === "video") return mime.startsWith("video/") ? mime : "video/mp4";
  if (mime.startsWith("image/")) return mime;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("hex") === "89504e47") return "image/png";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
  return "image/jpeg";
}

const safeSegment = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);

/** Writes one creative file (atomically) and returns its archive entry. Replaces an older file of the same kind. */
export async function archiveCreative(
  adArchiveId: string,
  media: { kind: ArchiveKind; bytes: Buffer; mimeType: string },
): Promise<ArchiveEntry> {
  const mimeType = normalizeMimeType(media.kind, media.mimeType, media.bytes);
  const dir = path.posix.join(ADS_DIR, safeSegment(adArchiveId));
  const file = path.posix.join(dir, `${media.kind}.${EXTENSION[mimeType] ?? (media.kind === "video" ? "mp4" : "jpg")}`);
  const abs = resolveInRoot(file);
  if (!abs) throw new Error(`Archive path escapes the media root: ${file}`);
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, media.bytes);
  await rename(tmp, abs);
  // A re-archived poster may change format (jpg → png): drop the stale sibling.
  for (const name of await readdir(path.dirname(abs)).catch(() => [] as string[])) {
    if (name.startsWith(`${media.kind}.`) && name !== path.basename(abs) && !name.endsWith(".tmp")) {
      await rm(path.join(path.dirname(abs), name), { force: true }).catch(() => {});
    }
  }
  return { kind: media.kind, file, bytes: media.bytes.byteLength, mimeType };
}

/** The archived bytes, or null when the file is gone (pruned, or a different server's archive). */
export async function readArchive(entry: ArchiveEntry): Promise<Buffer | null> {
  const abs = resolveInRoot(entry.file);
  if (!abs) return null;
  return readFile(abs).catch(() => null);
}

/** Absolute path of an entry's file when it exists — for streaming with HTTP Range. */
export async function archiveFilePath(entry: ArchiveEntry): Promise<{ path: string; size: number } | null> {
  const abs = resolveInRoot(entry.file);
  if (!abs) return null;
  const info = await stat(abs).catch(() => null);
  return info?.isFile() ? { path: abs, size: info.size } : null;
}

/** A single "bytes=a-b" / "bytes=a-" / "bytes=-n" range; null for anything else (then the whole file is sent). */
export function parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}

// ─── Getting the creative: archive first, else download (and archive) ──────────────────────

export type CreativeFiles = {
  /** What the analysis watches: the video, else the (first) image. Null when nothing could be read. */
  main: { kind: "video" | "image"; bytes: Buffer; mimeType: string } | null;
  /** The video's poster image (Ad Library preview / Marketing API thumbnail), for the thumbnail. */
  poster: Buffer | null;
  archive: ArchiveEntry[];
  /** true when something had to be downloaded (and was archived) on this call. */
  downloaded: boolean;
};

const pickMedia = (media: AdMedia[]) => media.find((m) => m.kind === "video") ?? media.find((m) => m.kind === "image") ?? null;

/**
 * The ad's creative bytes: archived files when present, else a fresh download from the URLs the last
 * scan (competitors) or Marketing API sync (our ads) stored — archived on the way, so the next reader
 * never depends on Meta's expiring links. Never throws for a missing file or a dead link.
 */
export async function loadCreativeFiles(ad: { adArchiveId: string; media: unknown; archive: unknown }): Promise<CreativeFiles> {
  let archive = parseArchive(ad.archive);
  const read = async (kind: ArchiveKind) => {
    const entry = archive.find((e) => e.kind === kind);
    const bytes = entry ? await readArchive(entry) : null;
    return entry && bytes ? { entry, bytes } : null;
  };
  // Entries whose file vanished are forgotten, so they get re-downloaded below.
  const [video, image, poster] = await Promise.all([read("video"), read("image"), read("poster")]);
  archive = archive.filter((e) => (e.kind === "video" ? video : e.kind === "image" ? image : poster));

  const pick = pickMedia(Array.isArray(ad.media) ? (ad.media as AdMedia[]) : []);
  let downloaded = false;
  const fetchAndArchive = async (kind: ArchiveKind, url: string, maxBytes: number) => {
    const got = await downloadAdAsset(url, maxBytes);
    if (!got || got.bytes.byteLength === 0) return null;
    downloaded = true;
    const entry = await archiveCreative(ad.adArchiveId, { kind, bytes: got.bytes, mimeType: got.mimeType });
    archive = mergeArchive(archive, [entry]);
    return { entry, bytes: got.bytes };
  };

  let main: CreativeFiles["main"] = null;
  let posterBytes: Buffer | null = poster?.bytes ?? null;
  if (video) {
    main = { kind: "video", bytes: video.bytes, mimeType: video.entry.mimeType };
  } else if (pick?.kind === "video") {
    const got = await fetchAndArchive("video", pick.url, MAX_VIDEO_BYTES);
    if (got) main = { kind: "video", bytes: got.bytes, mimeType: got.entry.mimeType };
  }
  if (main?.kind === "video" && !posterBytes && pick?.kind === "video" && pick.posterUrl) {
    posterBytes = (await fetchAndArchive("poster", pick.posterUrl, MAX_IMAGE_BYTES))?.bytes ?? null;
  }
  if (!main) {
    if (image) main = { kind: "image", bytes: image.bytes, mimeType: image.entry.mimeType };
    else if (pick?.kind === "image") {
      const got = await fetchAndArchive("image", pick.url, MAX_IMAGE_BYTES);
      if (got) main = { kind: "image", bytes: got.bytes, mimeType: got.entry.mimeType };
    }
  }
  return { main, poster: posterBytes, archive, downloaded };
}

// ─── Size cap ────────────────────────────────────────────────────────────────────────────

/**
 * Keeps the archive under COMPETITOR_MEDIA_MAX_GB (default 5). Winners and losers are the ads the
 * insights and teardowns learn from, so everything else goes first, oldest archive first; our own
 * ads' media can always be fetched again through the Marketing API. Cheap: sums the stored entry
 * sizes and only touches the disk when it has to delete.
 */
export async function enforceArchiveCap(): Promise<{ totalBytes: number; prunedAds: number; freedBytes: number }> {
  const capBytes = (Number(process.env.COMPETITOR_MEDIA_MAX_GB) || 5) * GB;
  const rows = await prisma.competitorAd.findMany({
    where: { archive: { not: Prisma.DbNull } },
    select: { id: true, tier: true, archive: true },
  });
  const ads = rows.map((r) => {
    const entries = parseArchive(r.archive);
    return { id: r.id, tier: r.tier, entries, bytes: entries.reduce((s, e) => s + e.bytes, 0) };
  });
  let total = ads.reduce((s, a) => s + a.bytes, 0);
  if (total <= capBytes) return { totalBytes: total, prunedAds: 0, freedBytes: 0 };

  const aged = await Promise.all(
    ads.map(async (a) => {
      const times = await Promise.all(a.entries.map(async (e) => (await archiveFilePath(e).then((f) => (f ? stat(f.path) : null)))?.mtimeMs ?? 0));
      return { ...a, archivedAt: Math.max(0, ...times), keep: a.tier === "winner" || a.tier === "loser" };
    }),
  );
  aged.sort((a, b) => Number(a.keep) - Number(b.keep) || a.archivedAt - b.archivedAt);
  let prunedAds = 0;
  let freedBytes = 0;
  for (const ad of aged) {
    if (total <= capBytes) break;
    for (const entry of ad.entries) {
      const abs = resolveInRoot(entry.file);
      if (abs) await rm(abs, { force: true }).catch(() => {});
    }
    await prisma.competitorAd.update({ where: { id: ad.id }, data: { archive: Prisma.DbNull } });
    total -= ad.bytes;
    freedBytes += ad.bytes;
    prunedAds++;
  }
  return { totalBytes: total, prunedAds, freedBytes };
}
