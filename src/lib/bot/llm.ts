import Anthropic from "@anthropic-ai/sdk";
import { requireEnv } from "@/lib/meta/client";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export type ChatTurn = { role: "user" | "assistant"; content: string };

/**
 * A side effect a tool wants performed AFTER the reply text is sent — sending product
 * photos, say. Tools return these instead of performing them inline, so one LLM turn
 * produces one ordered set of outbound actions and the caller (which owns the channel)
 * decides how to carry them out. Messenger and the website widget deliver an image very
 * differently; the tool should not have to know which one it is talking to.
 */
export type BotAction = { type: string } & Record<string, unknown>;

export type ToolExecution = {
  /** What the model sees as the tool's result. Serialised to JSON. */
  content: unknown;
  actions?: BotAction[];
};

export type BotTool = {
  name: string;
  description: string;
  /** JSON Schema for the arguments, as sent to the provider. */
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<ToolExecution>;
  /**
   * True only for tools that cannot change any state (e.g. a stock lookup). Gates the
   * code-style-tool-call recovery below: a write parsed out of un-structured model
   * prose by regex is not trustworthy enough to execute, so only read-only tools are
   * eligible for that recovery — a code-style write is treated as malformed instead.
   */
  readOnly?: boolean;
};

export type BotTurnResult = {
  text: string;
  actions: BotAction[];
  /**
   * Every tool the model actually invoked this turn — the audit trail for "why did it say that".
   *
   * `ok` only means the tool did not throw. `resultOk` means the tool itself reported success
   * (`ok: true` in its result): record_order answers `ok: false` without throwing when the order
   * is already with the courier, and cancel_order answers `{ error }` when there is nothing to
   * cancel. Anything that asks "did this turn change an order?" must read `resultOk`.
   */
  toolCalls: { name: string; args: Record<string, unknown>; ok: boolean; resultOk: boolean; error?: string }[];
};

/** The tool's own verdict: its result is an object that says `ok: true`. */
function reportsOk(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { ok?: unknown }).ok === true;
}

