import { requireEnv } from "@/lib/meta/client";
import { listActiveProducts } from "@/lib/sales/catalog";
import {
  getLostSaleForConversation,
  getOpenOrderForConversation,
  recordLostSale,
  recordOrder,
  type RecordOrderResult,
} from "@/lib/sales/orders";
import { prisma } from "@/lib/db";
import { lockingWestoreShipment } from "@/lib/westore/guard";
import type { ChatTurn } from "@/lib/bot/llm";
import { phoneSeenInWriting } from "@/lib/bot/mediaCore";
import { pricesToKeep } from "@/lib/sales/ownerTerms";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const SAFETY_NET_SETTING = "bot_sale_safety_net";

/**
 * The longest one classification may take. The request had no deadline, so a provider that accepted it
 * and went silent held the caller for the runtime's five minutes: inside a turn that is a held turn slot
 * (three stalls in a row and no customer is answered until they end) and the post-turn drain waiting behind
 * it. 45 s, and not 15, because this one call also serves the detached net for what the owner answered
 * (replyQueue.leaveToOwner): there the messages are already stamped owner_answered, so a call that is
 * dropped is never made again, and an order the owner closed by hand and nobody else books is lost with it.
 * A slow provider that still answers in half a minute must keep booking those; 45 s still cuts a stalled
 * hold from five minutes. A timeout rejects like any failed fetch, and every caller catches and logs it.
 * BOT_CLASSIFIER_TIMEOUT_MS changes it without a deploy (the unit test shortens it).
 */
export const CLASSIFIER_TIMEOUT_MS = 45_000;

