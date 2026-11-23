import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { mp4DurationSeconds, parseAudioPartSpec, plausibleTranscript, sniffMedia, type AudioPartSpec, type SniffedType } from "../src/lib/bot/mediaCore";
import { buildVoiceRequest, postChatCompletion, readVoiceAnswer, voiceModel } from "../src/lib/bot/mediaModels";

/**
 * The one live check voice understanding needs before BOT_MEDIA_VOICE is switched on: which
 * audio shape the transcription endpoint accepts for a clip exactly as Messenger delivers it.
 * The server has no ffmpeg, so the clip must go as received (or rewrapped without decoding), and
 * the format names OpenRouter's upstreams accept for an AAC-in-MP4 clip are not documented.
 *
 * It posts each local file in each candidate shape, with the very request production builds
 * (mediaModels.buildVoiceRequest), and prints for each: HTTP status, the upstream provider that
 * served it, audio and video tokens billed, the transcript, cost and latency.
 *
 * No database, no Meta call, no .env: it reads local files and talks to OpenRouter only. This is
 * real spend (a few cents) on a real key, so the key is named explicitly:
 *
 *   PROBE_OPENROUTER_API_KEY=sk-or-…  a key with its own small limit (preferred: the bot's sale
 *                                     safety net runs on the main key's last dollars)
 *   --allow-shared-key                use OPENROUTER_API_KEY instead; refused under $1.50 of credit
 *
 * How to get the clips (no customer data): switch the bot off for your own test thread, send the
 * Page four voice notes from your own account — a Georgian sentence with a phone number and an
 * address, 5 s of silence, a Russian sentence, a 90 s note — read the thread with the read-only
 * Graph GET, and download each file_url into a scratch folder. Controls: the same sentence as
 * .wav and .mp3 made with ffmpeg on the laptop.
 *
 *   npx tsx scripts/probe-voice-format.ts [--model slug] [--provider slug[,slug]] [--shapes a,b]
 *                                        [--max-usd 0.25] [--timeout 60] clip1.mp4 [clip2.mp4 …]
 *
 * Accept a shape only if every clip answers 200 with media tokens above zero, the first clip's
 * transcript matches word for word including all nine digits, the silent clip comes back as no
 * speech, the Russian one in Cyrillic, and the long one finishes. Then set
 * BOT_MEDIA_AUDIO_PART=<shape>, BOT_MEDIA_VOICE_PROVIDER=<the upstream's slug> and BOT_MEDIA_VOICE=1.
 */

const MP4_SHAPES = ["input_audio:m4a", "input_audio:mp4", "input_audio:aac", "video_url", "adts"];
const MIN_SHARED_CREDIT_USD = 1.5;

type Options = { files: string[]; model: string; providers: string[]; shapes: string[]; maxUsd: number; timeoutMs: number; allowSharedKey: boolean };

function usage(problem?: string): never {
  if (problem) process.stderr.write(`${problem}\n\n`);
  process.stderr.write(
    [
      "Usage: PROBE_OPENROUTER_API_KEY=… npx tsx scripts/probe-voice-format.ts [options] clip1.mp4 [clip2.mp4 …]",
      "",
      "  --model <slug>         transcription model (default: BOT_MEDIA_VOICE_MODEL or the pinned Gemini Flash)",
      "  --provider <slug,…>    pin OpenRouter upstream(s), as production does with BOT_MEDIA_VOICE_PROVIDER",
      `  --shapes <a,b,…>       shapes to try for an MP4 clip (default: ${MP4_SHAPES.join(",")})`,
      "  --max-usd <n>          stop once this run's reported cost passes n (default 0.25)",
      "  --timeout <seconds>    per request (default 60)",
      `  --allow-shared-key     use OPENROUTER_API_KEY when PROBE_OPENROUTER_API_KEY is not set (needs $${MIN_SHARED_CREDIT_USD.toFixed(2)} of credit)`,
      "",
    ].join("\n"),
  );
  process.exit(problem ? 1 : 0);
}

