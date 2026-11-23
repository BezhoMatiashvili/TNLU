import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { CreditFloorError, ModelError, generateStructured, type Reasoning } from "@/lib/competitors/models";
import { clip } from "./core/clip";

/**
 * The learner's one way to a model: a call whose answer must match a zod schema.
 *
 * Claude through the Anthropic API whenever a key is set (the server), like the bot itself
 * (lib/bot/llm.ts): structured output with messages.parse, adaptive thinking, and a system prompt
 * in two blocks so the stable half (instructions and what the bot knows) is cached across the
 * sittings of a run while the list of lessons so far changes after it. Without a key it falls back
 * to generateStructured over OpenRouter (the laptop), which stops at that account's credit floor.
 *
 * BOT_LEARNING_MODEL (default claude-sonnet-5-5), BOT_LEARNING_EFFORT (default medium),
 * BOT_LEARNING_PROVIDER=openrouter forces the fallback, BOT_LEARNING_ANTHROPIC_API_KEY gives the
 * learner a key of its own (with its own spend limit in the Console) so a backfill can never use up
 * the rate limit the customer bot answers on.
 */

type Env = Readonly<Record<string, string | undefined>>;

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export const LEARNING_MODEL = (env: Env = process.env) => env.BOT_LEARNING_MODEL || "claude-sonnet-5-5";

export function LEARNING_EFFORT(env: Env = process.env): Effort {
  return EFFORTS.find((effort) => effort === env.BOT_LEARNING_EFFORT) ?? "medium";
}

/** Dollars the learner may spend in 24 hours, summed from the scan rows (run.ts). */
export function DAILY_CAP_USD(env: Env = process.env): number {
  const cap = Number(env.BOT_LEARNING_DAILY_USD ?? 1);
  return Number.isFinite(cap) && cap >= 0 ? cap : 1;
}

const anthropicKey = (env: Env) => env.BOT_LEARNING_ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY;

export function learningProvider(env: Env = process.env): "anthropic" | "openrouter" {
  return anthropicKey(env) && env.BOT_LEARNING_PROVIDER !== "openrouter" ? "anthropic" : "openrouter";
}

