import { z } from "zod";
import { requireEnv } from "@/lib/meta/client";

/**
 * The two model surfaces the competitor pipeline uses, both through the app's existing OpenRouter
 * key:
 *
 * - Gemini 2.5 (chat/completions) — the only one that can SEE an ad (image, and full video with its
 *   Georgian voiceover) and WRITE (reports, new ad copy). Its JSON is requested with a JSON Schema
 *   generated from a zod schema and re-validated with that same schema, so a malformed answer is a
 *   typed error, never a half-read object.
 * - TypeSafe Jev 1.13 (alpha/decisions) — a "decisions" model: text in, typed answers out (a choice
 *   among named options, a yes/no probability, or a position on an ordered scale), each with
 *   probabilities. It cannot read media or write prose, so it judges the text Gemini extracted.
 *   About 0.25s and a fraction of a cent per ad, which is what makes classifying every ad affordable.
 */

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";

// One model per job, each overridable per server. Ids are pinned to dated slugs (never `~…-latest`
// aliases), so a provider-side upgrade cannot silently change what a stored reading means. Chosen by
// a bake-off on real Georgian ads (2026-09-28): the Gemini 2.5 models these replace expire on
// OpenRouter on 2026-10-20, and 2.5 Flash once wrote video times as minutes.
/**
 * Watches a creative (video with its audio, or an image) and writes down the facts — call A. Only
 * Gemini accepts video (Claude and GPT answer 404 to `video_url`). 3.8 Flash matched human
 * transcripts of Georgian voice-overs (0.97–1.0 word recall), read every price on a dense image,
 * and copies ffmpeg's cut times exactly when they are given — with reasoning effort "low".
 */
export const VISION_MODEL = () => process.env.COMPETITOR_VISION_MODEL || "google/gemini-3.8-flash-20260902";
/** Reads ad copy + call A's notes into the offer/claims facts — call B (text, plus the image for image ads). */
export const READER_MODEL = () => process.env.COMPETITOR_READER_MODEL || VISION_MODEL();
/**
 * Writes reports, profiles and ad copy. Opus 5.5 wrote the most native Georgian and the strongest
 * hooks, with the lowest invented-claim rate (Jev unsupportedClaim 0.11–0.15; every Gemini writer
 * invented terms, e.g. turning a paid memory card into a gift). Jev still checks everything it writes.
 */
export const WRITER_MODEL = () => process.env.COMPETITOR_WRITER_MODEL || "anthropic/claude-opus-5.5-20260921";
/**
 * The strategist half of a winner teardown: it reasons over the reading + key frames (images).
 * The perception half re-watches the video with VISION_MODEL at DEEP_PERCEPTION reasoning —
 * Gemini Pro perceived no better than Flash at 5× the cost.
 */
export const TEARDOWN_MODEL = () => process.env.COMPETITOR_TEARDOWN_MODEL || WRITER_MODEL();
/**
 * The tool-using ad advisor (/competitors/advisor). GPT-5.6 Sol invented no product facts in the
 * bake-off, called 5 tools in parallel, wrote correct Georgian and costs ≈ $0.02 an answer; Opus
 * reasoned best but added small unsupported promises, so it writes the playbook copy instead.
 */
export const ADVISOR_MODEL = () => process.env.COMPETITOR_ADVISOR_MODEL || "openai/gpt-5.6-sol-20260709";
export const DECISION_MODEL = () => process.env.COMPETITOR_DECISION_MODEL || "typesafe/jev-1.13";

/** OpenRouter's unified reasoning control; models without reasoning ignore it. */
export type Reasoning = { effort?: "minimal" | "low" | "medium" | "high"; max_tokens?: number; exclude?: boolean };
/** Bulk reading: "low" gave the same transcripts as "medium" at ~70 % of the cost. */
export const READER_REASONING: Reasoning = { effort: "low" };
/** Re-watching a winner for its teardown: more thinking, and a max_tokens of at least 16k. */
export const DEEP_PERCEPTION: Reasoning = { effort: "high" };