function parseArgs(argv: string[]): Options {
  const options: Options = { files: [], model: voiceModel(), providers: [], shapes: MP4_SHAPES, maxUsd: 0.25, timeoutMs: 60_000, allowSharedKey: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = () => argv[++i] ?? usage(`${arg} needs a value`);
    if (arg === "--help" || arg === "-h") usage();
    else if (arg === "--model") options.model = value();
    else if (arg === "--provider") options.providers.push(...value().split(",").map((slug) => slug.trim()).filter(Boolean));
    else if (arg === "--shapes") options.shapes = value().split(",").map((shape) => shape.trim()).filter(Boolean);
    else if (arg === "--max-usd") options.maxUsd = Number(value());
    else if (arg === "--timeout") options.timeoutMs = Number(value()) * 1_000;
    else if (arg === "--allow-shared-key") options.allowSharedKey = true;
    else if (arg.startsWith("--")) usage(`unknown option ${arg}`);
    else options.files.push(arg);
  }
  if (options.files.length === 0) usage("no audio files given");
  if (!(options.maxUsd > 0) || !(options.timeoutMs > 0)) usage("--max-usd and --timeout must be positive numbers");
  for (const shape of options.shapes) {
    if (!parseAudioPartSpec(shape)) usage(`unknown shape ${shape}`);
  }
  return options;
}

async function getJson(url: string, apiKey: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
    const body = (await response.json()) as { data?: Record<string, unknown> };
    return response.ok && body.data ? body.data : null;
  } catch {
    return null;
  }
}

/**
 * Refuses to spend from a key that has little left. A key with its own limit is judged by that
 * limit; the account's main key by the account's credit, because that credit is also what the
 * bot's order safety net runs on.
 */
async function checkBalance(apiKey: string, shared: boolean): Promise<void> {
  const key = await getJson("https://openrouter.ai/api/v1/key", apiKey);
  const remaining = key?.limit_remaining;
  if (typeof remaining === "number") {
    process.stdout.write(`Key limit: $${remaining.toFixed(4)} remaining of $${Number(key?.limit ?? 0).toFixed(2)}\n`);
    if (remaining <= 0) throw new Error("this key's limit is used up");
    return;
  }
  const credits = await getJson("https://openrouter.ai/api/v1/credits", apiKey);
  const total = credits?.total_credits;
  const used = credits?.total_usage;
  if (typeof total !== "number" || typeof used !== "number") {
    if (shared) throw new Error("could not read the account's credit, and this is the bot's own key: not spending blind");
    process.stdout.write("The key has no limit of its own and the account's credit could not be read.\n");
    return;
  }
  const left = total - used;
  process.stdout.write(`Account credit: $${left.toFixed(2)}\n`);
  if (left < MIN_SHARED_CREDIT_USD) {
    throw new Error(`the account has $${left.toFixed(2)}, under the $${MIN_SHARED_CREDIT_USD.toFixed(2)} this check leaves for the bot — top up, or use a key with its own limit`);
  }
}