/** The model's OpenRouter slug: BOT_LEARNING_OPENROUTER_MODEL, a slug given as the model, or the Anthropic id rewritten. */
export function openRouterModel(env: Env = process.env): string {
  if (env.BOT_LEARNING_OPENROUTER_MODEL) return env.BOT_LEARNING_OPENROUTER_MODEL;
  const model = LEARNING_MODEL(env);
  return model.includes("/") ? model : `anthropic/${model.replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;
}

// ─── Cost ────────────────────────────────────────────────────────────────────────────────

export type TokenUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

/** USD per million tokens. A cache write costs 1.25x the input price (5-minute cache). */
const PRICES: readonly { prefix: string; input: number; output: number; cacheRead: number; cacheWrite: number }[] = [
  { prefix: "claude-sonnet-5-5", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  { prefix: "claude-opus-5-5", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { prefix: "claude-haiku-5-5", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
];
/** A model the table lacks (a fallback served the call, a new model id) is priced as the dearest row: the daily cap must never undercount. */
const DEAREST = PRICES[1]!;

/** What one call cost, from the usage the API reports. `input_tokens` excludes cached tokens; `output_tokens` includes thinking. */
export function costUsdOf(model: string, usage: TokenUsage): number {
  const price = PRICES.find((row) => model.startsWith(row.prefix)) ?? DEAREST;
  const usd =
    (usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite) /
    1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

// ─── Errors ──────────────────────────────────────────────────────────────────────────────

/**
 * A call that gave nothing usable.
 *
 * `systemic`: the provider or the setup failed (no key, the API down, rate limited, out of
 * credit), so every other call would fail the same way. The run stops and the sitting is NOT
 * counted as tried: three failed tries settle a sitting for good (store.ts MAX_SCAN_ATTEMPTS), and
 * an outage must not use them up. Not systemic: this one reply was unusable (declined, cut off
 * twice, not matching the schema).
 *
 * `costUsd`: what the failed call still cost.
 */
export class LearningModelError extends Error {
  constructor(
    message: string,
    public readonly systemic: boolean,
    public readonly costUsd: number = 0,
  ) {
    super(message);
    this.name = "LearningModelError";
  }
}

const errorText = (err: unknown) => clip(err instanceof Error ? err.message : String(err), 300);

// ─── The call ────────────────────────────────────────────────────────────────────────────

export type StructuredArgs<S extends z.ZodType> = {
  schema: S;
  schemaName: string;
  /** The stable half of the system prompt: the same bytes for every call of a run, so it is cached. */
  system: string;
  /** The half that changes from call to call, sent after the cached block. */
  systemTail?: string;
  user: string;
  /** Room for the answer and the thinking before it (default 8,000). Doubled once when a reply is cut off. */
  maxTokens?: number;
  timeoutMs?: number;
  /**
   * Reads the reply's JSON before the schema does (core/normalise.ts): a value outside one of the
   * schema's lists is repaired there instead of failing the whole reply. Each repair is one note,
   * logged once per call so the rate of such slips can be read back.
   */
  normalise?: (raw: unknown) => { value: unknown; notes: string[] };
};

export type StructuredResult<T> = {
  data: T;
  /** The model that answered (a fallback model when the first one declined). */
  model: string;
  /** Null only when the provider reported no usage. */
  costUsd: number | null;
  provider: "anthropic" | "openrouter";
  usage: TokenUsage | null;
};

export type ModelDeps = {
  env?: Env;
  /** Tests pass a client whose fetch is a fake. */
  client?: Anthropic;
  openRouter?: typeof generateStructured;
};

const DEFAULT_MAX_TOKENS = 8_000;
/** Above a real call (10-40 s with thinking) and low enough that 8 sittings fit a run (run.ts RUN_DEADLINE_MS). */
const DEFAULT_TIMEOUT_MS = 90_000;
/** Server-side fallbacks exist for these models only; elsewhere the parameter is a 400. */
const HAS_FALLBACKS = /^claude-(?:sonnet-5-5|opus-5-5|opus-5|fable-5-1)(?:$|-)/;

type Parsed<T> = { ok: true; data: T } | { ok: false; error: string };

/**
 * The first thing wrong with a reply, as a sentence the next person can act on: where, what, and what
 * the model wrote there (zod's own message carries neither the received value nor, for a list, the
 * place). Clipped by the caller.
 */
function describeIssues(error: z.ZodError, raw: unknown): string {
  const [first, ...rest] = error.issues;
  if (!first) return errorText(error);
  let value: unknown = raw;
  for (const key of first.path) value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[String(key)] : undefined;
  const got = value === undefined ? "nothing" : clip(JSON.stringify(value) ?? String(value), 60);
  return `${first.path.map(String).join(".") || "(the reply)"}: ${first.message} (got ${got})${rest.length > 0 ? `, and ${rest.length} more` : ""}`;
}

/**
 * The SDK's zod format with a parse that reports instead of throwing. messages.parse() parses
 * inside the SDK and throws when the text does not fit the schema, which loses the message: a
 * reply cut off by max_tokens could then not be told from a wrong one, and its cost not counted.
 * The same parse, step by step (the SDK's is JSON.parse then schema.safeParse), so that a reply can
 * be normalised between the two and a refusal can say which value broke it.
 */
function reportingFormat<S extends z.ZodType>(schema: S, schemaName: string, normalise?: StructuredArgs<S>["normalise"]) {
  const format = betaZodOutputFormat(schema);
  return {
    ...format,
    parse: (content: string): Parsed<z.infer<S>> => {
      let raw: unknown;
      try {
        raw = JSON.parse(content);
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
      const read = normalise ? normalise(raw) : { value: raw, notes: [] };
      const result = schema.safeParse(read.value);
      if (!result.success) return { ok: false, error: describeIssues(result.error, raw) };
      if (read.notes.length > 0) {
        console.warn(`[bot-learning] ${schemaName}: ${read.notes.length} value(s) outside the model's lists were read, not refused: ${clip(read.notes.join("; "), 400)}`);
      }
      return { ok: true, data: result.data };
    },
  };
}

let anthropicClient: Anthropic | null = null;
let anthropicClientKey: string | null = null;

function clientFor(env: Env): Anthropic {
  const apiKey = anthropicKey(env);
  if (!apiKey) throw new LearningModelError("No Anthropic API key is set for the learner.", true);
  if (!anthropicClient || anthropicClientKey !== apiKey) {
    anthropicClient = new Anthropic({ apiKey });
    anthropicClientKey = apiKey;
  }
  return anthropicClient;
}

/**
 * What a call that timed out is charged: the provider bills the answer it was still writing and
 * reports no usage, so the learner counts a flat estimate (a call that fills its 8,000 tokens is
 * about $0.08). On its scan row it makes the daily cap bind: ten such sittings reach it.
 */
export const TIMEOUT_COST_USD = 0.1;

/** Whether the API answers a one-token request within 10 s (no retry): the way to tell an outage from a sitting too long to finish. */
async function apiAnswers(client: Anthropic, model: string): Promise<boolean> {
  try {
    await client.messages.create({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }, { timeout: 10_000, maxRetries: 0 });
    return true;
  } catch {
    return false;
  }
}

