import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { runBotTurn, type BotTool } from "./llm";

// MUT-6 of the review of 7 Nov: what a turn reads as "this turn changed an order" is `resultOk`, the tool's own
// verdict, never `ok` ("the tool did not throw"). record_order answers { ok: false } without throwing when the
// order is already with the courier or a phone heard only by voice has not been seen in writing; cancel_order
// answers { error } when there is nothing to cancel. If resultOk ever degraded to "did not throw", the bot would
// send its reply on top of an owner's answer (reply.ts changedOrder) and the sale safety net would skip a chat
// whose order was refused (catchMissedSale). Only scripts/verify-bot-media.ts, which is run by hand, pinned it.
//
// Nothing but llm.ts is exercised: a stub tool, a scripted provider, no database. The provider is a stand-in
// fetch that answers for the OpenRouter endpoint only and throws for any other address, so no test here can
// reach a real service.

const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";
const NAMES = ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "BOT_LLM_PROVIDER", "OPENROUTER_MODEL"] as const;
const keep: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let requested: string[] = [];

type Step = { text?: string; toolCalls?: { name: string; args: Record<string, unknown> }[] };

/** The provider answers these steps in order, then plain text. */
function scripted(steps: Step[]): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requested.push(url);
    if (url !== OPENROUTER) throw new Error(`the test provider answers only ${OPENROUTER}, not ${url}`);
    const step = steps.shift() ?? { text: "გასაგებია 😊" };
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: step.text ?? null,
              ...(step.toolCalls
                ? {
                    tool_calls: step.toolCalls.map((call, index) => ({
                      id: `call_${index}`,
                      type: "function",
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    })),
                  }
                : {}),
            },
            finish_reason: step.toolCalls ? "tool_calls" : "stop",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

beforeEach(() => {
  for (const name of NAMES) keep[name] = process.env[name];
  process.env.OPENROUTER_API_KEY = "fake-key";
  delete process.env.ANTHROPIC_API_KEY;
  process.env.BOT_LLM_PROVIDER = "openrouter";
  delete process.env.OPENROUTER_MODEL;
  requested = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of NAMES) {
    if (keep[name] === undefined) delete process.env[name];
    else process.env[name] = keep[name];
  }
});

/** One model call of `name` with a tool that answers what `execute` says; the call as runBotTurn recorded it. */
async function toolCallOf(name: "record_order" | "cancel_order", execute: BotTool["execute"]) {
  scripted([{ toolCalls: [{ name, args: {} }] }, { text: "კარგი 😊" }]);
  const turn = await runBotTurn({
    systemPrompt: "sys",
    history: [],
    userMessage: "ვიყიდი",
    tools: [{ name, description: "stub", parameters: { type: "object", properties: {} }, execute }],
    deadlineMs: 20_000,
  });
  assert.equal(turn.toolCalls.length, 1, "the tool was called once");
  assert.ok(requested.length >= 2 && requested.every((url) => url === OPENROUTER), "only the scripted provider was asked");
  return turn.toolCalls[0]!;
}

test("a tool that answers ok:true succeeded: ok and resultOk", async () => {
  const call = await toolCallOf("record_order", async () => ({ content: { ok: true, orderNumber: 7 } }));
  assert.deepEqual([call.ok, call.resultOk], [true, true]);
});

test("a tool that answers ok:false without throwing changed nothing: ok true, resultOk false", async () => {
  // record_order with the parcel already at the courier, or a phone heard only by voice.
  const call = await toolCallOf("record_order", async () => ({ content: { ok: false, needsConfirmation: true } }));
  assert.deepEqual([call.ok, call.resultOk], [true, false]);
});

test("cancel_order's 'nothing to cancel' answer ({ error }, no ok key) is not a success either", async () => {
  const call = await toolCallOf("cancel_order", async () => ({ content: { error: "No open order exists in this conversation — there is nothing to cancel." } }));
  assert.deepEqual([call.ok, call.resultOk], [true, false]);
});

test("a result that is not an object saying ok:true is never a success", async () => {
  assert.equal((await toolCallOf("record_order", async () => ({ content: null }))).resultOk, false);
  assert.equal((await toolCallOf("record_order", async () => ({ content: "ok" }))).resultOk, false);
  assert.equal((await toolCallOf("record_order", async () => ({ content: { ok: "true" } }))).resultOk, false, "only the boolean true");
  assert.equal((await toolCallOf("record_order", async () => ({ content: { ok: 1 } }))).resultOk, false, "a truthy number is not the boolean");
  assert.equal((await toolCallOf("record_order", async () => ({ content: [{ ok: true }] }))).resultOk, false, "an array is not the tool's verdict");
});

test("a tool that throws: neither ok nor resultOk, and the error is kept", async () => {
  const call = await toolCallOf("record_order", async () => {
    throw new Error("boom");
  });
  assert.deepEqual([call.ok, call.resultOk, call.error], [false, false, "boom"]);
});