function classifierTimeoutMs(): number {
  const value = Number(process.env.BOT_CLASSIFIER_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : CLASSIFIER_TIMEOUT_MS;
}

/**
 * The safety net behind the record_order tool.
 *
 * Tool calling is probabilistic, and the failure it produces is the expensive kind:
 * observed live on google/gemini-2.5-flash-lite, the bot answered a real commitment with
 * "I've recorded your order for one WiFi indoor camera for 150 GEL" and called no tool at
 * all. The customer is told they have bought a camera, the business has no order, and
 * nothing anywhere reveals the discrepancy until someone never gets a delivery.
 *
 * So after every turn where the model did NOT book, a second, deliberately narrow pass
 * re-reads the conversation and asks one question — did this customer actually commit?
 * The commitment test is the one from scripts/analyze-conversations.ts, tuned against this
 * business's own 2,374 conversations. How many contact details are then required is
 * deliberately NOT asked of the model: a booking needs two, because it has to reach a
 * doorstep, while a sale recorded as lost needs only a number to call back. Keeping that
 * in code lets one classification serve both without a second call.
 *
 * It only ever creates an order that the tool path should have created; recordOrder's
 * one-open-order-per-conversation rule means a double-book is impossible even if both
 * paths fire.
 *
 * Cost is one extra cheap JSON call per unbooked inbound message. Turn it off by setting
 * the app_setting `bot_sale_safety_net` to false — the tool path keeps working, it just
 * stops being checked.
 */
type Verdict = {
  committed: boolean;
  sku: string | null;
  quantity: number | null;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  evidenceQuote: string | null;
  confidence: number;
};

function buildPrompt(skus: string[]): string {
  return `You are auditing ONE conversation from a Georgian security-camera retailer (cash on
delivery). Messages are labelled CUSTOMER or PAGE. PAGE is the shop (a human or a bot).
Text may be Georgian script, Georgian in Latin letters ("vikidi"), or English.

Decide ONE thing: has the CUSTOMER explicitly committed to buying?

committed = true ONLY when the CUSTOMER explicitly commits — ვიყიდი / დავჯავშნი /
შევუკვეთავ / "vikidi" / "yes, I'll take it" / "send it". Asking a price, comparing models,
"I'll think about it", or silence is NOT a commitment.
The PAGE asking for details, offering to order, or even SAYING it has recorded an order
is NEVER evidence — only the customer's own words count. When unsure, answer false.

Report every contact detail the customer gave and leave the rest null. Do NOT require any
particular number of them before answering committed: true — how many are needed depends
on what happens to the answer, which is decided after you.

Valid skus (choose the one the customer is buying, or null): ${skus.join(", ")}

Respond with ONLY this JSON object, no markdown:
{"committed": boolean, "sku": string|null, "quantity": number|null, "customerName": string|null,
 "customerPhone": string|null, "deliveryAddress": string|null, "evidenceQuote": string|null,
 "confidence": number}`;
}

/**
 * This pass deliberately does NOT inherit the reply path's full-conversation window.
 *
 * The early return above only fires for an OPEN order with phone and address. Once an order
 * is completed or cancelled, a commitment from days earlier sitting in a 120-turn transcript
 * would classify as committed: true all over again and book a second order. The old
 * 10-message window was quietly load-bearing here; this keeps that horizon explicitly, in
 * the one place that depends on it, regardless of how much history the caller now passes.
 */
export const COMMITMENT_HISTORY_TURNS = 12;

/**
 * ...and a horizon in time, not only in turns. Twelve turns can reach back weeks in a quiet
 * thread. Observed live 24 Oct: the owner's "გამარჯობა" on a thread whose last activity was
 * 27 Sep made this pass re-book a 27 Sep "yes" as order #147 — the order that yes had
 * produced (#130) was lost with the old server's database, so no open order stopped it —
 * and the phantom took the last solar camera out of stock. A commitment older than Meta's
 * 24-hour reply window, with nothing booked behind it, is not one to act on. Callers that
 * read history from the database pass only turns newer than this.
 */
export const COMMITMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Adds a line to an order's notes once, keeping whatever is already there. */
export function appendNote(existing: string | null, line: string): string {
  if (!existing) return line;
  return existing.includes(line) ? existing : `${existing}\n${line}`;
}

function buildTranscript(history: ChatTurn[], userMessage: string, botReply: string): string {
  const lines = history
    .slice(-COMMITMENT_HISTORY_TURNS)
    .map((turn) => `${turn.role === "user" ? "CUSTOMER" : "PAGE"}: ${turn.content}`);
  lines.push(`CUSTOMER: ${userMessage}`);
  lines.push(`PAGE: ${botReply}`);
  return lines.join("\n");
}

export async function isSafetyNetEnabled(): Promise<boolean> {
  const setting = await prisma.appSetting.findUnique({ where: { key: SAFETY_NET_SETTING } });
  return setting?.value !== false; // on unless explicitly turned off
}

/**
 * Exported so the commitment bar can be re-measured against real history rather than
 * argued about: scripts/verify-commitment-precision.ts replays this exact prompt over
 * conversations the corpus already labelled as non-buyers, and counts how many it wrongly
 * calls committed. Any change to buildPrompt above should be re-run through it.
 */
export async function classifyCommitment(transcript: string, skus: string[]): Promise<Verdict | null> {
  const apiKey = requireEnv("OPENROUTER_API_KEY");
  const model = process.env.SALES_ANALYSIS_MODEL || process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite";

  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(classifierTimeoutMs()),
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildPrompt(skus) },
        { role: "user", content: transcript },
      ],
    }),
  });

  const json = (await response.json().catch(() => null)) as
    | { choices?: { message?: { content?: string } }[]; error?: { message?: string } }
    | null;
  if (!response.ok || !json || json.error) return null;

  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) return null;

  try {
    const cleaned = content.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim();
    return JSON.parse(cleaned) as Verdict;
  } catch {
    return null;
  }
}

/** The open order as getOpenOrderForConversation returns it, trimmed to what the net reads. */
type NetOrder = {
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  notes: string | null;
  items: { quantity: number; unitPriceGel: unknown; product: { sku: string } }[];
};