export class ModelError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Credit floor ────────────────────────────────────────────────────────────────────────
// The OpenRouter account that pays for competitor analysis also pays for the customer Messenger bot
// (same key on the droplet). Competitor work must never spend the bot's last dollars, so every call
// from this module first checks the account balance and stops below a reserve. Resumes by itself
// once the account is topped up.

const CREDITS_URL = "https://openrouter.ai/api/v1/credits";
const CREDIT_CACHE_MS = 5 * 60_000;
/** Dollars kept back for the customer bot. */
export const MIN_CREDIT_USD = () => Number(process.env.COMPETITOR_MIN_CREDIT_USD ?? 2);

let creditCache: { at: number; remaining: number | null } | null = null;

/** The account's remaining credit in USD (cached 5 min); null when it could not be read. */
export async function remainingCredit(opts: { fresh?: boolean } = {}): Promise<number | null> {
  if (!opts.fresh && creditCache && Date.now() - creditCache.at < CREDIT_CACHE_MS) return creditCache.remaining;
  let remaining: number | null = null;
  try {
    // The account balance is what the bot runs on, so it is read with the bot's own key.
    const res = await fetch(CREDITS_URL, { headers: { Authorization: `Bearer ${requireEnv("OPENROUTER_API_KEY")}` }, signal: AbortSignal.timeout(10_000) });
    const json = (await res.json()) as { data?: { total_credits?: number; total_usage?: number } };
    if (res.ok && typeof json.data?.total_credits === "number" && typeof json.data.total_usage === "number") {
      remaining = Math.round((json.data.total_credits - json.data.total_usage) * 100) / 100;
    }
  } catch {
    // An unreadable balance must not block analysis; the provider's own 402 still applies.
  }
  creditCache = { at: Date.now(), remaining };
  return remaining;
}

export class CreditFloorError extends Error {
  constructor(public readonly remaining: number) {
    // Generic on purpose: competitor analysis, the ad advisor and the chat-labels job all stop on it.
    super(
      `OpenRouter credit is $${remaining.toFixed(2)}, below the $${MIN_CREDIT_USD()} kept for the customer bot — paid model work is paused until the account is topped up (openrouter.ai/settings/credits).`,
    );
    this.name = "CreditFloorError";
  }
}

async function assertCreditFloor(): Promise<void> {
  const remaining = await remainingCredit();
  if (remaining !== null && remaining < MIN_CREDIT_USD()) throw new CreditFloorError(remaining);
}

/**
 * COMPETITOR_OPENROUTER_API_KEY lets the owner give competitor analysis its own OpenRouter key with a
 * spending limit set on openrouter.ai, so it can never out-spend the bot; the bot's key is the fallback.
 */
