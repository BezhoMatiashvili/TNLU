import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decide, mapLimit, type DecisionQuestion } from "@/lib/competitors/models";
import { OBJECTIONS, PRODUCT_TYPE_V2, USE_CASES } from "@/lib/competitors/taxonomy";
import { OBJECTION_LABEL, OUTCOME_LABEL, PRODUCT_LABEL, USE_CASE_LABEL, inSegment, labelOf, resolveSegment } from "@/lib/competitors/labels";

/**
 * Customer voice: what real buyers ask about and object to in TNLU's Messenger chats, per product.
 *
 * `conversation_analysis` (read-only here) already holds an LLM's English summary of every chat — the
 * demand, the objections, the unmet needs — and whether it ended in an order. Jev turns that free text
 * into the same closed vocabularies the ads are judged on (OBJECTIONS, USE_CASES, PRODUCT_TYPE_V2), one
 * request per chat (~0.5 s, a fraction of a cent), so the advisor and the pre-flight checker can say
 * "the #2 objection for solar cameras is prepayment, raised in 1 of 8 chats" and check whether an ad
 * answers it.
 *
 * Privacy: labels only are stored (competitor_customer_voice). The only text that ever leaves this
 * module is the LLM-summarised English objection lines, scrubbed of digits, phone numbers, e-mails and
 * name-like words. customerName, customerPhone, deliveryAddress and evidenceQuote are never read.
 */

const CONCURRENCY = 10;
/** Jev's probability at which a label counts as present. */
const PRESENT = 0.5;
/** "Unspecified" is a real answer: 60 % of chats never say which camera — forcing a type would invent one. */
const UNSPECIFIED = "unspecified";

const OBJECTION_TEXT: Record<(typeof OBJECTIONS)[number], string> = {
  price_value: "The customer says the price is too high, asks for a discount or a cheaper option, compares with cheaper offers, or doubts it is worth the money.",
  trust_legitimacy: "The customer distrusts online sellers, fears a scam, or wants a physical store, reviews or other proof that the seller is real.",
  payment_cod_prepay: "The customer objects to paying in advance, wants to pay the courier on delivery (cash on delivery), or asks how payment works.",
  warranty_returns: "The customer asks about or worries about the warranty, returns, an exchange, or what happens if it breaks.",
  no_wifi: "The customer has no Wi-Fi or internet where the camera will go, or asks whether it works without Wi-Fi.",
  no_power: "The customer has no electricity or frequent power cuts where the camera will go, or asks whether it works without power (solar, battery).",
  data_plan_cost: "The customer asks about or worries about the SIM card, mobile data, its monthly cost or the mobile signal.",
  installation: "The customer worries about installing it, asks who installs it, or wants an installation service.",
  app_setup_ease: "The customer worries that the app or setup is hard, or struggled to set it up or connect it.",
  storage_card: "The customer asks about or worries about the memory card, storage, how long it records, or cloud recording.",
  weather_durability: "The customer worries about rain, cold, heat, cloudy weather for solar charging, or how durable it is.",
  night_or_range_performance: "The customer asks about or doubts night vision, image quality, zoom or how far it sees.",
  device_theft: "The customer worries that the camera itself will be stolen or broken by vandals.",
  delivery_speed_coverage: "The customer asks about or objects to the delivery time, the delivery cost, or whether delivery reaches their town or region.",
  other: "The customer raises some other doubt, objection or unmet requirement that is none of: price, trust, payment, warranty, Wi-Fi, power, SIM data, installation, app, storage, weather, image quality, theft, delivery.",
};

const USE_CASE_TEXT: Record<(typeof USE_CASES)[number], string> = {
  dacha_country_house: "a country house, dacha or summer house",
  village_house: "a house in a village",
  private_house_yard: "a private house, its yard, gate, garden or entrance",
  city_apartment: "a city apartment, its door, entrance or staircase",
  farm_livestock: "a farm, animals or livestock",
  vineyard_or_field: "a vineyard, orchard or field",
  construction_site: "a construction site or building materials",
  shop_or_office: "a shop, office or other business",
  warehouse_or_garage: "a warehouse, storage room or garage",
  parking_or_car: "a car, a parking place or driving",
  elderly_parents: "watching elderly parents or grandparents",
  kids: "watching children or a nanny",
  pets: "watching pets",
  vacation_absence: "watching the home while away (travel, working abroad, a long absence)",
  other:
    "a specific place or purpose that is none of: dacha, village house, private house or yard, apartment, farm, vineyard or field, construction site, shop or office, warehouse or garage, car or parking, elderly parents, kids, pets, being away",
};