/**
 * What the net hands recordOrder when it books or completes an order, decided from the order as it is
 * RIGHT BEFORE the write (`latest`), never from the one read before the classifier ran.
 *
 * The classifier takes seconds, and a turn can book (or correct) the same order in them. The net used to write
 * the older reading over it: the turn's [camera, card] became the net's [camera] and the card went back on the
 * shelf, the customer's corrected phone became the first one again (ORDER-RACE-1). So:
 *  - an existing order's basket is the basket it has now, and the classifier names a product only when nothing is booked;
 *  - a detail the order already has is passed as null, which recordOrder reads as "keep what is there": the net fills
 *    gaps, it never replaces what a person or a turn saved;
 *  - an order that carries what the owner arranged keeps the price each of its lines stands at: recordOrder puts an
 *    active personal offer ahead of a line's own price, so a restate with no price turned the owner's 200 into the
 *    offer's 220 (OFFER-7, MUT-2, PT-10 — the same pin record_order applies, lib/bot/tools.ts).
 * Null when there is nothing to write: no order, and no product the classifier could name.
 */
export function planNetBooking(args: {
  latest: NetOrder | null;
  verdict: Pick<Verdict, "customerName" | "customerPhone" | "deliveryAddress">;
  product: { sku: string } | undefined;
  quantity: number;
}): {
  items: { sku: string; quantity: number; unitPriceGel?: number }[];
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  note: string;
} | null {
  const { latest, verdict } = args;
  if (!latest && !args.product) return null;
  const fill = (incoming: string | null, existing: string | null | undefined) => (latest && existing?.trim() ? null : incoming);

  let items: { sku: string; quantity: number; unitPriceGel?: number }[];
  if (latest) {
    const kept = pricesToKeep({
      requested: latest.items.map((item) => ({ sku: item.product.sku })),
      verified: new Map(),
      openNotes: latest.notes,
      openLines: latest.items.map((item) => ({ sku: item.product.sku, unitPriceGel: Number(item.unitPriceGel) })),
    });
    items = latest.items.map((item) => {
      const price = kept.get(item.product.sku.trim().toLowerCase());
      return { sku: item.product.sku, quantity: item.quantity, ...(price !== undefined ? { unitPriceGel: price } : {}) };
    });
  } else {
    items = [{ sku: args.product!.sku, quantity: args.quantity }];
  }
  return {
    items,
    customerName: fill(verdict.customerName, latest?.customerName),
    customerPhone: fill(verdict.customerPhone, latest?.customerPhone),
    deliveryAddress: fill(verdict.deliveryAddress, latest?.deliveryAddress),
    note: latest
      ? "Details completed by the safety net — the assistant collected them without calling record_order."
      : "Booked by the safety net — the assistant confirmed a sale in chat without calling record_order.",
  };
}

/**
 * Book the sale the model failed to book, if there really was one. Returns null when the
 * customer had not committed — which is the overwhelmingly common case and the one this
 * has to get right, since a false positive books stock for someone who never bought.
 */
