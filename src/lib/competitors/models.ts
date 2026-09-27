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

export const VISION_MODEL = () => process.env.COMPETITOR_VISION_MODEL || "google/gemini-2.5-flash";
export const WRITER_MODEL = () => process.env.COMPETITOR_WRITER_MODEL || "google/gemini-2.5-pro";
export const DECISION_MODEL = () => process.env.COMPETITOR_DECISION_MODEL || "typesafe/jev-1.13";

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

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<unknown> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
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
    const message = (json as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
    // 402 here is OpenRouter's in-flight budget, which clears as other requests finish.
    throw new ModelError(message, res.status === 429 || res.status === 402 || res.status >= 500);
  }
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

const ChatResponse = z.object({
  model: z.string().optional(),
  choices: z
    .array(z.object({ message: z.object({ content: z.string().nullish() }).loose(), finish_reason: z.string().nullish() }).loose())
    .min(1),
  usage: z.object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional(), cost: z.number().optional() }).loose().optional(),
});

/** zod → the JSON Schema dialect Gemini's structured output accepts. */
function toGeminiSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-7", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function extractJson(content: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  return JSON.parse((fenced ? fenced[1]! : content).trim());
}

export type StructuredResult<T> = { data: T; model: string; cost: number | null };

/**
 * One Gemini call whose answer must match `schema`. A reply that fails validation is retried once
 * with the validation errors quoted back, which is how Gemini fixes a missed required field.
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
}): Promise<StructuredResult<z.infer<S>>> {
  const model = args.model ?? VISION_MODEL();
  const messages: { role: string; content: string | ContentPart[] }[] = [
    { role: "system", content: args.system },
    { role: "user", content: args.user },
  ];
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await withRetry(() =>
      postJson(
        CHAT_URL,
        {
          model,
          messages,
          temperature: args.temperature ?? 0.2,
          max_tokens: args.maxTokens ?? 4_000,
          response_format: {
            type: "json_schema",
            json_schema: { name: args.schemaName, strict: true, schema: toGeminiSchema(args.schema) },
          },
        },
        args.timeoutMs ?? 180_000,
      ),
    );
    const res = ChatResponse.safeParse(raw);
    if (!res.success) throw new ModelError("Model answered in an unexpected shape.", true);
    const content = res.data.choices[0]!.message.content ?? "";
    let candidate: unknown;
    try {
      candidate = extractJson(content);
    } catch {
      lastError = "The reply was not valid JSON.";
      messages.push({ role: "assistant", content }, { role: "user", content: `${lastError} Answer again with only the JSON object.` });
      continue;
    }
    const parsed = args.schema.safeParse(candidate);
    if (parsed.success) {
      return { data: parsed.data, model: res.data.model ?? model, cost: res.data.usage?.cost ?? null };
    }
    lastError = z.prettifyError(parsed.error);
    messages.push(
      { role: "assistant", content },
      { role: "user", content: `That JSON does not match the schema:\n${lastError}\nAnswer again with the corrected JSON object only.` },
    );
  }
  throw new ModelError(`Model output never matched ${args.schemaName}: ${lastError.slice(0, 400)}`, false);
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