type Outcome = { file: string; shape: string; status: number | null; ok: boolean; heard: boolean; provider: string | null };

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const ownKey = process.env.PROBE_OPENROUTER_API_KEY?.trim();
  const sharedKey = options.allowSharedKey ? process.env.OPENROUTER_API_KEY?.trim() : undefined;
  const apiKey = ownKey || sharedKey;
  if (!apiKey) usage("set PROBE_OPENROUTER_API_KEY (a key with a small limit), or pass --allow-shared-key to use OPENROUTER_API_KEY");
  await checkBalance(apiKey, !ownKey);
  process.stdout.write(`Model: ${options.model}${options.providers.length ? `, pinned to ${options.providers.join(", ")}` : ""}\n`);

  const outcomes: Outcome[] = [];
  let spentUsd = 0;

  for (const file of options.files) {
    const bytes = new Uint8Array(await readFile(file));
    const container: SniffedType = sniffMedia(bytes);
    const seconds = container === "mp4" ? mp4DurationSeconds(bytes) : null;
    process.stdout.write(`\n=== ${basename(file)} — ${bytes.length} bytes, sniffed as ${container}${seconds !== null ? `, ${seconds.toFixed(1)} s` : ""}\n    first bytes: ${hex(bytes.subarray(0, 12))}\n`);

    // A file that already is mp3, wav, ogg or raw aac has one shape: itself. Those are the controls.
    const shapes = container === "mp4" ? options.shapes : [`input_audio:${container}`];
    for (const shape of shapes) {
      const spec = parseAudioPartSpec(shape) as AudioPartSpec;
      const request = buildVoiceRequest({ bytes, container, spec, model: options.model, providers: options.providers });
      if (!request) {
        process.stdout.write(`\n--- ${shape}\n    not sent: the file cannot be put in this shape\n`);
        outcomes.push({ file, shape, status: null, ok: false, heard: false, provider: null });
        continue;
      }
      if (spentUsd >= options.maxUsd) {
        process.stdout.write(`\nStopped: this run has cost $${spentUsd.toFixed(4)}, at the --max-usd of $${options.maxUsd}.\n`);
        return summarize(outcomes, spentUsd);
      }
      process.stdout.write(`\n--- ${request.sent}\n`);
      try {
        const reply = await postChatCompletion(request.body, { apiKey, signal: AbortSignal.timeout(options.timeoutMs) });
        spentUsd += reply.costUsd ?? 0;
        const answer = readVoiceAnswer(reply);
        const verdict = answer ? plausibleTranscript({ transcript: answer.transcript, seconds, audioTokens: reply.audioTokens, videoTokens: reply.videoTokens }) : null;
        const heard = reply.audioTokens + reply.videoTokens > 0;
        process.stdout.write(
          [
            `    status ${reply.status}   provider ${reply.provider ?? "?"}   model ${reply.model ?? "?"}   finish ${reply.finishReason ?? "?"}`,
            `    audio tokens ${reply.audioTokens}   video tokens ${reply.videoTokens}   cost $${(reply.costUsd ?? 0).toFixed(6)}   ${reply.latencyMs} ms`,
            reply.error ? `    error: ${reply.error}` : "",
            answer
              ? `    speech ${answer.speech}   language ${answer.language}   check: ${verdict?.ok ? "plausible" : verdict?.reason}\n    transcript: ${answer.transcript || "(empty)"}${answer.uncertain.length ? `\n    uncertain: ${answer.uncertain.join(" | ")}` : ""}`
              : reply.error
                ? ""
                : `    the answer is not the schema's JSON: ${(reply.content ?? "(no content)").slice(0, 300)}`,
          ]
            .filter(Boolean)
            .join("\n") + "\n",
        );
        outcomes.push({ file, shape: request.sent, status: reply.status, ok: reply.status === 200 && !reply.error && answer !== null, heard, provider: reply.provider });
      } catch (err) {
        process.stdout.write(`    no answer: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}\n`);
        outcomes.push({ file, shape: request.sent, status: null, ok: false, heard: false, provider: null });
      }
    }
  }
  summarize(outcomes, spentUsd);
}

function summarize(outcomes: Outcome[], spentUsd: number): void {
  process.stdout.write(`\n=== Summary (this run cost $${spentUsd.toFixed(4)})\n`);
  const shapes = [...new Set(outcomes.map((outcome) => outcome.shape))];
  for (const shape of shapes) {
    const tried = outcomes.filter((outcome) => outcome.shape === shape);
    const good = tried.filter((outcome) => outcome.ok && outcome.heard);
    const providers = [...new Set(tried.map((outcome) => outcome.provider).filter(Boolean))].join(", ") || "?";
    process.stdout.write(`  ${shape.padEnd(18)} ${good.length}/${tried.length} clips answered 200 with media tokens   (served by ${providers})\n`);
  }
  process.stdout.write(
    "\nA shape passes only if ALL clips did, and you have read the transcripts above: the Georgian one word for word\n" +
      "with every digit of the phone number, the silent one as speech none, the Russian one in Cyrillic.\n",
  );
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