const apiKeyForCompetitors = () => process.env.COMPETITOR_OPENROUTER_API_KEY || requireEnv("OPENROUTER_API_KEY");

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<unknown> {
  const apiKey = apiKeyForCompetitors();
  await assertCreditFloor();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ModelError(`Model request failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ModelError(`Model answered HTTP ${res.status} with non-JSON.`, res.status >= 500);
  }
  if (!res.ok) {
    const error = (json as { error?: { message?: string; metadata?: { raw?: unknown; provider_name?: string } } }).error;
    // OpenRouter's own message is often just "Provider returned error"; the provider's reason (e.g.
    // Gemini's "invalid argument" for a schema it cannot compile) is only in metadata.raw.
    const raw = error?.metadata?.raw;
    const detail = raw === undefined ? "" : ` — ${error?.metadata?.provider_name ?? "provider"}: ${(typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 500)}`;
    const message = `${error?.message ?? `HTTP ${res.status}`}${detail}`;
    // 402 here is OpenRouter's in-flight budget, which clears as other requests finish.
    throw new ModelError(message, res.status === 429 || res.status === 402 || res.status >= 500);
  }
  // Keep the cached balance honest between reads, so parallel work (a scan plus several advisor
  // turns) cannot spend past the floor during the 5-minute cache window.
  const cost = (json as { usage?: { cost?: unknown } }).usage?.cost;
  if (typeof cost === "number" && creditCache?.remaining != null) creditCache.remaining -= cost;
  return json;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ModelError) || !err.retryable || attempt >= attempts) throw err;
      await sleep(Math.min(20_000, 1_500 * 2 ** attempt) + Math.random() * 1_000);
    }
  }
}

// ─── Gemini ──────────────────────────────────────────────────────────────────────────────

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "video_url"; video_url: { url: string } };

const Usage = z
  .object({
    prompt_tokens: z.number().optional(),
    completion_tokens: z.number().optional(),
    cost: z.number().optional(),
    prompt_tokens_details: z
      .object({ video_tokens: z.number().nullish(), audio_tokens: z.number().nullish(), image_tokens: z.number().nullish() })
      .loose()
      .nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().nullish() }).loose().nullish(),
  })
  .loose();

const ChatResponse = z.object({
  model: z.string().optional(),
  choices: z
    .array(z.object({ message: z.object({ content: z.string().nullish() }).loose(), finish_reason: z.string().nullish() }).loose())
    .min(1),
  usage: Usage.optional(),
});

/**
 * Token accounting of a call. `videoTokens` is the proof a model actually watched a video: 0 on a
 * video ad means it only read the text (Gemini 3 bills ~66 video + ~25 audio tokens per second).
 */
export type UsageDetail = {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  videoTokens: number;
  audioTokens: number;
  imageTokens: number;
};

function usageDetail(usage: z.infer<typeof Usage> | undefined, into: UsageDetail): UsageDetail {
  if (!usage) return into;
  return {
    promptTokens: into.promptTokens + (usage.prompt_tokens ?? 0),
    completionTokens: into.completionTokens + (usage.completion_tokens ?? 0),
    reasoningTokens: into.reasoningTokens + (usage.completion_tokens_details?.reasoning_tokens ?? 0),
    videoTokens: into.videoTokens + (usage.prompt_tokens_details?.video_tokens ?? 0),
    audioTokens: into.audioTokens + (usage.prompt_tokens_details?.audio_tokens ?? 0),
    imageTokens: into.imageTokens + (usage.prompt_tokens_details?.image_tokens ?? 0),
  };
}

const NO_USAGE: UsageDetail = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, videoTokens: 0, audioTokens: 0, imageTokens: 0 };
/** Structured replies never get more room than this, however often they are truncated. */
const MAX_OUTPUT_TOKENS = 32_000;

/** zod → the JSON Schema dialect Gemini's structured output accepts. */
function toGeminiSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

type JsonSchemaNode = {
  type?: string | string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  maxItems?: number;
  anyOf?: JsonSchemaNode[];
  oneOf?: JsonSchemaNode[];
};

/**
 * Gemini rejects a large response schema that also carries array bounds ("Request contains an
 * invalid argument", found 2026-09-28 on the taxonomy v2 readings), so Google models get the schema
 * without minItems/maxItems — descriptions still ask for the caps — and the caps are enforced after
 * the fact by truncateToSchema().
 */
export function stripArrayBounds<T>(node: T): T {
  if (Array.isArray(node)) return node.map(stripArrayBounds) as T;
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "maxItems" || key === "minItems") continue;
    out[key] = stripArrayBounds(value);
  }
  return out as T;
}

/** Cuts every array in `value` down to its schema's maxItems (a model that ignored a cap still validates). */
export function truncateToSchema(value: unknown, schema: JsonSchemaNode | undefined): unknown {
  if (!schema || value === null || value === undefined) return value;
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) {
    const kind = Array.isArray(value) ? "array" : typeof value;
    const match = branches.find((b) => (Array.isArray(b.type) ? b.type.includes(kind) : b.type === kind));
    return match ? truncateToSchema(value, match) : value;
  }
  if (Array.isArray(value)) {
    const kept = schema.maxItems !== undefined ? value.slice(0, schema.maxItems) : value;
    return kept.map((item) => truncateToSchema(item, schema.items));
  }
  if (typeof value === "object" && schema.properties) {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const [key, child] of Object.entries(schema.properties)) {
      if (key in out) out[key] = truncateToSchema(out[key], child);
    }
    return out;
  }
  return value;
}

const isGoogleModel = (model: string) => model.startsWith("google/") || model.startsWith("~google/");

function extractJson(content: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  return JSON.parse((fenced ? fenced[1]! : content).trim());
}

export type StructuredResult<T> = { data: T; model: string; cost: number | null; usage: UsageDetail };

/**
 * One model call whose answer must match `schema`. A reply that fails validation is retried once
 * with the validation errors quoted back, which is how a model fixes a missed required field; a
 * reply cut off by max_tokens (reasoning tokens count against it) is retried once with twice the room.
 *
 * `temperature` is only sent when given: Google recommends the default 1.0 for Gemini 3 (lower
 * values can cause looping), so readers leave it out; writers pass their own.
 */
export async function generateStructured<S extends z.ZodType>(args: {
  schema: S;
  schemaName: string;
  system: string;
  user: string | ContentPart[];
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  temperature?: number;
  reasoning?: Reasoning;
}): Promise<StructuredResult<z.infer<S>>> {
  const model = args.model ?? VISION_MODEL();
  const messages: { role: string; content: string | ContentPart[] }[] = [
    { role: "system", content: args.system },
    { role: "user", content: args.user },
  ];
  let lastError = "";
  let maxTokens = args.maxTokens ?? 4_000;
  let grown = false;
  const fullSchema = toGeminiSchema(args.schema);
  const sentSchema = isGoogleModel(model) ? stripArrayBounds(fullSchema) : fullSchema;
  // Cost of every attempt counts, including a retry after a reply that failed validation.
  let cost: number | null = null;
  let usage = NO_USAGE;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await withRetry(() =>
      postJson(
        CHAT_URL,
        {
          model,
          messages,
          ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
          max_tokens: maxTokens,
          ...(args.reasoning ? { reasoning: args.reasoning } : {}),
          response_format: {
            type: "json_schema",
            json_schema: { name: args.schemaName, strict: true, schema: sentSchema },
          },
        },
        args.timeoutMs ?? 240_000,
      ),
    );
    const res = ChatResponse.safeParse(raw);
    if (!res.success) throw new ModelError("Model answered in an unexpected shape.", true);
    if (res.data.usage?.cost !== undefined) cost = (cost ?? 0) + res.data.usage.cost;
    usage = usageDetail(res.data.usage, usage);
    const choice = res.data.choices[0]!;
    const content = choice.message.content ?? "";
    if (choice.finish_reason === "length") {
      // A truncated JSON object cannot be repaired by asking again with the same budget.
      if (grown || maxTokens >= MAX_OUTPUT_TOKENS) {
        throw new ModelError(`${args.schemaName}: the reply hit max_tokens (${maxTokens}) before the JSON was complete.`, false);
      }
      maxTokens = Math.min(MAX_OUTPUT_TOKENS, maxTokens * 2);
      grown = true;
      attempt--;
      continue;
    }
    let candidate: unknown;
    try {
      candidate = extractJson(content);
    } catch {
      lastError = "The reply was not valid JSON.";
      messages.push({ role: "assistant", content }, { role: "user", content: `${lastError} Answer again with only the JSON object.` });
      continue;
    }
    const parsed = args.schema.safeParse(truncateToSchema(candidate, fullSchema as JsonSchemaNode));
    if (parsed.success) {
      return { data: parsed.data, model: res.data.model ?? model, cost, usage };
    }
    lastError = z.prettifyError(parsed.error);
    messages.push(
      { role: "assistant", content },
      { role: "user", content: `That JSON does not match the schema:\n${lastError}\nAnswer again with the corrected JSON object only.` },
    );
  }
  throw new ModelError(`Model output never matched ${args.schemaName}: ${lastError.slice(0, 400)}`, false);
}

// ─── Tool-calling chat (the advisor's agent loop) ────────────────────────────────────────

/** A tool the model may call. `parameters` is built from a zod schema with toToolSchema(). */
export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };
export type ToolCall = { id: string; name: string; arguments: string };
export type ChatMessage =
  | { role: "system" | "user"; content: string | ContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
      /** Echoed back unmodified: Gemini 3 thought signatures and Anthropic thinking blocks live here. */
      reasoning_details?: unknown[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

/** zod → JSON Schema for tool parameters (same dialect as structured output). */
export function toToolSchema(schema: z.ZodType): Record<string, unknown> {
  return toGeminiSchema(schema);
}

const ToolChatResponse = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z
        .object({
          message: z
            .object({
              content: z.string().nullish(),
              tool_calls: z
                .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string().nullish() }).loose() }).loose())
                .nullish(),
              reasoning_details: z.array(z.unknown()).nullish(),
            })
            .loose(),
          finish_reason: z.string().nullish(),
        })
        .loose(),
    )
    .min(1),
  usage: Usage.optional(),
});

export type ToolChatTurn = {
  /** Text the model wrote this turn (the final answer when `toolCalls` is empty). */
  content: string;
  /** Several per turn is normal: every model tested calls independent tools in parallel. Run them all. */
  toolCalls: ToolCall[];
  finishReason: string | null;
  model: string;
  cost: number | null;
  usage: UsageDetail;
  /** The assistant message to append to the history, as-is, before the tool results. */
  message: Extract<ChatMessage, { role: "assistant" }>;
};

/**
 * One model turn with tools available. The caller runs the requested tools, appends
 * `{ role: "tool", tool_call_id, content }` messages and calls again until no tools are requested.
 */
export async function chatWithTools(args: {
  messages: ChatMessage[];
  tools: ToolDefinition[];
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  reasoning?: Reasoning;
  /** "none" forces a text answer (used for the final turn when the tool budget is spent). */
  toolChoice?: "auto" | "none" | "required";
}): Promise<ToolChatTurn> {
  const model = args.model ?? ADVISOR_MODEL();
  const raw = await withRetry(() =>
    postJson(
      CHAT_URL,
      {
        model,
        messages: args.messages,
        tools: args.tools.map((t) => ({ type: "function", function: t })),
        tool_choice: args.toolChoice ?? "auto",
        ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
        max_tokens: args.maxTokens ?? 8_000,
        ...(args.reasoning ? { reasoning: args.reasoning } : {}),
      },
      args.timeoutMs ?? 240_000,
    ),
  );
  const res = ToolChatResponse.safeParse(raw);
  if (!res.success) throw new ModelError("Model answered in an unexpected shape.", true);
  const choice = res.data.choices[0]!;
  const toolCalls = (choice.message.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments ?? "{}" }));
  const content = choice.message.content ?? "";
  const reasoningDetails = choice.message.reasoning_details ?? null;
  return {
    content,
    toolCalls,
    finishReason: choice.finish_reason ?? null,
    model: res.data.model ?? model,
    cost: res.data.usage?.cost ?? null,
    usage: usageDetail(res.data.usage, NO_USAGE),
    message: {
      role: "assistant",
      content: content || null,
      ...(toolCalls.length
        ? { tool_calls: toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) }
        : {}),
      ...(reasoningDetails?.length ? { reasoning_details: reasoningDetails } : {}),
    },
  };
}

// ─── Jev decisions ───────────────────────────────────────────────────────────────────────

export type ChoiceQuestion<K extends string = string> = {
  type: "choice";
  instructions: string;
  /** option key → what it means. Put definitions here, not in the instructions. */
  criteria: Record<K, string>;
};
export type NoulQuestion = { type: "noul"; instructions: string; criteria: { true: string; false: string } };
export type ScoreQuestion = { type: "score"; instructions: string; criteria: readonly string[] };
export type DecisionQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;

export type ChoiceAnswer<K extends string> = {
  type: "choice";
  choice: K;
  confidence?: number;
  probabilities?: Partial<Record<K, number>>;
};
/** `noul` is the probability that the "true" criterion holds. */
export type NoulAnswer = { type: "noul"; noul: number };
/** `score` is a position on the question's criteria list, 0 = first level (fractional). */
export type ScoreAnswer = { type: "score"; score: number; confidence?: number; probabilities?: Record<string, number> };

export type AnswerFor<Q> =
  Q extends ChoiceQuestion<infer K> ? ChoiceAnswer<K> : Q extends NoulQuestion ? NoulAnswer : Q extends ScoreQuestion ? ScoreAnswer : never;
export type Answers<Qs extends Record<string, DecisionQuestion>> = { [K in keyof Qs]: AnswerFor<Qs[K]> };

/** Type helper so a question map keeps its literal option keys (and thus typed answers). */
export function defineQuestions<const Qs extends Record<string, DecisionQuestion>>(questions: Qs): Qs {
  return questions;
}

/** Runtime validator built from the questions themselves: a choice must be one of its own keys. */
function answersValidator(questions: Record<string, DecisionQuestion>) {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria) as [string, ...string[]];
      shape[key] = z
        .object({
          type: z.literal("choice"),
          choice: z.enum(keys),
          confidence: z.number().optional(),
          probabilities: z.record(z.string(), z.number()).optional(),
        })
        .loose();
    } else if (q.type === "noul") {
      shape[key] = z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }).loose();
    } else {
      shape[key] = z
        .object({
          type: z.literal("score"),
          score: z.number().min(0).max(q.criteria.length - 1),
          confidence: z.number().optional(),
          probabilities: z.record(z.string(), z.number()).optional(),
        })
        .loose();
    }
  }
  return z.object({
    model: z.string().optional(),
    answers: z.object(shape),
    usage: z.object({ input_tokens: z.number().optional(), cost: z.number().optional() }).loose().optional(),
  });
}

export type DecisionResult<Qs extends Record<string, DecisionQuestion>> = {
  answers: Answers<Qs>;
  model: string;
  cost: number | null;
};

/** One Jev request: every question is answered about the same `state`. */
export async function decide<const Qs extends Record<string, DecisionQuestion>>(
  state: string | Record<string, unknown> | unknown[],
  questions: Qs,
  opts: { model?: string; sessionId?: string } = {},
): Promise<DecisionResult<Qs>> {
  const model = opts.model ?? DECISION_MODEL();
  const raw = await withRetry(
    () => postJson(DECISIONS_URL, { model, state, questions, ...(opts.sessionId ? { session_id: opts.sessionId } : {}) }, 60_000),
    5,
  );
  const parsed = answersValidator(questions).safeParse(raw);
  if (!parsed.success) {
    throw new ModelError(`Jev answered outside its questions: ${z.prettifyError(parsed.error).slice(0, 300)}`, false);
  }
  return {
    answers: parsed.data.answers as Answers<Qs>,
    model: parsed.data.model ?? model,
    cost: parsed.data.usage?.cost ?? null,
  };
}

/** Runs `worker` over `items` with bounded concurrency, collecting per-item errors instead of aborting. */
export async function mapLimit<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<({ ok: true; value: R } | { ok: false; error: unknown })[]> {
  const results = new Array<{ ok: true; value: R } | { ok: false; error: unknown }>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = { ok: true, value: await worker(items[index]!, index) };
        } catch (error) {
          results[index] = { ok: false, error };
        }
      }
    }),
  );
  return results;
}
