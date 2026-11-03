/**
 * The chat-label names, meanings and flags: import-free, so client components and the Georgian
 * Home can use them without pulling the model code (lib/chatLabels/taxonomy.ts) into a bundle.
 */
export const CHAT_CATEGORIES = [
  "sale_delivered",
  "sale_booked",
  "cancelled_lost",
  "hot_lead",
  "request",
  "issue",
  "support",
  "other",
] as const;
export type ChatCategory = (typeof CHAT_CATEGORIES)[number];

/** Categories Jev may pick for a chat without an active or delivered order. */
export const MODEL_STAGES = ["hot_lead", "request", "issue", "support", "cancelled_lost", "other"] as const;
export type ModelStage = (typeof MODEL_STAGES)[number];

/** Yes/no signals Jev answers for every chat (probability ≥ FLAG_THRESHOLD = on). */
export const MODEL_FLAGS = ["issue", "support", "needsReply", "wantsInstallation", "priceObjection", "botMistake"] as const;
export type ModelFlag = (typeof MODEL_FLAGS)[number];

/** Every flag a label can carry: Jev's plus the ones computed from the chat itself. */
export const CHAT_FLAGS = [...MODEL_FLAGS, "leftPhone"] as const;
export type ChatFlag = (typeof CHAT_FLAGS)[number];

export const FLAG_THRESHOLD = 0.5;

/** No product named. */
export const UNSPECIFIED_PRODUCT = "unspecified";

/**
 * TNLU's own product lines, for the label's productInterest (kept short: the text goes with every
 * Jev call). Not the competitor taxonomy, which describes the whole market.
 */
export const PRODUCT_INTEREST_TEXT = {
  solar_4g: "Solar-panel camera on a 4G SIM card (no Wi-Fi, no mains).",
  sim_4g: "4G SIM-card camera on mains power.",
  wifi: "Wi-Fi camera, indoor or outdoor, fixed or rotating.",
  dash_cam: "Car dash camera.",
  other: "Another product: a CCTV kit, a memory card, an accessory, or something TNLU does not sell.",
  [UNSPECIFIED_PRODUCT]: "No product named: just 'a camera', a price question or a greeting.",
} as const;

export const PRODUCT_INTEREST_LABEL: Record<keyof typeof PRODUCT_INTEREST_TEXT, string> = {
  solar_4g: "Solar 4G",
  sim_4g: "4G (mains)",
  wifi: "Wi-Fi",
  dash_cam: "Dash cam",
  other: "Other product",
  [UNSPECIFIED_PRODUCT]: "Not said",
};

/** Short English names and one-line meanings (dashboard, MCP). Georgian names are in CATEGORY_KA. */
export const CATEGORY_TEXT: Record<ChatCategory, { label: string; meaning: string }> = {
  sale_delivered: { label: "Sale · delivered", meaning: "An order from this chat was delivered: cash collected." },
  sale_booked: { label: "Sale · booked", meaning: "An order from this chat is pending delivery. Booked, not yet sold." },
  cancelled_lost: { label: "Cancelled / lost", meaning: "The customer had ordered or agreed to buy, then it was cancelled or lost." },
  hot_lead: { label: "Hot lead", meaning: "Wanted to buy (said so, or left a phone or address) but no order was saved." },
  request: { label: "Request", meaning: "Asked about products, prices or delivery without saying they want to buy." },
  issue: { label: "Issue", meaning: "A problem or complaint: a camera not working, delivery, a wrong item, a refund, or our answers." },
  support: { label: "Support", meaning: "A customer who has the camera asked for setup or usage help." },
  other: { label: "Other", meaning: "Not a buyer: spam, jobs, suppliers, the wrong page, or only a greeting." },
};

export const CATEGORY_KA: Record<ChatCategory, string> = {
  sale_delivered: "გაყიდული",
  sale_booked: "დაჯავშნილი",
  cancelled_lost: "გაუქმებული",
  hot_lead: "ცხელი ლიდი",
  request: "შეკითხვა",
  issue: "პრობლემა",
  support: "დახმარება",
  other: "სხვა",
};

export const FLAG_TEXT: Record<ChatFlag, string> = {
  issue: "Reports a problem",
  support: "Needs setup help",
  needsReply: "Left waiting for our answer",
  wantsInstallation: "Wants installation",
  priceObjection: "Price objection",
  botMistake: "Our side made a mistake",
  leftPhone: "Left a phone number",
};

/** "Issues" everywhere: the category, or a sale whose customer reported a problem. */
export function isIssue(label: { category: string; flags: readonly string[] }): boolean {
  return label.category === "issue" || label.flags.includes("issue");
}

export function isChatCategory(value: unknown): value is ChatCategory {
  return typeof value === "string" && (CHAT_CATEGORIES as readonly string[]).includes(value);
}