type ProviderToolCall = {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

type ProviderMessage = {
  role: string;
  content?: string | null;
  tool_calls?: ProviderToolCall[];
  /**
   * Anthropic only: the assistant turn's raw content blocks, sent back verbatim on the next
   * round. Thinking blocks must be passed back unchanged within a tool loop, and rebuilding
   * the turn from text + tool_calls would drop them.
   */
  anthropicContent?: Anthropic.Beta.BetaContentBlock[];
};

type ProviderResponse = {
  choices?: { message?: ProviderMessage; finish_reason?: string; native_finish_reason?: string }[];
  error?: { message?: string };
};

/**
 * Cap on how many times one customer message may bounce through the tool loop. Four is
 * enough for the real sequences (look up a product -> book it -> confirm), and the cap
 * is what stops a model that keeps re-calling a failing tool from spending the API
 * budget in a loop nobody is watching.
 */
const MAX_TOOL_ROUNDS = 4;

/**
 * Wall-clock ceiling for one turn, covering every provider call it makes.
 *
 * Until this existed no fetch in this file had a timeout at all, so a provider that
 * accepted a connection and then stalled would hang the turn indefinitely — and with it a
 * Messenger conversation's reply lease. 90s is comfortably above a real turn (10-30s
 * including tool rounds) and comfortably below the 120s lease in replyQueue.ts, which is
 * the relationship that keeps a lease from expiring under a turn that is still running.
 * Exported so a caller that has already spent part of that lease can pass a shorter deadline.
 */
export const DEFAULT_TURN_DEADLINE_MS = 90_000;

/**
 * Gemini intermittently answers a tool-enabled request with no text AND no tool call —
 * native_finish_reason MALFORMED_FUNCTION_CALL — on a request that succeeds when sent
 * again unchanged. Observed live on google/gemini-2.5-flash-lite: the same commitment
 * message booked an order on one attempt and returned nothing on the next.
 *
 * That must not cost a real customer their reply, so an empty answer is retried rather
 * than thrown. The retry is safe to repeat because a round that produced no tool call
 * changed nothing: no order was booked, no stock moved.
 *
 * Shared with two other retry-on-discard paths below (a code-shaped leak, and a reply
 * that fails the caller's isValidReply check) — bumped from 2 to 3 because the third
 * path was observed live to need its own corrective nudge (see the isValidReply retry)
 * on top of a bare retry, and all three draw from the same budget.
 */
const MAX_EMPTY_RETRIES = 3;

/**
 * Gemini occasionally answers a tool-enabled request in its native "compositional
 * function calling" prose (`print(default_api.check_stock(query='4g camera'))`, or
 * the same shape with the `default_api.` prefix dropped) instead of populating the
 * structured `tool_calls` field OpenRouter is supposed to normalise it into. Observed
 * live: a customer was sent that literal code as the reply.
 *
 * DEFAULT_API_CALL and FENCED_CODE_BLOCK alone are enough to flag "this is code, not
 * a reply" regardless of whether it resolves to a runnable call — that's what keeps a
 * write like `default_api.record_order(items=[...])` (whose array-valued args this
 * parser can't read) or a hallucinated tool name from falling through to the
 * customer just because it didn't parse into something executable.
 *
 * RAW_JSON_OBJECT catches a related but distinct leak: the model pasting a tool's own
 * (re-formatted, pretty-printed) JSON result directly into the reply, sometimes with a
 * real answer appended after it. Observed live: a check_stock result object, verbatim
 * field names and all, followed by a correct one-sentence answer — the JSON prefix is
 * still internal machinery that must never reach the customer. No genuine sales reply,
 * in any language, opens a quoted-key JSON object.
 */
const DEFAULT_API_CALL = /default_api\.(\w+)\(([^)]*)\)/;
const FENCED_CODE_BLOCK = /```(?:python|tool_code)?[\s\S]*```/;
const RAW_JSON_OBJECT = /\{\s*"\w+"\s*:/;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractPythonKwargs(argsSrc: string): Record<string, unknown> | null {
  const args: Record<string, unknown> = {};
  const argPattern = /(\w+)\s*=\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?)|(True|False))/g;
  let arg: RegExpExecArray | null;
  while ((arg = argPattern.exec(argsSrc))) {
    const [, key, single, double, number, bool] = arg;
    if (single !== undefined) args[key] = single;
    else if (double !== undefined) args[key] = double;
    else if (number !== undefined) args[key] = Number(number);
    else if (bool !== undefined) args[key] = bool === "True";
  }
  // An empty result despite non-empty source means the parse failed (e.g. an array or
  // dict literal) — never execute a tool on args we failed to actually read.
  if (argsSrc.trim() && Object.keys(args).length === 0) return null;
  return args;
}

/** Tries to turn code-style prose into a runnable call for one of this turn's own tools. */
function parseCodeStyleToolCall(
  text: string,
  knownToolNames: string[],
): { name: string; args: Record<string, unknown> } | null {
  const prefixed = DEFAULT_API_CALL.exec(text);
  if (prefixed) {
    const args = extractPythonKwargs(prefixed[2]);
    return args ? { name: prefixed[1], args } : null;
  }

  for (const name of knownToolNames) {
    const bare = new RegExp(`(?:^|print\\()\\s*${escapeRegExp(name)}\\(([^)]*)\\)`).exec(text);
    if (bare) {
      const args = extractPythonKwargs(bare[1]);
      return args ? { name, args } : null;
    }
  }
  return null;
}

/**
 * True for anything that is internal machinery leaking into the reply rather than an
 * actual reply — whether it is code that failed to parse into a runnable call above, or
 * plain-English narration of the model's own next step ("(I will use the check_stock
 * tool to see if...)"). Observed live: that exact narration was sent to a customer with
 * no code shape at all, so this can't require "(" right after the name — a bare mention
 * of one of this bot's internal snake_case tool names anywhere in the text is itself the
 * signal, since no genuine sales reply in any language has a reason to say "check_stock"
 * or "record_order" out loud.
 */