const objectionKey = (k: string) => `objection_${k}`;
const useCaseKey = (k: string) => `useCase_${k}`;

/** One Jev request per chat: the product choice + a yes/no per objection and per use case (31 questions). */
export const VOICE_QUESTIONS: Record<string, DecisionQuestion> = {
  productType: {
    type: "choice",
    instructions: "Which kind of camera is the customer asking about or buying? Judge from the product named, the customer's own words for it and the summary.",
    criteria: {
      ...PRODUCT_TYPE_V2.criteria,
      [UNSPECIFIED]: "The customer never says which kind: just 'a camera', a price question, a greeting, or nothing specific.",
    },
  },
  ...Object.fromEntries(
    OBJECTIONS.map((k) => [
      objectionKey(k),
      {
        type: "noul",
        // "Explicitly": without it Jev spreads probability onto what buyers usually worry about.
        instructions:
          "Does the chat summary or objection list show the customer raising this doubt, objection, question or unmet need? Say no unless the text shows it — never infer it from the product or from what buyers usually worry about.",
        criteria: { true: OBJECTION_TEXT[k], false: "The text does not show the customer raising this." },
      } satisfies DecisionQuestion,
    ]),
  ),
  ...Object.fromEntries(
    USE_CASES.map((k) => [
      useCaseKey(k),
      {
        type: "noul",
        instructions:
          "Does the chat summary or objection list EXPLICITLY say the camera is wanted for this place or purpose? Say no unless it is literally named — never infer it from the product type or from what buyers usually want.",
        criteria: { true: `The text names ${USE_CASE_TEXT[k]} as where or for whom the camera is wanted.`, false: `The text does not name ${USE_CASE_TEXT[k]}; another place or no place is named.` },
      } satisfies DecisionQuestion,
    ]),
  ),
};

const asLines = (json: unknown): string[] =>
  Array.isArray(json) ? json.filter((l): l is string => typeof l === "string" && l.trim().length > 0).map((l) => l.trim()) : [];

/**
 * Phone numbers and e-mails never go to a model, even inside an LLM summary. Also masks the chat
 * transcripts the chat-labels job sends to Jev (lib/chatLabels/transcript.ts).
 */
export function scrubForModel(text: string | null): string | null {
  if (!text) return null;
  return text.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]").replace(/\+?\d[\d\s()-]{6,}\d/g, "[number]");
}

type VoiceSource = {
  conversationId: string;
  outcomeTier: string;
  productModel: string | null;
  productRaw: string | null;
  demandSummary: string | null;
  objectionsJson: unknown;
  unmetNeedsJson: unknown;
  analyzedAt: Date;
};

export type VoiceLabels = {
  productType: string | null;
  objections: string[];
  useCases: string[];
  probabilities: { productType: { choice: string; confidence: number | null }; objections: Record<string, number>; useCases: Record<string, number> };
};

/** Turns Jev's answers into stored labels. Exported for tests. */
export function labelsFromAnswers(answers: Record<string, unknown>): VoiceLabels {
  const noul = (key: string) => {
    const a = answers[key] as { noul?: number } | undefined;
    return typeof a?.noul === "number" ? Math.round(a.noul * 100) / 100 : 0;
  };
  const choice = answers.productType as { choice?: string; confidence?: number } | undefined;
  const picked = choice?.choice ?? UNSPECIFIED;
  const objections = Object.fromEntries(OBJECTIONS.map((k) => [k, noul(objectionKey(k))]));
  const useCases = Object.fromEntries(USE_CASES.map((k) => [k, noul(useCaseKey(k))]));
  return {
    productType: picked === UNSPECIFIED ? null : picked,
    objections: OBJECTIONS.filter((k) => objections[k]! >= PRESENT),
    useCases: USE_CASES.filter((k) => useCases[k]! >= PRESENT),
    probabilities: {
      productType: { choice: picked, confidence: typeof choice?.confidence === "number" ? Math.round(choice.confidence * 100) / 100 : null },
      objections,
      useCases,
    },
  };
}

