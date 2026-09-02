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
};

export type BotTurnResult = {
  text: string;
  actions: BotAction[];
  /** Every tool the model actually invoked this turn — the audit trail for "why did it say that". */
  toolCalls: { name: string; args: Record<string, unknown>; ok: boolean; error?: string }[];
};

type ProviderToolCall = {
  id: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

type ProviderMessage = {
  role: string;
  content?: string | null;
  tool_calls?: ProviderToolCall[];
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
 * Gemini intermittently answers a tool-enabled request with no text AND no tool call —
 * native_finish_reason MALFORMED_FUNCTION_CALL — on a request that succeeds when sent
 * again unchanged. Observed live on google/gemini-2.5-flash-lite: the same commitment
 * message booked an order on one attempt and returned nothing on the next.
 *
 * That must not cost a real customer their reply, so an empty answer is retried rather
 * than thrown. The retry is safe to repeat because a round that produced no tool call
 * changed nothing: no order was booked, no stock moved.
 */
const MAX_EMPTY_RETRIES = 2;

async function postToOpenRouter(
  body: Record<string, unknown>,
): Promise<{ message: ProviderMessage; finishReason: string }> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const model = process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite";

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, ...body }),
  });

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
}: {
  systemPrompt: string;
  history: ChatTurn[];
  userMessage: string;
  tools?: BotTool[];
}): Promise<BotTurnResult> {
  const messages: Record<string, unknown>[] = [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: userMessage },
  ];

  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolSchema = tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));

  const actions: BotAction[] = [];
  const toolCalls: BotTurnResult["toolCalls"] = [];
  let emptyRetries = 0;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const { message, finishReason } = await postToOpenRouter({
      messages,
      ...(toolSchema.length > 0 ? { tools: toolSchema, tool_choice: "auto" } : {}),
    });

    const requested = message.tool_calls ?? [];
    if (requested.length === 0) {
      const text = message.content?.trim();
      if (text) return { text, actions, toolCalls };

      if (emptyRetries < MAX_EMPTY_RETRIES) {
        emptyRetries += 1;
        round -= 1; // a retry is not one of the tool rounds
        console.warn(`[bot] empty response (${finishReason}), retry ${emptyRetries}/${MAX_EMPTY_RETRIES}`);
        continue;
      }
      throw new LlmError(`OpenRouter returned an empty reply (${finishReason}).`);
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

      toolCalls.push({ name, args, ok, ...(error ? { error } : {}) });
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
}): Promise<string> {
  const { text } = await runBotTurn(args);
  return text;
}