function looksLikeUnexecutedCode(text: string, knownToolNames: string[]): boolean {
  if (DEFAULT_API_CALL.test(text) || FENCED_CODE_BLOCK.test(text) || RAW_JSON_OBJECT.test(text)) return true;
  return knownToolNames.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`).test(text));
}

const ROLE_LABELS = new Set(["user", "assistant", "system", "model"]);

/**
 * True when the model's "reply" is really the raw conversation transcript leaking back
 * out — either a bare role label as its own line, or the reply being nothing more than
 * the customer's own message again. Observed live: a customer asking a plain question
 * got back a message whose text was literally "user\n<their question>\n<their question>"
 * — this contains real Georgian script and isn't a code shape, so neither isGeorgianReply
 * nor looksLikeUnexecutedCode catches it; this is what does.
 */
function looksLikeTranscriptLeak(text: string, userMessage: string): boolean {
  const firstLine = text.split("\n", 1)[0]!.trim().toLowerCase();
  if (ROLE_LABELS.has(firstLine)) return true;

  const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
  return normalize(text) === normalize(userMessage);
}


async function postToOpenRouter(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ message: ProviderMessage; finishReason: string }> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const model = process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite";

  let response: Response;
  try {
    response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, ...body }),
      signal,
    });
  } catch (err) {
    // A timeout must surface as LlmError like every other provider failure, so the reply
    // paths' existing catch turns it into a fallback apology instead of an unhandled throw.
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new LlmError("OpenRouter request exceeded the turn deadline.");
    }
    throw err;
  }

  const json = (await response.json().catch(() => null)) as ProviderResponse | null;

  if (!response.ok || !json) {
    throw new LlmError(json?.error?.message ?? `OpenRouter request failed with HTTP ${response.status}`);
  }
  if (json.error) {
    throw new LlmError(json.error.message ?? "OpenRouter returned an error.");
  }

  const choice = json.choices?.[0];
  if (!choice?.message) {
    throw new LlmError("OpenRouter returned no message.");
  }
  return {
    message: choice.message,
    finishReason: choice.native_finish_reason ?? choice.finish_reason ?? "unknown",
  };
}

/**
 * Claude (Anthropic API) as the bot's model — used whenever ANTHROPIC_API_KEY is set, unless
 * BOT_LLM_PROVIDER=openrouter forces the old Gemini path (the rollback switch, no deploy
 * needed). runBotTurn keeps building its turn in the OpenAI chat shape it was written for;
 * toAnthropicRequest translates that shape per request, so every guard in runBotTurn runs
 * unchanged on either provider.
 *
 * Settings, per Anthropic's Claude Sonnet 5.5 guidance for chat:
 *  - effort "low" (BOT_LLM_EFFORT overrides): at low the model skips thinking on most simple
 *    messages, which is what keeps a Messenger reply fast.
 *  - block_binding drop_block: runBotTurn's isValidReply retry REPLACES its previous
 *    correction note, an edit of earlier history. Without this, a thinking block produced
 *    after that note would make the next request a 400 on accounts under the
 *    preserved-thinking check, instead of just being dropped.
 *  - fallbacks "default": a safety-classifier decline is retried server-side where it can be.
 */
let anthropicClient: Anthropic | null = null;

function anthropicEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY) && process.env.BOT_LLM_PROVIDER !== "openrouter";
}

function toAnthropicRequest(messages: Record<string, unknown>[]): {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
} {
  let system = "";
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  // Every tool result of one round goes back in a single user message.
  let pendingResults: Anthropic.Beta.BetaToolResultBlockParam[] = [];
  const flushResults = () => {
    if (pendingResults.length > 0) {
      out.push({ role: "user", content: pendingResults });
      pendingResults = [];
    }
  };

  for (const m of messages) {
    const text = typeof m.content === "string" ? m.content.trim() : "";
    if (m.role === "system") {
      system = system ? `${system}\n\n${text}` : text;
      continue;
    }
    if (m.role === "tool") {
      pendingResults.push({ type: "tool_result", tool_use_id: String(m.tool_call_id), content: text || "null" });
      continue;
    }
    flushResults();

    if (m.role === "assistant") {
      const raw = (m as ProviderMessage).anthropicContent;
      if (raw?.length) {
        out.push({ role: "assistant", content: raw as unknown as Anthropic.Beta.BetaContentBlockParam[] });
        continue;
      }
      // History turns, and the synthetic code-style call above, have no raw blocks.
      const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
      if (text) blocks.push({ type: "text", text });
      for (const call of (m.tool_calls as ProviderToolCall[] | undefined) ?? []) {
        let input: unknown = {};
        try {
          input = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: call.id, name: call.function?.name ?? "", input });
      }
      if (blocks.length > 0) out.push({ role: "assistant", content: blocks });
      continue;
    }

    // The API rejects empty text blocks; a photo-only customer message has no text.
    if (text) out.push({ role: "user", content: text });
  }
  flushResults();

  // The API requires the first message to be the user's, but a thread the page opened (an
  // ad greeting, a human reply) starts with an assistant turn.
  if (out[0]?.role === "assistant") {
    out.unshift({ role: "user", content: "[Conversation started by the page.]" });
  }
  return { system, messages: out };
}

async function postToAnthropic(
  messages: Record<string, unknown>[],
  tools: BotTool[],
  signal?: AbortSignal,
): Promise<{ message: ProviderMessage; finishReason: string }> {
  anthropicClient ??= new Anthropic({ apiKey: requireEnv("ANTHROPIC_API_KEY") });
  const request = toAnthropicRequest(messages);
  const effort = (process.env.BOT_LLM_EFFORT || "low") as "low" | "medium" | "high";
  const startedAt = Date.now();

  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await anthropicClient.beta.messages.create(
      {
        model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
        max_tokens: 4096,
        // Cached: tools + system prompt (with its catalog) are the same on every request
        // of a turn and across customers, so later rounds only pay for the conversation.
        ...(request.system
          ? { system: [{ type: "text" as const, text: request.system, cache_control: { type: "ephemeral" as const } }] }
          : {}),
        messages: request.messages,
        ...(tools.length > 0
          ? {
              tools: tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.parameters as Anthropic.Beta.BetaTool.InputSchema,
              })),
            }
          : {}),
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } },
        output_config: { effort },
        fallbacks: "default",
        betas: ["server-side-fallback-2026-07-01", "thinking-binding-controls-2026-08-01"],
      },
      { signal },
    );
  } catch (err) {
    // Every provider failure must surface as LlmError, so the reply paths' existing catch
    // turns it into a fallback reply instead of an unhandled throw.
    if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) {
      throw new LlmError("Anthropic request exceeded the turn deadline.");
    }
    if (err instanceof Anthropic.APIError) {
      throw new LlmError(`Anthropic API error${err.status ? ` ${err.status}` : ""}: ${err.message}`);
    }
    throw err;
  }

  const usage = response.usage;
  console.log(
    `[bot] ${response.model} ${Date.now() - startedAt}ms stop=${response.stop_reason} in=${usage.input_tokens} cache_read=${usage.cache_read_input_tokens ?? 0} out=${usage.output_tokens}`,
  );

  if (response.stop_reason === "refusal") {
    throw new LlmError(`The model declined to answer (${response.stop_details?.category ?? "no category"}).`);
  }

  const text = response.content
    .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n\n")
    .trim();
  const toolUses = response.content.filter(
    (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === "tool_use",
  );

  return {
    message: {
      role: "assistant",
      content: text || null,
      ...(toolUses.length > 0
        ? {
            tool_calls: toolUses.map((block) => ({
              id: block.id,
              type: "function",
              function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
            })),
          }
        : {}),
      anthropicContent: response.content,
    },
    finishReason: response.stop_reason ?? "unknown",
  };
}

/**
 * One customer message in, one reply out — running the model's tool calls in between.
 *
 * Tools are how the bot stops being a brochure that guesses and starts being a
 * salesperson that acts: it reads real stock and writes a real order through the same
 * service layer the dashboard uses. Passing no tools reproduces the old behaviour
 * exactly, which is why replyToComment can keep calling it unchanged.
 *
 * Requires a tool-calling-capable model when tools are passed (the default
 * google/gemini-2.5-flash-lite is); a model without tool support simply answers in
 * prose and books nothing.
 */
export async function runBotTurn({
  systemPrompt,
  history,
  userMessage,
  tools = [],
  isValidReply,
  sanitizeReply,
  deadlineMs = DEFAULT_TURN_DEADLINE_MS,
}: {
  systemPrompt: string;
  history: ChatTurn[];
  userMessage: string;
  tools?: BotTool[];
  /**
   * Wall-clock ceiling for the WHOLE turn, shared across every provider call it makes
   * (up to MAX_TOOL_ROUNDS rounds plus MAX_EMPTY_RETRIES retries — so previously an
   * unbounded number of untimed fetches). The Messenger path leases a conversation for a
   * fixed period while it replies; if a turn could outlive that lease, a second turn would
   * start and the customer would get two replies. Bounding the turn is what makes the
   * lease sound.
   */
  deadlineMs?: number;
  /**
   * Optional caller-supplied repair for a reply that is *nearly* right — the sibling of
   * isValidReply, and the only place model text is ever rewritten rather than rejected.
   * Returns the text to use plus a short reason when it changed something, which is
   * logged. Business-specific (it needs to know what the reply's language looks like),
   * so like isValidReply it lives at the call site, not in this shared module. Runs
   * before every guard below, so a stripped reply is then judged on its merits.
   */
  sanitizeReply?: (text: string) => { text: string; note?: string };
  /**
   * Optional caller-supplied check for "is this actually a customer-facing reply".
   * Business-specific reply policy (e.g. "must contain Georgian script", "must not
   * quote a price for an out-of-stock item") belongs here at the call site, not
   * hardcoded into this shared module — this file is reused across different
   * businesses' bots. Returns null when the reply is fine; otherwise a short,
   * human-readable reason, which is fed back to the model verbatim as a correction
   * ("that reply must be rewritten — <reason>") before retrying. The reply is
   * discarded and retried exactly like a code-shaped leak (same emptyRetries budget),
   * never sent.
   */
  isValidReply?: (text: string) => string | null;
}): Promise<BotTurnResult> {
  // One signal for the whole turn, not one per request: the point is to bound the total,
  // since the retry/tool loop can otherwise issue many sequential calls.
  const signal = AbortSignal.timeout(deadlineMs);

  const messages: Record<string, unknown>[] = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: userMessage },
  ];

  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const knownToolNames = [...toolsByName.keys()];
  const toolSchema = tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));

  const actions: BotAction[] = [];
  const toolCalls: BotTurnResult["toolCalls"] = [];
  let emptyRetries = 0;
  /** The correction note currently in `messages`, so the next retry can replace it. */
  let lastCorrection: Record<string, unknown> | null = null;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const { message, finishReason } = anthropicEnabled()
      ? await postToAnthropic(messages, tools, signal)
      : await postToOpenRouter(
          {
            messages,
            ...(toolSchema.length > 0 ? { tools: toolSchema, tool_choice: "auto" } : {}),
          },
          signal,
        );

    const requested = message.tool_calls ?? [];
    if (requested.length === 0) {
      const text = message.content?.trim();
      if (text) {
        const codeCall = knownToolNames.length > 0 ? parseCodeStyleToolCall(text, knownToolNames) : null;
        const tool = codeCall ? toolsByName.get(codeCall.name) : undefined;

        if (codeCall && tool && tool.readOnly) {
          console.warn(`[bot] model emitted a code-style tool call instead of structured tool_calls: ${text}`);

          const syntheticId = `codecall_${round}`;
          messages.push({
            role: "assistant",
            content: null,
            tool_calls: [
              { id: syntheticId, type: "function", function: { name: codeCall.name, arguments: JSON.stringify(codeCall.args) } },
            ],
          });

          let payload: unknown;
          let ok = false;
          let error: string | undefined;
          try {
            const execution = await tool.execute(codeCall.args);
            payload = execution.content;
            if (execution.actions?.length) actions.push(...execution.actions);
            ok = true;
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
            payload = { error };
            console.error(`[bot] tool ${codeCall.name} failed:`, error);
          }

          toolCalls.push({ name: codeCall.name, args: codeCall.args, ok, resultOk: ok && reportsOk(payload), ...(error ? { error } : {}) });
          messages.push({
            role: "tool",
            tool_call_id: syntheticId,
            name: codeCall.name,
            content: JSON.stringify(payload ?? null),
          });
          continue;
        }

        // Repair before judging. A reply that is right apart from one stray token should
        // be fixed and sent, not thrown away and re-rolled — see sanitizeReply's contract.
        const repaired = sanitizeReply?.(text) ?? { text };
        const reply = repaired.text;
        if (repaired.note) console.warn(`[bot] ${repaired.note}`);

        // A code-style call we can't safely execute — an unknown tool name, a write
        // (only read-only tools qualify above), or a shape that didn't parse at all
        // (fenced block, bare call) — must never reach the customer as text. Treat it
        // like the MALFORMED_FUNCTION_CALL case below: retry, since nothing has
        // changed state yet.
        //
        // The shape tests (a fenced block, a pasted JSON object) need no tool names to be
        // meaningful, so they must NOT be gated on having tools: callBot passes none, and
        // gating the whole check meant the comment-DM path — the one channel with no tools
        // at all — was the only one that would send raw code straight to a customer.
        if (looksLikeUnexecutedCode(reply, knownToolNames)) {
          if (emptyRetries < MAX_EMPTY_RETRIES) {
            emptyRetries += 1;
            round -= 1; // a retry is not one of the tool rounds
            console.warn(
              `[bot] discarding code-shaped reply instead of sending it, retry ${emptyRetries}/${MAX_EMPTY_RETRIES}: ${reply}`,
            );
            continue;
          }
          throw new LlmError(`The model kept answering in unexecuted tool-call code instead of text (${finishReason}).`);
        }

        // The raw transcript (a role label, or the customer's own message handed back)
        // leaking out as the "reply" — see looksLikeTranscriptLeak. A bare retry, not a
        // corrective note: this is an artifact of the input shape that produced it, not
        // a language mistake the model tends to repeat verbatim.
        if (looksLikeTranscriptLeak(reply, userMessage)) {
          if (emptyRetries < MAX_EMPTY_RETRIES) {
            emptyRetries += 1;
            round -= 1; // a retry is not one of the tool rounds
            console.warn(
              `[bot] discarding a transcript-leak reply, retry ${emptyRetries}/${MAX_EMPTY_RETRIES}: ${reply}`,
            );
            continue;
          }
          throw new LlmError(`The model kept leaking the raw transcript instead of a reply (${finishReason}).`);
        }

        const invalidReason = isValidReply?.(reply);
        if (invalidReason) {
          if (emptyRetries < MAX_EMPTY_RETRIES) {
            emptyRetries += 1;
            round -= 1; // a retry is not one of the tool rounds
            console.warn(
              `[bot] discarding a reply that failed isValidReply (${invalidReason}), retry ${emptyRetries}/${MAX_EMPTY_RETRIES}: ${reply}`,
            );
            // Unlike the code-shaped-leak retry above (a byte-identical resend — that
            // failure mode is transient enough for a blind retry to clear it), this one
            // was observed live to repeat the SAME mistake verbatim on a bare retry (e.g.
            // every camera out of stock -> the model apologises in fluent English both
            // times). So push an explicit, reason-specific correction into this turn's
            // local message list instead of just asking again unchanged. Never persisted:
            // this `messages` array only lives for this one runBotTurn call.
            //
            // THREE things here are load-bearing, all learned from a customer-visible leak
            // (06 Sep): a customer was sent "ბოდიშს ვიხდი, წინა პასუხში შეცდომა დავუშვი" —
            // an apology for a draft they never saw.
            //  1. The draft is QUOTED inside the note rather than pushed as its own
            //     {role:"assistant"} turn. An assistant turn is indistinguishable from a
            //     message that was actually delivered, so the model treated its blocked
            //     draft as something the customer had read.
            //  2. The note says outright that nothing was sent and that it is not from the
            //     customer. Left as a bare user turn, a correction reads as the CUSTOMER
            //     complaining, and the model opens its retry by apologising to them.
            //  3. It REPLACES the previous attempt's note instead of stacking on it. With
            //     appending, by the third retry the model faced three apparently-sent bad
            //     replies and three apparent complaints — pushing it harder each round
            //     toward exactly the grovelling reply this is trying to prevent. Removal is
            //     by identity, so tool calls made between retries keep their results.
            if (lastCorrection) {
              const previousAt = messages.indexOf(lastCorrection);
              if (previousAt !== -1) messages.splice(previousAt, 1);
            }
            lastCorrection = {
              role: "user",
              content:
                "[Internal note — NOT from the customer. The customer has seen nothing: your draft " +
                `reply was blocked before it could be sent, because ${invalidReason}. The draft was: ` +
                `"""${reply}""" — write that reply again with the same information, corrected. Do not ` +
                "apologise for the blocked draft, do not refer to it, and do not mention this note.]",
            };
            messages.push(lastCorrection);
            continue;
          }
          throw new LlmError(`The model kept answering with an invalid reply: ${invalidReason} (${finishReason}).`);
        }

        return { text: reply, actions, toolCalls };
      }

      if (emptyRetries < MAX_EMPTY_RETRIES) {
        emptyRetries += 1;
        round -= 1; // a retry is not one of the tool rounds
        console.warn(`[bot] empty response (${finishReason}), retry ${emptyRetries}/${MAX_EMPTY_RETRIES}`);
        continue;
      }
      throw new LlmError(`The model returned an empty reply (${finishReason}).`);
    }

    messages.push(message as unknown as Record<string, unknown>);

    for (const call of requested) {
      const name = call.function?.name ?? "";
      const tool = toolsByName.get(name);

      let args: Record<string, unknown> = {};
      let parseError: string | null = null;
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        parseError = `Arguments for ${name} were not valid JSON.`;
      }

      // A tool failure is reported back to the model as a normal tool result, never
      // thrown: "that sku does not exist, here are the ones that do" is something the
      // model can recover from on the next round, whereas throwing would lose the
      // customer their reply entirely over a fixable mistake.
      let payload: unknown;
      let ok = false;
      let error: string | undefined;

      if (!tool) {
        error = `No such tool: ${name}.`;
        payload = { error };
      } else if (parseError) {
        error = parseError;
        payload = { error };
      } else {
        try {
          const execution = await tool.execute(args);
          payload = execution.content;
          if (execution.actions?.length) actions.push(...execution.actions);
          ok = true;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          payload = { error };
          console.error(`[bot] tool ${name} failed:`, error);
        }
      }

      toolCalls.push({ name, args, ok, resultOk: ok && reportsOk(payload), ...(error ? { error } : {}) });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name,
        content: JSON.stringify(payload ?? null),
      });
    }
  }

  throw new LlmError(
    `The assistant kept calling tools without producing a reply (${MAX_TOOL_ROUNDS} rounds).`,
  );
}

/**
 * Text-only convenience wrapper, kept for callers that have no tools and want a plain
 * string (comment replies).
 */
export async function callBot(args: {
  systemPrompt: string;
  history: ChatTurn[];
  userMessage: string;
  isValidReply?: (text: string) => string | null;
  sanitizeReply?: (text: string) => { text: string; note?: string };
}): Promise<string> {
  const { text } = await runBotTurn(args);
  return text;
}