/**
 * Labels chats that have no labels yet, or whose analysis was re-run since (analyzedAt changed).
 * Newest analyses first. Per-chat failures are skipped (they stay pending for the next run).
 */
export async function labelCustomerVoice(limit: number): Promise<{ labeled: number; costUsd: number; failed: number; remaining: number }> {
  const [analyses, labeled] = await Promise.all([
    prisma.conversationAnalysis.findMany({ select: { conversationId: true, analyzedAt: true }, orderBy: [{ analyzedAt: "desc" }, { conversationId: "asc" }] }),
    prisma.competitorCustomerVoice.findMany({ select: { conversationId: true, sourceAnalyzedAt: true } }),
  ]);
  const done = new Map(labeled.map((v) => [v.conversationId, v.sourceAnalyzedAt.getTime()]));
  const pending = analyses.filter((a) => done.get(a.conversationId) !== a.analyzedAt.getTime());
  const batch = pending.slice(0, Math.max(0, limit));
  if (batch.length === 0) return { labeled: 0, costUsd: 0, failed: 0, remaining: pending.length };

  let costUsd = 0;
  let ok = 0;
  // Fetched in slices so a full relabel never holds every summary in memory at once.
  for (let i = 0; i < batch.length; i += 200) {
    const ids = batch.slice(i, i + 200).map((b) => b.conversationId);
    const rows: VoiceSource[] = await prisma.conversationAnalysis.findMany({
      where: { conversationId: { in: ids } },
      select: { conversationId: true, outcomeTier: true, productModel: true, productRaw: true, demandSummary: true, objectionsJson: true, unmetNeedsJson: true, analyzedAt: true },
    });
    const results = await mapLimit(rows, CONCURRENCY, async (row) => {
      const state = {
        productNamed: scrubForModel(row.productModel),
        customerWordsForProduct: scrubForModel(row.productRaw),
        summary: scrubForModel(row.demandSummary),
        objections: asLines(row.objectionsJson).map((l) => scrubForModel(l)),
        unmetNeeds: asLines(row.unmetNeedsJson).map((l) => scrubForModel(l)),
      };
      const res = await decide(state, VOICE_QUESTIONS);
      const labels = labelsFromAnswers(res.answers as Record<string, unknown>);
      const data = {
        outcomeTier: row.outcomeTier,
        productType: labels.productType,
        objections: labels.objections,
        useCases: labels.useCases,
        probabilities: labels.probabilities as unknown as Prisma.InputJsonValue,
        sourceAnalyzedAt: row.analyzedAt,
        model: res.model,
        labeledAt: new Date(),
      };
      await prisma.competitorCustomerVoice.upsert({ where: { conversationId: row.conversationId }, create: { conversationId: row.conversationId, ...data }, update: data });
      return res.cost ?? 0;
    });
    for (const r of results) {
      if (r.ok) {
        ok++;
        costUsd += r.value;
      }
    }
  }
  return { labeled: ok, costUsd: Math.round(costUsd * 10_000) / 10_000, failed: batch.length - ok, remaining: pending.length - ok };
}

// ─── Reading it back ─────────────────────────────────────────────────────────────────────

export type VoiceShare = {
  key: string;
  label: string;
  /** Chats in the segment that raise it. */
  chats: number;
  sharePct: number;
  /** Share among chats that ended in a confirmed order vs among chats with no order (inquiry, no interest). */
  ordersSharePct: number | null;
  noOrderSharePct: number | null;
  /** Of the chats that raise it, how many ended in a confirmed order — compare with baseOrderRatePct. */
  orderRatePct: number | null;
};

