import sharp from "sharp";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Media handling for competitor ads: a stored thumbnail for the gallery, a perceptual hash that
 * recognises one creative across many ads, and — when ffmpeg is installed — objective measurements
 * of a video file plus a few key frames.
 *
 * ffmpeg is optional on purpose. The droplet does not have it (checked 2026-09-27) and installing
 * it is a production-server change the owner decides on; without it every ad is still fully read by
 * Gemini, only the numeric cut/loudness measurements and the filmstrip are missing.
 */

const THUMB_EDGE = 480;
/** Filmstrip frames are stored in the DB, so they stay small; teardowns re-extract larger ones from the archive. */
const FRAME_EDGE = 360;
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

export async function makeThumb(bytes: Buffer): Promise<Buffer | null> {
  try {
    return await sharp(bytes)
      .rotate()
      .resize(THUMB_EDGE, THUMB_EDGE, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 72 })
      .toBuffer();
  } catch {
    return null;
  }
}

export async function imageDimensions(bytes: Buffer): Promise<{ width: number; height: number } | null> {
  const meta = await sharp(bytes).metadata().catch(() => null);
  return meta?.width && meta.height ? { width: meta.width, height: meta.height } : null;
}

/** Re-encoded JPEG for a vision model: smaller than most originals, and a MIME type every provider accepts. */
export async function imageForModel(bytes: Buffer, edge = 1280): Promise<Buffer | null> {
  return sharp(bytes)
    .rotate()
    .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer()
    .catch(() => null);
}

// ─── Aspect ──────────────────────────────────────────────────────────────────────────────

const KNOWN_ASPECTS: [string, number][] = [
  ["9:16", 9 / 16],
  ["4:5", 4 / 5],
  ["1:1", 1],
  ["16:9", 16 / 9],
];

/**
 * "9:16", "4:5", "1:1", "16:9"… from a pixel size. Meta re-encodes to odd sizes (360×598, 391×480),
 * and the feed crops or letterboxes a few percent anyway, so a size within 8 % of a standard shape
 * counts as that shape; anything else is reported as its reduced ratio ("41:30").
 */
export function reduceAspect(w: number, h: number): string {
  const ratio = w / h;
  const near = KNOWN_ASPECTS.map(([name, r]) => ({ name, off: Math.abs(ratio / r - 1) })).sort((a, b) => a.off - b.off)[0]!;
  if (near.off <= 0.08) return near.name;
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const g = gcd(w, h);
  return `${w / g}:${h / g}`;
}

/**
 * The displayed shape of a stored thumbnail (makeThumb keeps the aspect). Null for Meta's 64×64
 * `thumbnail_url` previews of our own ads, whose square shape says nothing about the creative.
 */
export async function thumbAspect(thumb: Buffer): Promise<string | null> {
  const size = await imageDimensions(thumb);
  if (!size || Math.max(size.width, size.height) < MIN_USEFUL_EDGE) return null;
  return reduceAspect(size.width, size.height);
}

/** Below this long edge an image is a Marketing API preview, not the creative. */
export const MIN_USEFUL_EDGE = 200;

// ─── Perceptual hash: one creative across many ads ──────────────────────────────────────

/**
 * 64-bit difference hash (dHash) as 16 hex chars: grayscale, squeezed to 9×8, each bit = "is this
 * pixel brighter than its right neighbour". Re-encodes, resizes and small overlays move only a few
 * bits, so copies of one creative land within a small Hamming distance of each other.
 */
