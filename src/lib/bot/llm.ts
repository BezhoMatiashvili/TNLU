import { requireEnv } from "@/lib/meta/client";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export type ChatTurn = { role: "user" | "assistant"; content: string };

type CallBotArgs = {
  systemPrompt: string;
  history: ChatTurn[];
  userMessage: string;
};

/**
 * Single call to OpenRouter's OpenAI-compatible chat-completions endpoint. Throws
 * on any failure — callers must record the failure (BotReplyAttempt.status =
 * "failed") and NOT send anything; there is no rules-based fallback reply.
 */
export async function callBot({ systemPrompt, history, userMessage }: CallBotArgs): Promise<string> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const model = process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite";

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        ...history,
        { role: "user", content: userMessage },
      ],
    }),
  });

  const json = (await response.json().catch(() => null)) as
    | { choices?: { message?: { content?: string } }[]; error?: { message?: string } }
    | null;

  if (!response.ok || !json) {
    throw new LlmError(json?.error?.message ?? `OpenRouter request failed with HTTP ${response.status}`);
  }
  if (json.error) {
    throw new LlmError(json.error.message ?? "OpenRouter returned an error.");
  }

  const reply = json.choices?.[0]?.message?.content?.trim();
  if (!reply) {
    throw new LlmError("OpenRouter returned an empty reply.");
  }

  return reply;
}