export type CustomerVoiceSummary = {
  segment: { key: string; label: string; productTypes: string[] | null };
  /** How much of the chat history is labelled, and how much could not be tied to a product. */
  coverage: { analysedChats: number; labeledChats: number; pending: number; unspecifiedProduct: number };
  period: { from: string | null; to: string | null };
  /** Labelled chats in this segment ("all" includes chats that never named a product). */
  chats: number;
  outcomes: { tier: string; label: string; chats: number }[];
  baseOrderRatePct: number | null;
  objections: VoiceShare[];
  useCases: VoiceShare[];
  /** Every product type, not only this segment — so conversion can be compared across products. */
  conversionByProductType: { productType: string | null; label: string; chats: number; orders: number; probable: number; orderRatePct: number | null; inSegment: boolean }[];
  /** Representative objection lines: English LLM summaries, scrubbed. Never a customer's own words. */
  lines: { objection: string; label: string; text: string; outcome: string }[];
  notes: string[];
};

type VoiceRow = { conversationId: string; outcomeTier: string; productType: string | null; objections: string[]; useCases: string[]; probabilities: unknown };

const pct = (k: number, n: number) => (n ? Math.round((k / n) * 1000) / 10 : null);
const ORDERED = "confirmed_order";
const NO_ORDER = new Set(["inquiry", "no_interest"]);

/** Share rows for one label family, largest first. Exported for tests. */
export function shareRows(rows: VoiceRow[], pick: (r: VoiceRow) => string[], labels: Record<string, string>): VoiceShare[] {
  const orders = rows.filter((r) => r.outcomeTier === ORDERED);
  const noOrder = rows.filter((r) => NO_ORDER.has(r.outcomeTier));
  const keys = [...new Set(rows.flatMap(pick))];
  return keys
    .map((key) => {
      const raising = rows.filter((r) => pick(r).includes(key));
      return {
        key,
        label: labelOf(labels, key),
        chats: raising.length,
        sharePct: pct(raising.length, rows.length) ?? 0,
        ordersSharePct: pct(orders.filter((r) => pick(r).includes(key)).length, orders.length),
        noOrderSharePct: pct(noOrder.filter((r) => pick(r).includes(key)).length, noOrder.length),
        orderRatePct: pct(raising.filter((r) => r.outcomeTier === ORDERED).length, raising.length),
      };
    })
    .sort((a, b) => b.chats - a.chats || a.key.localeCompare(b.key));
}

const ALLOWED_CAPITALISED = new Set([
  "WiFi", "Wi", "Fi", "GEL", "SIM", "PTZ", "USB", "IP", "UPS", "NVR", "DVR", "LED", "IR", "AI", "HD", "TV", "SD", "App", "Messenger",
  "Facebook", "Instagram", "WhatsApp", "Viber", "Android", "iPhone", "iOS", "Google", "Tbilisi", "Georgia", "Georgian", "English",
  "Russian", "Solar", "The", "A", "An", "No", "Not", "Customer", "Wants", "Concern", "Needs", "Price", "Delivery", "Camera", "Cameras",
]);

/**
 * Makes an LLM-summarised objection line safe to show: drops lines in Georgian/Cyrillic script (they
 * may quote the customer), masks e-mails, phone numbers and every other digit, and masks name-like
 * words. A capitalised word mid-sentence is masked unless it is a known product/place term; one that
 * STARTS a sentence is kept only if the same word also appears in lowercase in the corpus
 * (`vocabulary`) — "Payment ..." stays, "Giorgi wanted ..." does not. Exported for tests.
 */
export function scrubLine(text: string, vocabulary: ReadonlySet<string> = new Set()): { text: string; redacted: boolean } | null {
  const raw = text.trim();
  if (!raw || /[\u10A0-\u10FF\u1C90-\u1CBF\u2D00-\u2D2F\u0400-\u04FF]/.test(raw)) return null;
  let redacted = false;
  let t = raw
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, () => ((redacted = true), "[email]"))
    .replace(/\+?\d[\d\s()-]{5,}\d/g, () => ((redacted = true), "[number]"))
    .replace(/\d+(?:[.,]\d+)?/g, "#");
  t = t.replace(/(^|[.!?]\s+)?(\b[A-Z][a-z]+\b)/g, (match, sentenceStart: string | undefined, word: string, offset: number) => {
    if (ALLOWED_CAPITALISED.has(word)) return match;
    const atStart = offset === 0 || Boolean(sentenceStart);
    if (atStart && vocabulary.has(word.toLowerCase())) return match;
    redacted = true;
    return `${sentenceStart ?? ""}[…]`;
  });
  t = t.replace(/\s+/g, " ");
  return { text: t.length > 160 ? `${t.slice(0, 157)}…` : t, redacted };
}