export async function recordSaleIfMissed(args: {
  conversationId: string;
  channel: string;
  history: ChatTurn[];
  userMessage: string;
  botReply: string;
  /**
   * Asked with the phone number the classifier read, right before an order is written. False says the
   * number came only by voice and the customer has not seen it in writing yet (lib/bot/tools.ts
   * voiceGateOf): nothing is booked, and the next turn — after the bot has read the number back and
   * the customer has confirmed it — books it. Absent for a chat with no voice message in it.
   */
  phoneGate?: (phone: string | null) => boolean;
  /**
   * Asked right after the re-read of the open order and before anything is written: false says the customer wrote
   * again after the burst this pass is reading, and nothing is booked. The pass for a burst the owner answered runs
   * detached with no lease, from a transcript taken before its classifier call, and a live turn that answers the
   * customer's next message books from the whole thread (lib/bot/reply.ts customerWroteAfter, R2-SILENT-RACE-1). The
   * order re-read above sees a booking or a correction; only this sees a withdrawal, which leaves nothing to re-read.
   * Absent for every other caller: the pass is then exactly as it was.
   */
  stillCurrent?: () => Promise<boolean>;
}): Promise<RecordOrderResult | null> {
  const products = await listActiveProducts();
  if (products.length === 0) return null;

  // What is already booked decides what this pass may do, and it must be read BEFORE
  // classifying. The commitment stays in the transcript forever, so on every later
  // message ("thanks", "when will it arrive?") the classifier keeps answering
  // committed: true — correctly. Acting on that naively is the trap: recordOrder takes
  // its items as the COMPLETE basket, and this pass can only ever name one product and
  // usually no quantity, so re-booking would quietly shrink a 2-unit order to 1 and
  // hand the difference back to stock, over and over, one message at a time.
  //
  // "Everything needed" deliberately means phone AND address, not those plus a name. A
  // Messenger customer's name lives in the thread metadata, not in anything they type, so
  // the classifier reads it back as null on essentially every real order — and requiring a
  // name here left the guard permanently unable to fire. Observed live on order #23: the
  // pass re-ran on the very next message 15 seconds later, and would have re-run on every
  // "thanks" and "when will it arrive?" after that, forever, each time paying for a
  // classify call and re-writing the order's notes and rawToolCall over the original
  // booking evidence. Phone plus address is what a courier actually needs; a missing name
  // is not worth an unbounded loop.
  const openOrder = await getOpenOrderForConversation(args.conversationId);
  if (openOrder?.customerPhone && openOrder.deliveryAddress) {
    return null; // already booked with everything needed — nothing to add, and no LLM call needed
  }
  // An order already with Westore can't be rebooked (recordOrder refuses it); the bot's own
  // tools hand change requests to the owner, so classifying here would only cost a call.
  if (openOrder && (await lockingWestoreShipment(prisma, openOrder.id))) return null;

  // An order this conversation cancelled inside the commitment window means the "yes" in the
  // transcript was already acted on and then withdrawn (the customer, the bot's cancel_order or
  // the owner). Re-reading that same "yes" would rebook a sale the customer walked away from, so
  // after a cancellation only the latest exchange is classified: a NEW "send it" is still caught,
  // the old one is not. The two safety-net sources are cancelled rows that are not withdrawals
  // (a lost sale superseded by a real booking, or one the owner dismissed).
  const recentlyCancelled = openOrder
    ? null
    : await prisma.order.findFirst({
        where: {
          conversationId: args.conversationId,
          status: "cancelled",
          source: { notIn: ["bot-safety-net-booked", "bot-safety-net-lost"] },
          cancelledAt: { gte: new Date(Date.now() - COMMITMENT_MAX_AGE_MS) },
        },
        select: { orderNumber: true },
      });

  // There is deliberately NO matching early return for an already-recorded LOST sale.
  // The obvious one — "this conversation has a complete lost row, stop classifying" —
  // silences the fallback for the whole rest of the thread, including for a different
  // product that IS in stock, and including after a restock. That trades a real sale for
  // a saved classify call. What has to be bounded is the number of ROWS, and that is
  // bounded inside recordLostSale, which updates one row per conversation instead of
  // inserting: the same protection, without a blind spot.

  const verdict = await classifyCommitment(
    buildTranscript(recentlyCancelled ? [] : args.history, args.userMessage, args.botReply),
    products.map((p) => p.sku),
  );
  if (!verdict?.committed) return null;

  const product = products.find((p) => p.sku.toLowerCase() === (verdict.sku ?? "").toLowerCase());
  // The one committed sale that still cannot reach customer_order: an order row is a
  // basket, and with no sku there is nothing to put in it — a row with no line item would
  // carry no product, no price and no meaning. It is at least said out loud rather than
  // dropped in silence, because unlike the out-of-stock case nobody would otherwise know
  // it happened. If this appears in the logs more than rarely, the classifier's sku list
  // is the thing to fix.
  if (!openOrder && !product) {
    console.warn(
      `[sales] committed sale with no matching sku (classifier said "${verdict.sku ?? "null"}") in ` +
        `conversation ${args.conversationId}, phone ${verdict.customerPhone ?? "not given"} — nothing recorded`,
    );
    return null;
  }

  const quantity = Number.isInteger(verdict.quantity) && (verdict.quantity ?? 0) > 0 ? verdict.quantity! : 1;

  // Never book what the shop cannot deliver. recordOrder would refuse this anyway, but
  // stopping here keeps a routine, expected outcome ("customer wanted the one thing we
  // don't have") out of catchMissedSale's error log. Observed live (order #23, 06 Sep):
  // this pass booked a camera at stock 0 in the very same turn whose reply told the
  // customer it was out of stock — the reply and the database contradicting each other is
  // the failure this whole module exists to prevent, not to cause.
  //
  // The test is "can the whole basket ship", not "is the shelf empty". Committing to two
  // units when one is left is the same unfulfillable sale: falling through to recordOrder
  // there just throws a SalesError that catchMissedSale swallows, and the commitment
  // vanishes exactly as it used to.
  //
  // The commitment itself is still real, so it is WRITTEN DOWN rather than warned about.
  // A console line was the wrong home for it: this is a customer who said yes, with a
  // phone number, naming a sku the shop had run out of — the single most actionable row
  // this business can produce, and the one thing a restock automation needs to find.
  if (!openOrder && product && product.stockQty < quantity) {
    // A phone number, not the two details a booking needs. Those two exist so a courier
    // can deliver; nothing is being delivered here, and an out-of-stock conversation
    // structurally never collects an address — the bot answers "not available", so it
    // never asks where to send it. Demanding one would leave this branch almost
    // unreachable in exactly the case it was written for. A number to call back is both
    // the minimum that makes the row worth keeping and the maximum this conversation can
    // realistically yield.
    if (!verdict.customerPhone?.trim()) {
      console.warn(
        `[sales] committed sale for ${product.sku} at stock ${product.stockQty} with no phone number ` +
          `(conversation ${args.conversationId}) — nothing recorded, there would be no way to call back`,
      );
      return null;
    }

    // The basket is re-stated verbatim from the row already on file, never re-derived —
    // the same rule the booked path follows below, and for the same reason. recordLostSale
    // takes items as the COMPLETE basket, while this pass can only ever name one product
    // and usually no quantity, so re-deriving would quietly rewrite a recorded 2-unit
    // commitment down to 1 on the customer's next "thanks".
    //
    // Only while it is still the SAME product, though. Half this catalog sits at zero, so
    // "then I'll take the PTZ one instead" is the ordinary shape of an out-of-stock
    // conversation, not an edge case — and restating the old line there would leave the
    // row naming one camera while its notes and evidence named another, with the thing the
    // customer actually asked for recorded nowhere.
    const alreadyLost = await getLostSaleForConversation(args.conversationId);
    const sameProduct = alreadyLost?.items.some(
      (item) => item.product.sku.toLowerCase() === product.sku.toLowerCase(),
    );
    const lostItems = sameProduct
      ? alreadyLost!.items.map((item) => ({ sku: item.product.sku, quantity: item.quantity }))
      : [{ sku: product.sku, quantity }];

    const lost = await recordLostSale({
      items: lostItems,
      conversationId: args.conversationId,
      channel: args.channel,
      customerName: verdict.customerName,
      customerPhone: verdict.customerPhone,
      deliveryAddress: verdict.deliveryAddress,
      evidenceQuote: verdict.evidenceQuote,
      notes:
        `Customer committed to ${product.sku} when the shelf held ${Math.max(product.stockQty, 0)}. ` +
        "Nothing was reserved and no stock moved — recorded so the demand is not thrown away." +
        // The demand row is kept (an out-of-stock customer is never read the number back, so holding it
        // would lose the lead), but a number that is only a voice transcription may be a digit off: the
        // owner is told before calling it.
        (args.phoneGate && verdict.customerPhone?.trim() && !args.phoneGate(verdict.customerPhone)
          ? " The phone number was heard only in a voice message and has not been confirmed in writing: check it before calling."
          : ""),
      rawToolCall: verdict as unknown,
    });

    console.warn(
      lost
        ? `[sales] lost sale #${lost.orderNumber}: customer committed to ${lostItems
            .map((i) => `${i.sku} x${i.quantity}`)
            .join(", ")} but stock is ${product.stockQty} (conversation ${args.conversationId}, ` +
            `phone ${verdict.customerPhone}) — recorded at status 'lost', no stock moved`
        : `[sales] customer committed to ${product.sku} at stock ${product.stockQty}, but this ` +
            `conversation already has a live order or a dismissed one (${args.conversationId}) — nothing recorded`,
    );
    return null;
  }

  // The model is asked for the rule and can still get it wrong, so the two-detail
  // requirement is re-checked here in code rather than trusted from the verdict. This
  // gates BOOKING only: a booked order has to reach a doorstep, so it needs more than a
  // phone number.
  const details = [verdict.customerName, verdict.customerPhone, verdict.deliveryAddress].filter(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
  if (details.length < 2) return null;

  // Read the open order again, right before writing. Everything above was decided from the read made before the
  // classifier ran, and the classifier takes seconds: a turn that books (or corrects) the same order in them
  // would be written over (planNetBooking). A booking that already holds phone and address needs nothing from
  // this pass; a parcel that went to Westore in the meantime cannot be touched; and an order that was open when
  // this pass began and is gone now (cancelled, shipped) must not be re-booked from a reading that predates it.
  const latest = await getOpenOrderForConversation(args.conversationId);
  if (latest?.customerPhone && latest.deliveryAddress) return null;
  if (latest && (await lockingWestoreShipment(prisma, latest.id))) return null;
  if (openOrder && !latest) return null;
  if (args.stillCurrent && !(await args.stillCurrent())) return null;

  // An existing order's basket is re-stated, never re-derived: this pass exists to fill in the customer
  // details the tool path missed, not to revise what was bought. Restating it unchanged makes the stock
  // delta exactly zero. Only when nothing is booked yet does the classifier's own reading of the product
  // decide the basket.
  const plan = planNetBooking({ latest, verdict, product, quantity });
  if (!plan) return null;

  // A number heard in a voice message is a transcription: one digit wrong books a courier to nobody.
  // The tool path refuses it until it has been written (lib/bot/tools.ts), and this pass is the way
  // round that if it is not checked too — it reads the same transcript as a customer line. A number
  // the open order holds already is not asked about again. The number stays out of the log.
  if (
    args.phoneGate &&
    verdict.customerPhone?.trim() &&
    !args.phoneGate(verdict.customerPhone) &&
    !(latest?.customerPhone && phoneSeenInWriting(verdict.customerPhone, latest.customerPhone))
  ) {
    console.warn(
      `[sales] a committed sale in ${args.conversationId} has a phone number heard only in a voice message — ` +
        "not booked until the customer has seen it in writing",
    );
    return null;
  }

  const result = await recordOrder({
    items: plan.items,
    conversationId: args.conversationId,
    channel: args.channel,
    source: "bot-safety-net",
    actor: "bot-safety-net",
    customerName: plan.customerName,
    customerPhone: plan.customerPhone,
    deliveryAddress: plan.deliveryAddress,
    evidenceQuote: verdict.evidenceQuote,
    // Appended, never written over: the notes may hold a delivery wish the bot saved
    // (record_order deliveryNote) that the courier still needs.
    notes: appendNote(latest?.notes ?? null, plan.note),
    rawToolCall: verdict as unknown,
  });

  console.warn(
    `[sales] safety net ${latest ? "completed" : "booked"} order #${result.orderNumber} ` +
      `(${plan.items.map((i) => `${i.sku} x${i.quantity}`).join(", ")}) for ${args.conversationId} — ` +
      "the model did not call record_order",
  );
  return result;
}