export async function visualHash(bytes: Buffer): Promise<string | null> {
  try {
    const { data, info } = await sharp(bytes)
      .rotate()
      .flatten({ background: "#ffffff" })
      .grayscale()
      .resize(9, 8, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const ch = info.channels;
    let hex = "";
    for (let y = 0; y < 8; y++) {
      let byte = 0;
      for (let x = 0; x < 8; x++) {
        const left = data[(y * 9 + x) * ch]!;
        const right = data[(y * 9 + x + 1) * ch]!;
        byte = (byte << 1) | (left > right ? 1 : 0);
      }
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  } catch {
    return null;
  }
}

const HEX16 = /^[0-9a-f]{16}$/i;

/** Differing bits between two visual hashes; Infinity when either is not a 16-hex hash. */
export function hamming(a: string, b: string): number {
  if (!HEX16.test(a) || !HEX16.test(b)) return Number.POSITIVE_INFINITY;
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16);
    while (x) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

// ─── ffmpeg ──────────────────────────────────────────────────────────────────────────────

function run(bin: string, args: string[], timeoutMs = 90_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

let ffmpegProbe: Promise<boolean> | null = null;
export function ffmpegAvailable(): Promise<boolean> {
  ffmpegProbe ??= Promise.all([run(FFMPEG, ["-version"], 10_000), run(FFPROBE, ["-version"], 10_000)])
    .then(() => true)
    .catch(() => false);
  return ffmpegProbe;
}

export type VideoMeasurements = {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  /** "9:16", "1:1", "16:9"… reduced from the pixel size. */
  aspect: string | null;
  fps: number | null;
  hasAudio: boolean;
  /** Timestamps (s) where ffmpeg's scene detector saw a hard cut. */
  cuts: number[];
  cutsPerTenSec: number | null;
  avgShotSec: number | null;
  /** Integrated loudness (EBU R128). Social platforms normalize around -14 LUFS. */
  loudnessLufs: number | null;
  /** Seconds of silence at the very start — dead air before anything is said or played. */
  silentStartSec: number | null;
};

export type KeyFrame = { atSec: number; jpegBase64: string };

const SCENE_THRESHOLD = 0.3;

/**
 * Filmstrip moments: the hook (0.3 s, 1.5 s, 3 s) and the body (25/50/75 %), at most 6, at least
 * 0.5 s apart so a short video does not get near-duplicate frames.
 */
export function keyFrameTimes(durationSec: number | null): number[] {
  const d = durationSec && durationSec > 0 ? durationSec : null;
  const wanted = [0.3, 1.5, 3, ...(d ? [d * 0.25, d * 0.5, d * 0.75] : [6])]
    .filter((t) => !d || t < d - 0.05)
    .sort((a, b) => a - b);
  const times: number[] = [];
  for (const t of wanted) {
    if (times.length && t - times[times.length - 1]! < 0.5) continue;
    times.push(Math.round(t * 10) / 10);
  }
  return times.slice(0, 6);
}

async function grabFrames(file: string, dir: string, times: number[], edge: number): Promise<KeyFrame[]> {
  const frames: KeyFrame[] = [];
  // Long edge = `edge`, whatever the orientation.
  const scale = `scale='if(gt(iw,ih),${edge},-2)':'if(gt(iw,ih),-2,${edge})'`;
  for (const [i, t] of times.entries()) {
    const out = path.join(dir, `f${edge}_${i}.jpg`);
    const ok = await run(FFMPEG, ["-hide_banner", "-y", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", scale, "-q:v", "6", out])
      .then(() => true)
      .catch(() => false);
    const bytes = ok ? await readFile(out).catch(() => null) : null;
    if (bytes?.byteLength) frames.push({ atSec: Math.round(t * 10) / 10, jpegBase64: bytes.toString("base64") });
  }
  return frames;
}

/** Measures a video and grabs up to 6 key frames. Null when ffmpeg is missing or the file is unreadable. */
export async function measureVideo(bytes: Buffer): Promise<{ measurements: VideoMeasurements; frames: KeyFrame[] } | null> {
  if (!(await ffmpegAvailable())) return null;
  const dir = await mkdtemp(path.join(tmpdir(), "tnlu-ad-"));
  const file = path.join(dir, "ad.mp4");
  try {
    await writeFile(file, bytes);
    const probe = JSON.parse(
      (await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file])).stdout,
    ) as {
      streams?: { codec_type?: string; width?: number; height?: number; avg_frame_rate?: string }[];
      format?: { duration?: string };
    };
    const video = probe.streams?.find((s) => s.codec_type === "video");
    const hasAudio = Boolean(probe.streams?.some((s) => s.codec_type === "audio"));
    const durationSec = probe.format?.duration ? Number(probe.format.duration) : null;
    const [num, den] = (video?.avg_frame_rate ?? "0/1").split("/").map(Number);
    const fps = num && den ? Math.round((num / den) * 10) / 10 : null;

    const sceneRun = await run(FFMPEG, [
      "-hide_banner", "-i", file, "-an",
      "-filter:v", `select='gt(scene,${SCENE_THRESHOLD})',showinfo`,
      "-f", "null", "-",
    ]).catch((err: { stderr?: string }) => ({ stderr: err.stderr ?? "" }));
    const cuts = [...sceneRun.stderr.matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((m) => Math.round(Number(m[1]) * 100) / 100);

    let loudnessLufs: number | null = null;
    let silentStartSec: number | null = null;
    if (hasAudio) {
      const audioRun = await run(FFMPEG, [
        "-hide_banner", "-i", file, "-vn",
        "-af", "silencedetect=noise=-35dB:d=0.3,ebur128=framelog=quiet",
        "-f", "null", "-",
      ]).catch((err: { stderr?: string }) => ({ stderr: err.stderr ?? "" }));
      const integrated = /Integrated loudness:\s*\n\s*I:\s*(-?\d+(?:\.\d+)?) LUFS/.exec(audioRun.stderr);
      loudnessLufs = integrated ? Number(integrated[1]) : null;
      const firstSilence = /silence_start: (-?\d+(?:\.\d+)?)[\s\S]*?silence_end: (\d+(?:\.\d+)?)/.exec(audioRun.stderr);
      silentStartSec = firstSilence && Number(firstSilence[1]) <= 0.05 ? Math.round(Number(firstSilence[2]) * 10) / 10 : 0;
    }

    const shots = cuts.length + 1;
    const measurements: VideoMeasurements = {
      durationSec: durationSec ? Math.round(durationSec * 10) / 10 : null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      aspect: video?.width && video?.height ? reduceAspect(video.width, video.height) : null,
      fps,
      hasAudio,
      cuts,
      cutsPerTenSec: durationSec ? Math.round((cuts.length / durationSec) * 100) / 10 : null,
      avgShotSec: durationSec ? Math.round((durationSec / shots) * 10) / 10 : null,
      loudnessLufs,
      silentStartSec,
    };
    const frames = await grabFrames(file, dir, keyFrameTimes(durationSec), FRAME_EDGE);
    return { measurements, frames };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Larger frames at given times, for a model that should read on-screen text (teardowns). Empty without ffmpeg. */
export async function extractFrames(bytes: Buffer, times: number[], edge = 720): Promise<KeyFrame[]> {
  if (!times.length || !(await ffmpegAvailable())) return [];
  const dir = await mkdtemp(path.join(tmpdir(), "tnlu-frames-"));
  try {
    const file = path.join(dir, "ad.mp4");
    await writeFile(file, bytes);
    return await grabFrames(file, dir, times, edge);
  } catch {
    return [];
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** First frame of a video as a thumbnail, for videos whose poster image could not be fetched. */
export function thumbFromFrames(frames: KeyFrame[]): Buffer | null {
  const first = frames[0];
  return first ? Buffer.from(first.jpegBase64, "base64") : null;
}

/**
 * The gallery thumbnail of a video: its poster when that is a real image, else the first key frame.
 * Our own ads' posters are the Marketing API's 64×64 `thumbnail_url` — useless as a picture and
 * misleading as an aspect — so a frame of the actual video wins over those.
 */
export async function chooseVideoThumb(poster: Buffer | null, frames: KeyFrame[]): Promise<Buffer | null> {
  if (poster) {
    const size = await imageDimensions(poster);
    if (size && Math.max(size.width, size.height) >= MIN_USEFUL_EDGE) return makeThumb(poster);
  }
  const frame = thumbFromFrames(frames);
  if (frame) return makeThumb(frame);
  return poster ? makeThumb(poster) : null;
}
