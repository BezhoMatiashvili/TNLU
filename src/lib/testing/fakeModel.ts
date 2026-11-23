/**
 * The model side of the offline reply-path tests: a scripted OpenRouter (the bot's model and the safety net's classifier)
 * installed over fetch, with a one-shot hold on any of the three calls so a test can hold a provider that is slow to answer.
 * Any other host throws, so nothing a test runs can reach a real service. Pairs with fakePrisma.ts.
 *
 * The requests are told apart by their system prompt: the classifier's audit prompt, the silent booking turn's section
 * (the heading context.ts writes, pinned by a test), and everything else is the bot's own live turn.
 */

/** The heading context.ts gives the silent booking turn's prompt section (SILENT_BOOKING_HEADING; a test pins that they agree). */
export const SILENT_HEADING = "SILENT BOOKING TURN:";

export type ModelStep = { text?: string; toolCalls?: { name: string; args: Record<string, unknown> }[]; status?: number };
export type ModelRequest = {
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[];
};

/** A promise a test releases by hand. It also releases itself after `timeoutMs`, so a failed assertion cannot hang the file. */
export type Latch = { promise: Promise<void>; release: () => void };
export function makeLatch(timeoutMs = 20_000): Latch {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
    setTimeout(resolve, timeoutMs).unref();
  });
  return { promise, release };
}

type Channel = { script: ModelStep[]; requests: ModelRequest[]; hold: Latch | null };

export type FakeEndpoint = {
  /** What the classifier answers: committed, with a phone and an address, unless a test changes it. */
  verdict: Record<string, unknown>;
  classifierCalls: number;
  classifierHold: Latch | null;
  silent: Channel;
  live: Channel;
  /** Fetches to any other host (each throws). */
  blocked: string[];
};

export function defaultVerdict(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    committed: true,
    sku: "solar-4g",
    quantity: 1,
    customerName: "ნინო",
    customerPhone: "555000777",
    deliveryAddress: "თბილისი, ტესტის 7",
    evidenceQuote: "ვიყიდი",
    confidence: 0.95,
    ...over,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function answer(step: ModelStep, call: string): Response {
  if (step.status) return json({ error: { message: "the provider is down" } }, step.status);
  return json({
    choices: [
      {
        message: {
          role: "assistant",
          content: step.text ?? null,
          ...(step.toolCalls
            ? {
                tool_calls: step.toolCalls.map((toolCall, index) => ({
                  id: `call_${call}_${index}`,
                  type: "function",
                  function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
                })),
              }
            : {}),
        },
        finish_reason: step.toolCalls ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

/** Replaces globalThis.fetch. Set OPENROUTER_API_KEY and unset ANTHROPIC_API_KEY first (setBaselineEnv), or the Anthropic path is taken. */
export function installFakeFetch(): FakeEndpoint {
  const endpoint: FakeEndpoint = {
    verdict: defaultVerdict(),
    classifierCalls: 0,
    classifierHold: null,
    silent: { script: [], requests: [], hold: null },
    live: { script: [], requests: [], hold: null },
    blocked: [],
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "openrouter.ai") {
      endpoint.blocked.push(url.hostname);
      throw new Error(`blocked fetch to ${url.hostname}`);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as ModelRequest;
    const system = String(body.messages?.[0]?.content ?? "");
    if (system.startsWith("You are auditing ONE conversation")) {
      endpoint.classifierCalls += 1;
      const hold = endpoint.classifierHold;
      endpoint.classifierHold = null;
      if (hold) await hold.promise;
      return json({ choices: [{ message: { content: JSON.stringify(endpoint.verdict) } }] });
    }
    const channel = system.includes(SILENT_HEADING) ? endpoint.silent : endpoint.live;
    channel.requests.push(body);
    // The step is taken when the request ARRIVES, not when a hold lets it go: two turns of one kind each get their own
    // steps in the order their requests came in, whichever of them is released first.
    const step = channel.script.shift() ?? { text: channel === endpoint.silent ? "DONE" : "გასაგებია, ახლავე გიპასუხებთ 😊" };
    const call = `${channel === endpoint.silent ? "silent" : "live"}_${channel.requests.length}`;
    const hold = channel.hold;
    channel.hold = null;
    if (hold) await hold.promise;
    return answer(step, call);
  }) as typeof fetch;
  return endpoint;
}

/** The results the model was given for its tool calls in `request` (the tool messages), parsed. */
export function toolResults(request: ModelRequest | undefined): Record<string, unknown>[] {
  return (request?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => {
      try {
        return JSON.parse(String(message.content)) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

/** Waits until `check()` holds, up to `ms`; true when it did. */
export async function until(check: () => boolean, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

const SWITCHES = [
  "ANTHROPIC_API_KEY",
  "BOT_LLM_PROVIDER",
  "BOT_OWNER_MARKERS",
  "BOT_OWNER_RULES",
  "BOT_OWNER_SILENT_BOOKING",
  "BOT_THREAD_REFRESH",
  "BOT_ECHO_INGEST",
  "BOT_MEDIA",
  "BOT_MEDIA_IMAGES",
  "BOT_MEDIA_VOICE",
  "BOT_QUIET_WINDOW_MS",
];

/**
 * Every environment variable that changes what the reply path does, set explicitly: the model goes through the faked
 * OpenRouter, and no switch inherits a value from the shell or a .env. `over` sets the ones a test is about.
 */
export function setBaselineEnv(over: Record<string, string> = {}): void {
  process.env.OPENROUTER_API_KEY = "fake-openrouter-key";
  for (const name of SWITCHES) delete process.env[name];
  for (const [name, value] of Object.entries(over)) process.env[name] = value;
}
