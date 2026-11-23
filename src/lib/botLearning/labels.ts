/**
 * The words the lessons page and the Claude tools show for a lesson's fields. English, like the
 * rest of the app outside Home; the lesson text itself is Georgian. No server imports: client
 * components import this module directly. Interpolated strings are functions: call them on the
 * side that renders the text, never pass them as props.
 */

export const LESSON_STATUS_LABEL: Record<string, string> = {
  pending: "Waiting for you",
  active: "The bot uses this",
  rejected: "Rejected",
  retired: "Retired",
};

export const LESSON_LANE_LABEL: Record<string, string> = {
  ready: "Looks safe",
  needs_ok: "Needs your OK",
  blocked: "Contradicts something",
};

export const LESSON_LANE_HINT: Record<string, string> = {
  ready:
    "Nothing risky was found. With automatic lessons on, these go live by themselves after a second check, as long as your reply is less than 3 days old; " +
    "an older one waits for you.",
  needs_ok:
    "It touches a topic the bot should not learn without you: check the wording, then approve or reject. A lesson is told to every customer, " +
    "but an order is always booked at the catalog price and cannot carry a free item, so keep prices and gifts out.",
  blocked:
    "It contradicts something the bot already knows: an FAQ, a product's facts, your own instructions or another lesson. Lessons add to what the bot knows and " +
    "never override an FAQ or a product's facts: where they disagree, the bot follows the FAQ or the facts. So fix that source and approve anyway, " +
    "or replace the old lesson. A rule in the bot's code cannot be overruled: such a card can only be dismissed.",
};

export const LESSON_KIND_LABEL: Record<string, string> = {
  fact: "Fact",
  policy: "How the shop works",
  manner: "How to talk",
};

export const LESSON_RELATION_LABEL: Record<string, string> = {
  bot_did_not_know: "The bot did not know",
  bot_said_differently: "The bot said something else",
  bot_said_same: "The bot said the same",
  no_bot_answer: "The bot did not answer",
};

/** Why a lesson waits (core/lint.ts RISKS; core/decide.test.ts checks every one is here). */
export const RISK_LABEL: Record<string, string> = {
  price: "Mentions a price or money: told to every customer, but an order is always booked at the catalog price",
  discount_or_gift: "Mentions a discount, a gift or something free: told to every customer, but an order cannot carry a free item (an offer in the catalog can)",
  payment: "About payment",
  delivery_time: "Mentions a day, a time or delivery",
  stock_or_variant: "About stock, a colour or a model",
  warranty_or_returns: "About the warranty, a return or an exchange",
  contact_or_callback: "A phone number, a call or a promise to write",
  link_or_media: "Refers to a link, a photo, a video or \"this one\"",
  order_process: "About taking or changing an order",
  third_party: "Names another company",
  number_or_spec: "Has a number in it",
  working_hours: "About working hours",
  ambiguous_term: "\"ჩიპი\" or \"კარტა\": SIM card or memory card?",
  absolute_claim: "Says \"never\", \"nobody\" or \"always\"",
  bare_confirmation: "You only confirmed: the wording is the customer's or the bot's",
  owner_question: "Taken from a question you asked",
  price_in_text: "Has an amount: delete the number itself, not only the ₾ or ლარი, before approving",
  kind_policy: "A rule of how the shop works",
  kind_manner: "A way of talking, not a fact",
  low_confidence: "The model was not sure",
  weak_support: "Mostly not your own words",
  several_products: "The chat is about more than one product",
  product_not_evidenced: "The chat does not clearly name this product",
  unknown_product: "The product is not in the catalog",
  whole_shop_scope: "Filed for the whole shop: is it true of every product?",
  unverified_conflict: "May contradict something (could not be checked)",
  unverified_known: "May already be known (could not be checked)",
};

/** Why owner lines were not learned (core/decide.ts IgnoreCode, and the scan's own outcomes). */
export const NOT_LEARNED_LABEL: Record<string, string> = {
  courtesy: "A greeting, thanks or a nudge",
  order_specific: "About one order",
  personal_deal: "A price or gift for one customer",
  moment_only: "True only at that moment",
  media_or_link: "A link, a photo or a remark about one",
  unclear: "Not clear what was meant",
  no_owner_evidence: "Not based on a line you typed",
  unusable_text: "The text could not be shown to a customer",
  customer_specific: "For that customer only",
  time_limited: "True only for a while",
  duplicate_in_sitting: "Said twice in the same reply",
  not_cited: "Nothing to learn in it",
  known_faq: "Already in an FAQ",
  known_product: "Already in the product's facts",
  known_bot: "The bot had said the same",
  repeat: "Said before: counted on the earlier lesson",
  error: "Could not be examined",
};

export const CONFLICT_SOURCE_LABEL: Record<string, string> = {
  faq: "FAQ",
  product: "Product facts",
  rule: "A rule in the bot's code",
  lesson: "Another lesson",
};

/**
 * What a conflict with the owner's own prompt is called. The learner files it as a rule
 * (core/prompt.ts isOwnerInstructionsConflict), but it is not one of the code's: the owner edits it
 * in Settings and may approve a lesson over it, so it is never called "a rule in the bot's code".
 */
export const OWNER_INSTRUCTIONS_SOURCE_LABEL = "Your own instructions to the bot in Settings";

/** What reviewLesson refuses with (store.ts LessonError.code), for a message next to the card. */
export const REVIEW_ERROR_LABEL: Record<string, string> = {
  not_found: "This lesson no longer exists.",
  bad_transition: "This lesson is not in a state that allows that.",
  invalid_edit: "The question and the answer cannot be empty.",
  lint: "The text cannot be shown to customers as it is.",
  unknown_sku: "That product is not in the catalog.",
  conflicts: "It still contradicts something the bot knows.",
  over_budget: "The bot's lessons are full: retire one first.",
};

export const labelOf = (labels: Record<string, string>, key: string | null | undefined) => (key ? (labels[key] ?? key) : "");

/** "1,240 of 3,000 characters". */
export const budgetLine = (used: number, max: number) => `${used.toLocaleString("en-US")} of ${max.toLocaleString("en-US")} characters`;