/** Lowercase words of a corpus: what counts as an ordinary word at the start of a sentence. Exported for tests. */
export function lowercaseVocabulary(lines: string[]): Set<string> {
  const words = new Set<string>();
  for (const l of lines) for (const m of l.matchAll(/\b[a-z]{2,}\b/g)) words.add(m[0]);
  return words;
}

/** Words that tie a free-text objection line to a label, to pick the line that illustrates it. */
const LINE_KEYWORDS: Partial<Record<string, RegExp>> = {
  price_value: /price|expensive|cheap|cost|discount|afford|money|budget/i,
  trust_legitimacy: /trust|scam|fraud|store|shop|legit|real|review|physical/i,
  payment_cod_prepay: /prepay|pay|payment|courier|cash|upfront|advance|card/i,
  warranty_returns: /warrant|guarantee|return|exchange|refund|break|broken/i,
  no_wifi: /wi-?fi|internet|router/i,
  no_power: /power|electric|battery|outage|solar|socket|cable/i,
  data_plan_cost: /\bsim\b|data|mobile|signal|coverage|operator|4g/i,
  installation: /install|mount|technician/i,
  app_setup_ease: /\bapp\b|setup|set up|configur|connect|difficult/i,
  storage_card: /memory|card|storage|record|\bsd\b|cloud/i,
  weather_durability: /weather|rain|cold|winter|cloud|durab|water|frost|heat/i,
  night_or_range_performance: /night|quality|resolution|zoom|range|distance|clear|image|see/i,
  device_theft: /stol|theft|steal|vandal/i,
  delivery_speed_coverage: /deliver|shipping|region|city|arriv|courier/i,
};

type LineSource = { conversationId: string; outcomeTier: string; objections: string[]; probabilities: unknown; lines: string[] };

/** Up to `max` lines, ≤ 2 per top objection, clean lines before redacted ones. Exported for tests. */
export function pickLines(sources: LineSource[], topKeys: string[], max = 8, vocabulary: ReadonlySet<string> = new Set()): CustomerVoiceSummary["lines"] {
  const out: CustomerVoiceSummary["lines"] = [];
  const seen = new Set<string>();
  const prob = (s: LineSource, key: string) => ((s.probabilities as { objections?: Record<string, number> } | null)?.objections?.[key] ?? 0);
  for (const key of topKeys) {
    const re = LINE_KEYWORDS[key];
    if (!re) continue;
    const candidates = sources
      .filter((s) => s.objections.includes(key))
      .sort((a, b) => prob(b, key) - prob(a, key))
      .flatMap((s) => s.lines.filter((l) => re.test(l)).map((l) => ({ s, scrubbed: scrubLine(l, vocabulary) })))
      .filter((c): c is { s: LineSource; scrubbed: { text: string; redacted: boolean } } => c.scrubbed !== null)
      .sort((a, b) => Number(a.scrubbed.redacted) - Number(b.scrubbed.redacted));
    let taken = 0;
    for (const c of candidates) {
      const norm = c.scrubbed.text.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push({ objection: key, label: labelOf(OBJECTION_LABEL, key), text: c.scrubbed.text, outcome: c.s.outcomeTier });
      if (++taken >= 2 || out.length >= max) break;
    }
    if (out.length >= max) break;
  }
  return out;
}

let vocabularyMemo: { at: number; words: Promise<Set<string>> } | null = null;

/** Every lowercase word in the stored objection / unmet-need lines, cached for 10 minutes. */
function corpusVocabulary(): Promise<Set<string>> {
  if (vocabularyMemo && Date.now() - vocabularyMemo.at < 600_000) return vocabularyMemo.words;
  const words = prisma.conversationAnalysis
    .findMany({ select: { objectionsJson: true, unmetNeedsJson: true, demandSummary: true } })
    .then((rows) => lowercaseVocabulary(rows.flatMap((r) => [...asLines(r.objectionsJson), ...asLines(r.unmetNeedsJson), r.demandSummary ?? ""])));
  vocabularyMemo = { at: Date.now(), words };
  return words;
}

