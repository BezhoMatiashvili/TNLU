/**
 * What a finished Messenger chat was: the shared, typed contract of the chat-labels job, its
 * MCP tools and the dashboard. Pure (no DB, no network) so every rule here is unit-tested.
 *
 * A label describes the chat's latest episode (lib/chatLabels/facts.ts episodeStartOf): the
 * facts below are that episode's. Two sources, one precedence rule:
 *   - The episode's ORDERS decide the sale stages. A delivered order makes the chat
 *     sale_delivered, a pending one sale_booked, only cancelled/lost ones cancelled_lost. A model
 *     never overrides an order (the bot truth invariant: what we report and what the DB says must
 *     agree). Orders from before the episode are Jev's context only.
 *   - Jev (typesafe/jev-1.13 through OpenRouter's decisions API) answers CHAT_QUESTIONS: typed
 *     choice / yes-no questions whose answers are zod-validated against these very keys in
 *     lib/competitors/models.ts (decide). It decides every chat that has no active order.
 */
import { defineQuestions, type Answers } from "@/lib/competitors/models";
import {
  MODEL_FLAGS,
  FLAG_THRESHOLD,
  PRODUCT_INTEREST_TEXT,
  UNSPECIFIED_PRODUCT,
  type ChatCategory,
  type ChatFlag,
} from "@/lib/chatLabels/categories";

export * from "@/lib/chatLabels/categories";

const yesNo = (instructions: string, yes: string, no: string) =>
  ({ type: "noul", instructions, criteria: { true: yes, false: no } }) as const;

/**
 * One Jev request per chat. The state it reads (lib/chatLabels/transcript.ts) is the latest
 * episode's messages with speaker tags (customer / bot / owner; phones, e-mails and the
 * customer's name masked), the orders saved in it, and earlierOrders from before it. Definitions
 * live in criteria, as Jev expects; instructions say what to judge.
 */
export const CHAT_QUESTIONS = defineQuestions({
  stage: {
    type: "choice",
    instructions: "What was this chat with TNLU (a camera shop) mainly about, judged from the customer's messages and the orders?",
    criteria: {
      hot_lead: "Wanted to buy (said so, asked how to order, or gave a name, phone or address) but no order was saved.",
      request: "Asked about cameras, prices, delivery or how one works, without saying they want to buy.",
      issue: "Reports a problem or complains: a camera not working, delivery, a wrong item, a refund, or our answers.",
      support: "Already has a TNLU camera and asks for setup or usage help, without complaining.",
      cancelled_lost: "Had agreed to buy, then backed out or cancelled, or was told it is not available.",
      other: "Not a buyer: spam, a job seeker, a supplier, the wrong page, or only a greeting or sticker.",
    },
  },
  productInterest: {
    type: "choice",
    instructions: "Which product is the chat about? Judge from the products the customer and the shop name.",
    criteria: PRODUCT_INTEREST_TEXT,
  },
  issue: yesNo(
    "Does the customer report a problem or complain? Only if their own messages show it.",
    "Something does not work, arrived wrong or late, they want a refund, or they are unhappy with the shop.",
    "No problem or complaint.",
  ),
  support: yesNo(
    "Does a customer who has the camera ask for help setting it up or using it?",
    "They have it and ask how to set it up, connect or use it.",
    "No setup or usage help asked, or they do not have it yet.",
  ),
  needsReply: yesNo(
    "At the end of the chat, did the customer ask something the shop never answered?",
    "The last customer question has no shop answer after it.",
    "The shop answered, or the customer asked nothing at the end.",
  ),
  wantsInstallation: yesNo(
    "Does the customer ask for installation (someone to mount the camera)?",
    "They ask whether the shop installs it, or for an installer.",
    "Installation is not asked about.",
  ),
  priceObjection: yesNo(
    "Does the customer push back on the price?",
    "Too expensive, asks for a discount, or compares with a cheaper offer.",
    "No price objection.",
  ),
  // The bot only: the owner's own messages (speaker "owner": manual answers, approved special
  // offers sent as the Page) are never its mistakes, even when they quote another price.
  botMistake: yesNo(
    "Did the BOT (messages marked bot) say something wrong or contradictory? Ignore the owner's messages, including prices or offers the owner gave.",
    "A bot message confirmed then took back (e.g. an order, then 'out of stock'), gave two prices, promised the impossible, or ignored the question.",
    "The bot's answers are consistent and on point, or only the owner's messages differ.",
  ),
});

export type ChatAnswers = Answers<typeof CHAT_QUESTIONS>;

/** One order saved from the chat, as the label saw it (test orders are filtered out before). */
export type OrderFact = { orderNumber: number; status: string; totalGel: number };

/** What the DB says about a chat's latest episode, independent of any model. */
export type LabelFacts = {
  /** The orders booked in the episode (facts.ts inEpisode). */
  orders: OrderFact[];
  customerMessageCount: number;
  /** A phone number appears in the customer's own messages. */
  leftPhone: boolean;
};

export type LabelOutcome = {
  category: ChatCategory;
  flags: ChatFlag[];
  productInterest: string | null;
};

/** The most advanced order wins: delivered > pending > cancelled/lost. Null without orders. */
export function stageFromOrders(orders: readonly OrderFact[]): "sale_delivered" | "sale_booked" | "cancelled_lost" | null {
  if (orders.some((o) => o.status === "delivered")) return "sale_delivered";
  if (orders.some((o) => o.status === "pending")) return "sale_booked";
  if (orders.some((o) => o.status === "cancelled" || o.status === "lost")) return "cancelled_lost";
  return null;
}

/**
 * The label of one chat. `answers` is null when no model call was made (a chat with no customer
 * text); the stored answers are passed again when only the orders changed, so a status change
 * never needs a new Jev call.
 */
export function categorize(facts: LabelFacts, answers: ChatAnswers | null): LabelOutcome {
  const flags: ChatFlag[] = [];
  if (answers) {
    for (const flag of MODEL_FLAGS) {
      if ((answers[flag]?.noul ?? 0) >= FLAG_THRESHOLD) flags.push(flag);
    }
  }
  if (facts.leftPhone) flags.push("leftPhone");

  const fromOrders = stageFromOrders(facts.orders);
  let category: ChatCategory;
  if (fromOrders) category = fromOrders;
  else if (facts.customerMessageCount === 0 || !answers) category = "other";
  else category = answers.stage.choice;

  const product = answers?.productInterest.choice;
  return { category, flags, productInterest: product && product !== UNSPECIFIED_PRODUCT ? product : null };
}

/**
 * A stable fingerprint of the facts a label depends on besides the messages: a changed order
 * status recomputes the category without a model call.
 */
export function factsHashOf(facts: LabelFacts): string {
  const orders = [...facts.orders]
    .sort((a, b) => a.orderNumber - b.orderNumber)
    .map((o) => `${o.orderNumber}:${o.status}:${o.totalGel}`)
    .join(",");
  return `v1|${orders}|c${facts.customerMessageCount}|p${facts.leftPhone ? 1 : 0}`;
}

/**
 * Georgian mobile numbers: 9 digits starting with 5, optional +995 / 995, spaces or dashes in any
 * grouping (599 21 38 15, 593-140-117). Digit boundaries keep long ids and prices from matching.
 */
const GEORGIAN_MOBILE = /(?<!\d)(?:\+?995[\s-]?)?5(?:[\s-]?\d){8}(?!\d)/;

export function containsPhone(text: string): boolean {
  return GEORGIAN_MOBILE.test(text);
}