async function viaAnthropic<S extends z.ZodType>(args: StructuredArgs<S>, env: Env, client: Anthropic): Promise<StructuredResult<z.infer<S>>> {
  const model = LEARNING_MODEL(env);
  const format = reportingFormat(args.schema, args.schemaName, args.normalise);
  const system: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: "text", text: args.system, cache_control: { type: "ephemeral" } },
    ...(args.systemTail ? [{ type: "text" as const, text: args.systemTail }] : []),
  ];
  let maxTokens = args.maxTokens ?? DEFAULT_MAX_TOKENS;
  let spent = 0;
  for (let attempt = 1; ; attempt++) {
    let message;
    try {
      message = await client.beta.messages.parse(
        {
          model,
          max_tokens: maxTokens,
          system,
          messages: [{ role: "user", content: args.user }],
          thinking: { type: "adaptive" },
          output_config: { effort: LEARNING_EFFORT(env), format },
          // A safety-classifier decline is retried server-side on another model where it can be.
          ...(HAS_FALLBACKS.test(model) ? { fallbacks: "default" as const, betas: ["server-side-fallback-2026-07-01"] } : {}),
        },
        // One retry, not the SDK's two: with the timeout this bounds a call at three minutes.
        { timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxRetries: 1 },
      );
    } catch (err) {
      // A request that timed out is either an outage or this sitting's own answer being too long to
      // finish in time (a sitting of fifteen owner lines with hundreds of lines between them). A
      // one-token request tells them apart. If the API answers it, the sitting is the problem: it is
      // counted against the sitting, with a flat cost since no usage came back, so three such tries
      // settle it and the queue behind it is not held up for good. Without this a head-of-queue
      // sitting that never finishes was retried every 15 minutes, unpriced, and blocked everything.
      if (err instanceof Anthropic.APIConnectionTimeoutError && (await apiAnswers(client, model))) {
        throw new LearningModelError(
          `${args.schemaName}: no answer within ${(args.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000} s.`,
          false,
          Math.round((spent + TIMEOUT_COST_USD) * 1e6) / 1e6,
        );
      }
      // Every other API failure is the provider's or the setup's: a bad key, a rate limit, the API
      // down, a parameter this model rejects. None of them says anything about this sitting.
      if (err instanceof Anthropic.APIError) {
        throw new LearningModelError(`Anthropic API error${err.status ? ` ${err.status}` : ""}: ${errorText(err)}`, true, spent);
      }
      throw new LearningModelError(`The model call failed: ${errorText(err)}`, false, spent);
    }
    const usage = message.usage;
    spent = Math.round((spent + costUsdOf(message.model, usage)) * 1e6) / 1e6;
    console.info(
      `[bot-learning] ${message.model} ${args.schemaName} stop=${message.stop_reason} in=${usage.input_tokens} ` +
        `cache_read=${usage.cache_read_input_tokens ?? 0} out=${usage.output_tokens}`,
    );
    if (message.stop_reason === "refusal") {
      throw new LearningModelError(`The model declined to answer (${message.stop_details?.category ?? "no category"}).`, false, spent);
    }
    if (message.stop_reason === "max_tokens") {
      // A cut-off JSON object cannot be repaired by asking again with the same room.
      if (attempt === 1) {
        maxTokens *= 2;
        continue;
      }
      throw new LearningModelError(`${args.schemaName}: the reply hit max_tokens (${maxTokens}) twice.`, false, spent);
    }
    const parsed = message.parsed_output;
    if (!parsed) throw new LearningModelError(`${args.schemaName}: the reply held no text.`, false, spent);
    if (!parsed.ok) throw new LearningModelError(`${args.schemaName}: ${parsed.error}`, false, spent);
    return { data: parsed.data, model: message.model, costUsd: spent, provider: "anthropic", usage };
  }
}

const OPENROUTER_EFFORT: Record<Effort, NonNullable<Reasoning["effort"]>> = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };

async function viaOpenRouter<S extends z.ZodType>(
  args: StructuredArgs<S>,
  env: Env,
  generate: typeof generateStructured,
): Promise<StructuredResult<z.infer<S>>> {
  if (!env.OPENROUTER_API_KEY) throw new LearningModelError("No model key is set for the learner (ANTHROPIC_API_KEY or OPENROUTER_API_KEY).", true);
  try {
    const result = await generate({
      schema: args.schema,
      schemaName: args.schemaName,
      system: args.systemTail ? `${args.system}\n\n${args.systemTail}` : args.system,
      user: args.user,
      model: openRouterModel(env),
      maxTokens: args.maxTokens ?? DEFAULT_MAX_TOKENS,
      timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      reasoning: { effort: OPENROUTER_EFFORT[LEARNING_EFFORT(env)] },
    });
    return { data: result.data, model: result.model, costUsd: result.cost, provider: "openrouter", usage: null };
  } catch (err) {
    // The balance the customer bot runs on is at its floor: nothing to do with this sitting.
    if (err instanceof CreditFloorError) throw new LearningModelError(err.message, true);
    if (err instanceof ModelError) throw new LearningModelError(err.message, err.retryable);
    throw new LearningModelError(`The model call failed: ${errorText(err)}`, false);
  }
}

/** One model call whose answer matches `schema`, or a LearningModelError. */
export async function callStructured<S extends z.ZodType>(args: StructuredArgs<S>, deps: ModelDeps = {}): Promise<StructuredResult<z.infer<S>>> {
  const env = deps.env ?? process.env;
  if (deps.client || learningProvider(env) === "anthropic") return viaAnthropic(args, env, deps.client ?? clientFor(env));
  return viaOpenRouter(args, env, deps.openRouter ?? generateStructured);
}