/** What customers in a segment ask about, object to and buy — compact, JSON-serialisable, for the advisor and the UI. */
export async function getCustomerVoice({ productType }: { productType?: string | null }): Promise<CustomerVoiceSummary> {
  const segment = resolveSegment(productType);
  const [analysed, voice, span] = await Promise.all([
    prisma.conversationAnalysis.count(),
    prisma.competitorCustomerVoice.findMany({ select: { conversationId: true, outcomeTier: true, productType: true, objections: true, useCases: true, probabilities: true } }),
    prisma.conversation.aggregate({ where: { analysis: { isNot: null } }, _min: { updatedTime: true }, _max: { updatedTime: true } }),
  ]);
  const rows = voice.filter((v) => (segment.types === null ? v.productType !== "not_camera" : inSegment(segment, v.productType)));

  const outcomes = ["inquiry", "probable", "confirmed_order", "no_interest"].map((tier) => ({
    tier,
    label: OUTCOME_LABEL[tier]!,
    chats: rows.filter((r) => r.outcomeTier === tier).length,
  }));
  const objections = shareRows(rows, (r) => r.objections, OBJECTION_LABEL);
  const useCases = shareRows(rows, (r) => r.useCases, USE_CASE_LABEL);

  const byType = new Map<string | null, VoiceRow[]>();
  for (const v of voice) byType.set(v.productType, [...(byType.get(v.productType) ?? []), v]);
  const conversionByProductType = [...byType.entries()]
    .map(([type, list]) => ({
      productType: type,
      label: type ? labelOf(PRODUCT_LABEL, type) : "Not said which camera",
      chats: list.length,
      orders: list.filter((r) => r.outcomeTier === ORDERED).length,
      probable: list.filter((r) => r.outcomeTier === "probable").length,
      orderRatePct: pct(list.filter((r) => r.outcomeTier === ORDERED).length, list.length),
      inSegment: type !== null && inSegment(segment, type) && segment.types !== null,
    }))
    .sort((a, b) => b.chats - a.chats);

  // Lines come from the chats that raise the segment's top objections (their summaries only).
  const topKeys = objections.filter((o) => o.key !== "other").slice(0, 5).map((o) => o.key);
  const lineIds = rows.filter((r) => r.objections.some((o) => topKeys.includes(o))).map((r) => r.conversationId);
  const texts = lineIds.length
    ? await prisma.conversationAnalysis.findMany({ where: { conversationId: { in: lineIds } }, select: { conversationId: true, objectionsJson: true, unmetNeedsJson: true } })
    : [];
  const textById = new Map(texts.map((t) => [t.conversationId, [...asLines(t.objectionsJson), ...asLines(t.unmetNeedsJson)]]));
  const lines = pickLines(
    rows.filter((r) => textById.has(r.conversationId)).map((r) => ({ ...r, lines: textById.get(r.conversationId)! })),
    topKeys,
    8,
    await corpusVocabulary(),
  );

  const orders = outcomes.find((o) => o.tier === ORDERED)!.chats;
  const unspecified = voice.filter((v) => v.productType === null).length;
  const notes: string[] = [];
  if (voice.length < analysed) notes.push(`${analysed - voice.length} of ${analysed} analysed chats are not labelled yet.`);
  if (segment.types !== null) {
    notes.push(`${unspecified} chats never said which camera they meant; they count only toward "All cameras".`);
  }
  if (rows.length && rows.length < 30) notes.push(`Only ${rows.length} chats in this segment: shares move a lot with each chat.`);
  notes.push("Objections are what customers raised in the chat (Jev labels over an LLM summary), not a survey: one chat can raise several.");

  return {
    segment: { key: segment.key, label: segment.label, productTypes: segment.types },
    coverage: { analysedChats: analysed, labeledChats: voice.length, pending: Math.max(0, analysed - voice.length), unspecifiedProduct: unspecified },
    period: { from: span._min.updatedTime?.toISOString().slice(0, 10) ?? null, to: span._max.updatedTime?.toISOString().slice(0, 10) ?? null },
    chats: rows.length,
    outcomes,
    baseOrderRatePct: pct(orders, rows.length),
    objections,
    useCases,
    conversionByProductType,
    lines,
    notes,
  };
}
