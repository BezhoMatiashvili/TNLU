import sharp from "sharp";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Media handling for competitor ads: a stored thumbnail for the gallery, and — when ffmpeg is
 * installed — objective measurements of a video file plus a few key frames.
 *
 * ffmpeg is optional on purpose. The droplet does not have it (checked 2026-09-27) and installing
 * it is a production-server change the owner decides on; without it every ad is still fully read by
 * Gemini, only the numeric cut/loudness measurements and the filmstrip are missing.
 */

const THUMB_EDGE = 480;
const FRAME_EDGE = 320;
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

function reduceAspect(w: number, h: number): string {
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const known: [string, number][] = [
    ["9:16", 9 / 16],
    ["4:5", 4 / 5],
    ["1:1", 1],
    ["16:9", 16 / 9],
  ];
  const ratio = w / h;
  const near = known.find(([, r]) => Math.abs(r - ratio) < 0.03);
  if (near) return near[0];
  const g = gcd(w, h);
  return `${w / g}:${h / g}`;
}

/** Measures a video and grabs up to 3 key frames. Null when ffmpeg is missing or the file is unreadable. */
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

    const frames: KeyFrame[] = [];
    const at = [0.3, 3, durationSec ? durationSec / 2 : 6].filter((t, i, all) => (!durationSec || t < durationSec) && all.indexOf(t) === i);
    for (const [i, t] of at.entries()) {
      const out = path.join(dir, `f${i}.jpg`);
      const ok = await run(FFMPEG, ["-hide_banner", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `scale=${FRAME_EDGE}:-2`, "-q:v", "6", out])
        .then(() => true)
        .catch(() => false);
      if (ok) frames.push({ atSec: Math.round(t * 10) / 10, jpegBase64: (await readFile(out)).toString("base64") });
    }
    return { measurements, frames };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** First frame of a video as a thumbnail, for videos whose poster image could not be fetched. */
export function thumbFromFrames(frames: KeyFrame[]): Buffer | null {
  const first = frames[0];
  return first ? Buffer.from(first.jpegBase64, "base64") : null;
}
