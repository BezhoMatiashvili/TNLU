import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decide, mapLimit } from "@/lib/competitors/models";
import type { OfferFacts } from "@/lib/competitors/taxonomy";
import { claimsOf, clip, productShownOf, readAnalysis } from "@/lib/competitors/advisor/readings";

/**
 * OfferFacts — what TNLU may truthfully say about one of its products. Every writer (advisor
 * playbook, pre-flight fixes, ideas, winner teardown remakes) gets this object and every line it
 * writes is checked against it with Jev's JEV_TRUTH, so it is built by CODE from sources, never by
 * a model's memory:
 *
 *   - the product row (description, catalog price) and the live offers (bundles) containing it;
 *   - feature claims our OWN ads already make publicly, kept only when Jev matches the ad to this
 *     exact product (a PTZ ad's "360°" is not a fact about the fixed solar-4g);
 *   - `notTrue`: distinctive features of sibling products (inactive ones included — the rotating
 *     solar-4g-ptz is the main trap) that this product does not have;
 *   - the owner's confirmations (pay on delivery, warranty, installation) from AppSetting
 *     `competitor_offer_facts` — the only facts no data can know. Until confirmed they are listed in
 *     `needsOwnerConfirmation` and must not be promised.
 */

export const OFFER_FACTS_SETTING = "competitor_offer_facts";

export const PAY_ON_DELIVERY = ["yes_nationwide", "tbilisi_only", "no", "unconfirmed"] as const;
export const INSTALLATION = ["free", "paid", "diy_only", "unconfirmed"] as const;

/** What the owner confirms on the advisor page. warrantyMonths: 0 = no warranty, "unconfirmed" = not answered yet. */
export const OwnerTermsInput = z.object({
  payOnDelivery: z.enum(PAY_ON_DELIVERY),
  warrantyMonths: z.union([z.number().int().min(0).max(120), z.literal("unconfirmed")]),
  installation: z.enum(INSTALLATION),
  notes: z.string().trim().max(1_000).nullable(),
});
export type OwnerTermsInput = z.infer<typeof OwnerTermsInput>;
export type OwnerTerms = OwnerTermsInput & { updatedAt: string | null };

export const DEFAULT_OWNER_TERMS: OwnerTerms = {
  payOnDelivery: "unconfirmed",
  warrantyMonths: "unconfirmed",
  installation: "unconfirmed",
  notes: null,
  updatedAt: null,
};

// Reading is forgiving field by field: a hand-edited or older row degrades to "unconfirmed", never to a crash.
const StoredOwnerTerms = z
  .object({
    payOnDelivery: z.enum(PAY_ON_DELIVERY).catch("unconfirmed"),
    warrantyMonths: z.union([z.number().int().min(0).max(120), z.literal("unconfirmed")]).catch("unconfirmed"),
    installation: z.enum(INSTALLATION).catch("unconfirmed"),
    notes: z.string().max(1_000).nullable().catch(null),
    updatedAt: z.string().nullable().catch(null),
  })
  .catch(DEFAULT_OWNER_TERMS);

export function parseOwnerTerms(value: unknown): OwnerTerms {
  return StoredOwnerTerms.parse(value ?? {});
}

export async function getOwnerTerms(): Promise<OwnerTerms> {
  const row = await prisma.appSetting.findUnique({ where: { key: OFFER_FACTS_SETTING } });
  return parseOwnerTerms(row?.value);
}

/** Writes ONLY the competitor_offer_facts key (other app_setting rows, e.g. bot_enabled_global, are not ours). */
export async function saveOwnerTerms(input: OwnerTermsInput): Promise<OwnerTerms> {
  const value: OwnerTerms = { ...input, notes: input.notes || null, updatedAt: new Date().toISOString() };
  await prisma.appSetting.upsert({
    where: { key: OFFER_FACTS_SETTING },
    create: { key: OFFER_FACTS_SETTING, value: value as unknown as Prisma.InputJsonValue },
    update: { value: value as unknown as Prisma.InputJsonValue },
  });
  return value;
}

// ─── product types and families ──────────────────────────────────────────────────────────

/** Jev product types that count as "the same kind of camera" as each of our catalog categories. */
export const OWN_TYPES_BY_CATEGORY: Record<string, string[]> = {
  solar: ["solar_4g", "sim_4g", "solar_wifi"],
  "4g": ["sim_4g", "solar_4g"],
  wifi: ["wifi_outdoor", "wifi_indoor", "solar_wifi"],
  car: ["dash_cam"],
};

/** Which of our categories serves a competitor segment, best match first (taxonomy §5.3.5 families). */
const CATEGORIES_BY_SEGMENT: Record<string, string[]> = {
  solar_4g: ["solar", "4g"],
  sim_4g: ["4g", "solar"],
  solar_wifi: ["solar", "wifi"],
  trail_cam: ["solar", "4g"],
  wifi_outdoor: ["wifi"],
  wifi_indoor: ["wifi"],
  dash_cam: ["car"],
};

type ProductText = { category: string | null; name: string; nameKa?: string | null; description: string | null };

/** The competitor segment (PRODUCT_TYPE_V2 key) our product competes in. */
export function productTypeOf(p: ProductText): string | null {
  const text = `${p.name} ${p.nameKa ?? ""} ${p.description ?? ""}`;
  switch (p.category) {
    case "solar":
      return /wi-?fi/i.test(text) && !/\b4g\b|sim/i.test(text) ? "solar_wifi" : "solar_4g";
    case "4g":
      return "sim_4g";
    case "wifi":
      return /indoor|inside|შიდა/i.test(text) ? "wifi_indoor" : "wifi_outdoor";
    case "car":
      return "dash_cam";
    default:
      return null;
  }
}

// ─── notTrue: what belongs to a sibling product ──────────────────────────────────────────

/**
 * Distinctive features, detected in a product's own name/description (English or Georgian). A
 * feature a sibling has and this product does not becomes a `notTrue` line. Whole sibling
 * descriptions are NOT used: "works on a SIM card" is true of 4g-ups AND solar-4g.
 */
export const SIBLING_FEATURES: { key: string; label: string; re: RegExp; blocksClaims: boolean }[] = [
  { key: "rotation", label: "360° rotation / pan-tilt (PTZ) or auto-tracking that follows movement", re: /rotat|\b360|ptz|pan[\s-]?tilt|follows? (?:the )?movement|auto[\s-]?track|მბრუნავ|ბრუნავს/i, blocksClaims: true },
  { key: "dual_lens", label: "two lenses / dual view", re: /dual[\s-]?lens|two lenses|2 lenses|ორი ობიექტივ|ორლინზ/i, blocksClaims: true },
  // Connectivity and power are usually claimed in the NEGATIVE ("no Wi-Fi needed"), so a mention alone
  // cannot drop an own-ad claim — Jev's borrowsOtherProduct reads the meaning instead.
  { key: "solar", label: "a solar panel (runs without mains electricity)", re: /solar|მზის/i, blocksClaims: false },
  { key: "sim_4g", label: "works on a 4G SIM card (no Wi-Fi needed)", re: /\b4g\b|\bsim\b|sim card|\blte\b|სიმ/i, blocksClaims: false },
  { key: "wifi", label: "connects over Wi-Fi", re: /wi-?fi|ვაიფაი/i, blocksClaims: false },
  { key: "ups", label: "a UPS backup-battery unit for a mains-powered camera", re: /\bups\b|უწყვეტი კვების/i, blocksClaims: true },
  { key: "car", label: "records the road from inside a car (dash cam)", re: /\bcar\b|\broad\b|dash[\s-]?cam|registrator|ვიდეორეგისტრატორ|ავტომობილ/i, blocksClaims: true },
];

type SiblingInput = ProductText & { sku: string };

export function notTrueFor(product: ProductText, siblings: SiblingInput[], ownText = ""): string[] {
  const mine = `${product.name} ${product.nameKa ?? ""} ${product.description ?? ""} ${ownText}`;
  const lines: string[] = [];
  for (const feature of SIBLING_FEATURES) {
    if (feature.re.test(mine)) continue;
    const owners = siblings.filter((s) => feature.re.test(`${s.name} ${s.nameKa ?? ""} ${s.description ?? ""}`));
    if (owners.length) lines.push(`${feature.label} — that is ${owners.map((s) => `${s.name} (${s.sku})`).join(", ")}, not this product`);
  }
  return lines.slice(0, 10);
}

// ─── own-ad claims matched to this exact product (Jev) ───────────────────────────────────

const SAME_PRODUCT = {
  sameProduct: {
    type: "noul",
    instructions: "Is this ad advertising exactly `product` (not one of `otherProducts`)?",
    criteria: {
      true: "The product shown and its claims match `product`.",
      false: "It advertises one of the other products, several products, or it is unclear.",
    },
  },
} as const;

/** Offer terms, not product features: they need the owner's confirmation, whatever an old ad said. */
const TERM_RE =
  /price|₾|\bgel\b|lari|discount|sale\b|%|\boff\b|free|gift|deliver|courier|shipping|install|warrant|guarantee|\bpay|cash|instal+ment|in stock|limited|today|order now|ფას|ლარ|უფასო|საჩუქ|მიწოდ|კურიერ|გარანტ|მონტაჟ|გადახდ/i;
const TERM_CATEGORIES = new Set(["price_value", "service_delivery", "installation"]);

/** Keeps feature claims, drops offer terms and anything that is a sibling's feature. Exported for tests. */
export function featureClaims(claims: { claim: string; category: string | null }[], blocked: RegExp[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { claim, category } of claims) {
    const text = claim.trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    if ((category && TERM_CATEGORIES.has(category)) || TERM_RE.test(text) || blocked.some((re) => re.test(text))) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

type Claim = { claim: string; category: string | null };
type ClaimSubject = { sku: string; name: string; description: string | null; category: string | null };
const OWN_CLAIMS = new Map<string, { at: number; claims: Promise<Claim[]> }>();
const OWN_CLAIMS_TTL_MS = 15 * 60_000;

/**
 * Claims our own ads already make about this exact product. ~40 Jev calls (≈$0.005): cached per SKU
 * for 15 minutes (the in-flight promise too) because the advisor, the checker, ideas and teardowns
 * all ask for the same facts, often at the same moment. A Jev outage degrades to "no own-ad claims".
 */
function ownAdClaims(product: ClaimSubject, siblings: SiblingInput[]): Promise<Claim[]> {
  const hit = OWN_CLAIMS.get(product.sku);
  if (hit && Date.now() - hit.at < OWN_CLAIMS_TTL_MS) return hit.claims;
  const claims = loadOwnAdClaims(product, siblings).catch(() => [] as Claim[]);
  OWN_CLAIMS.set(product.sku, { at: Date.now(), claims });
  return claims;
}

/**
 * An own ad that shows a sibling's distinctive feature advertises the sibling, whatever Jev says:
 * our solar ads with "rotates" or two lenses were for the PTZ model, and every feature they list
 * (night vision, two-way audio, siren…) may be that model's alone. Exported for tests.
 */
export function showsSiblingFeature(
  ad: { productName: string | null; model: string | null; claims: string[]; rotates: boolean | null; lensCount: number | null },
  product: { name: string; description: string | null },
  siblings: SiblingInput[],
): boolean {
  const mine = `${product.name} ${product.description ?? ""}`;
  const active = SIBLING_FEATURES.filter((f) => f.blocksClaims && !f.re.test(mine) && siblings.some((s) => f.re.test(`${s.name} ${s.nameKa ?? ""} ${s.description ?? ""}`)));
  const text = [ad.productName, ad.model, ...ad.claims].filter(Boolean).join(" ");
  if (active.some((f) => f.re.test(text))) return true;
  if (ad.rotates === true && !/rotat|ptz|360|მბრუნავ/i.test(mine)) return true;
  if ((ad.lensCount ?? 1) >= 2 && !/dual|two lens|2 lens|ორი ობიექტივ/i.test(mine)) return true;
  return false;
}

async function loadOwnAdClaims(product: ClaimSubject, siblings: SiblingInput[]): Promise<Claim[]> {
  const types = OWN_TYPES_BY_CATEGORY[product.category ?? ""] ?? [];
  const ads = await prisma.competitorAd.findMany({
    // Untyped own ads are included: many were never gated, and Jev decides "same product" anyway.
    where: { source: "own", analyzedAt: { not: null }, analysisError: null, OR: [{ productType: { in: types } }, { productType: null }] },
    select: { analysis: true, analysisVersion: true, body: true },
    orderBy: { lastSeenAt: "desc" },
    take: 40,
  });
  const matched = await mapLimit(ads, 8, async (ad) => {
    const reading = readAnalysis(ad.analysis, ad.analysisVersion);
    const claims = claimsOf(reading);
    if (!claims.length) return [];
    const shown = productShownOf(reading);
    const facets = reading.v2?.offerCopy?.product;
    if (showsSiblingFeature({ productName: shown.name, model: shown.model, claims: claims.map((c) => c.claim), rotates: facets?.rotates ?? null, lensCount: facets?.lensCount ?? null }, product, siblings)) return [];
    const res = await decide(
      {
        product: { sku: product.sku, name: product.name, description: product.description },
        otherProducts: siblings.map((s) => ({ sku: s.sku, name: s.name, description: s.description })),
        ad: { productShown: shown.name, productModel: shown.model, claims: claims.slice(0, 15).map((c) => c.claim), text: clip(ad.body, 800) },
      },
      SAME_PRODUCT,
    );
    // 0.7, not 0.5: a borderline match turned out to be the rotating sibling (checked 2026-09-28).
    return res.answers.sameProduct.noul >= 0.7 ? claims : [];
  });
  return matched.flatMap((r) => (r.ok ? r.value : []));
}

// ─── composing the facts (pure) ──────────────────────────────────────────────────────────

export type FactsProduct = ProductText & { sku: string; kind: string; salePriceGel: number; freeDelivery: boolean };
export type FactsOffer = { name: string; priceGel: number; freeDelivery: boolean; contains: string[] };

const PAY_FACT: Record<Exclude<OwnerTerms["payOnDelivery"], "unconfirmed">, string> = {
  yes_nationwide: "Customers pay the courier in cash on delivery, anywhere in Georgia (no prepayment).",
  tbilisi_only: "Pay on delivery in Tbilisi only; outside Tbilisi the order is paid before it ships.",
  no: "No pay on delivery: orders are paid before they ship.",
};
const INSTALL_FACT: Record<Exclude<OwnerTerms["installation"], "unconfirmed">, string> = {
  free: "Installation is free.",
  paid: "Installation is available for a fee.",
  diy_only: "No installation service: the customer mounts it themselves.",
};

/** Everything but the model/DB work: turns rows + confirmations into OfferFacts. Exported for tests. */
export function composeOfferFacts(args: {
  product: FactsProduct;
  offers: FactsOffer[];
  siblings: SiblingInput[];
  ownAdClaims: { claim: string; category: string | null }[];
  terms: OwnerTerms;
  priceSource: OfferFacts["priceSource"];
  /** For a bundle: the text of its component items, whose features are this product's too. */
  componentText?: string;
}): OfferFacts {
  const { product, offers, terms } = args;
  const notTrue = notTrueFor(product, args.siblings, args.componentText);
  const blocked = SIBLING_FEATURES.filter((f) => f.blocksClaims && notTrue.some((line) => line.startsWith(f.label))).map((f) => f.re);

  const facts: OfferFacts["facts"] = [];
  const add = (fact: string, source: OfferFacts["facts"][number]["source"]) => {
    const text = fact.trim();
    if (text && facts.length < 30 && !facts.some((f) => f.fact.toLowerCase() === text.toLowerCase())) facts.push({ fact: text, source });
  };
  for (const sentence of (product.description ?? "").split(/(?<=[.!?])\s+|\n+/)) add(sentence, "product_description");
  add(`Price: ${product.salePriceGel} ₾ for the ${product.name}.`, "catalog_price");
  if (product.kind === "bundle" && product.freeDelivery) add("Delivery is free with this offer.", "offer_bundle");
  for (const o of offers) {
    add(`Offer "${o.name}": ${o.contains.join(" + ")} for ${o.priceGel} ₾${o.freeDelivery ? ", delivery included free" : ""}.`, "offer_bundle");
  }
  if (terms.payOnDelivery !== "unconfirmed") add(PAY_FACT[terms.payOnDelivery], "owner_confirmed");
  if (terms.warrantyMonths !== "unconfirmed") {
    add(terms.warrantyMonths > 0 ? `${terms.warrantyMonths}-month warranty.` : "No warranty is offered.", "owner_confirmed");
  }
  if (terms.installation !== "unconfirmed") add(INSTALL_FACT[terms.installation], "owner_confirmed");
  for (const line of (terms.notes ?? "").split(/\n+/)) add(line, "owner_confirmed");
  for (const claim of featureClaims(args.ownAdClaims, blocked)) add(claim, "own_ad_claim");

  const needs: string[] = [];
  if (terms.payOnDelivery === "unconfirmed") needs.push("Pay on delivery (cash to the courier), especially outside Tbilisi via Westore — not confirmed yet.");
  if (terms.warrantyMonths === "unconfirmed") needs.push("Warranty length — not confirmed yet.");
  if (terms.installation === "unconfirmed") needs.push("Installation service (free, paid or none) — not confirmed yet.");
  // Our own solar ads turned out to be for the rotating PTZ model, so the fixed camera can end up with
  // little more than its one-line description. Say so, instead of letting writers fill the gap.
  const featureFacts = facts.filter((f) => f.source === "product_description" || f.source === "own_ad_claim" || f.source === "owner_confirmed").length;
  if (featureFacts < 4) {
    needs.push(
      "Camera specs beyond the catalog description (resolution, night vision, phone app, motion alerts, memory-card support) — add them to the product description or the advisor's notes before an ad may claim them.",
    );
  }

  return {
    sku: product.sku,
    name: product.name,
    nameKa: product.nameKa ?? null,
    priceGel: product.salePriceGel,
    priceSource: args.priceSource,
    freeDelivery: product.freeDelivery,
    offers: offers.slice(0, 6).map((o) => ({ name: o.name, priceGel: o.priceGel, contains: o.contains.slice(0, 8), freeDelivery: o.freeDelivery })),
    facts,
    notTrue,
    payOnDelivery: terms.payOnDelivery,
    warrantyMonths: typeof terms.warrantyMonths === "number" && terms.warrantyMonths > 0 ? terms.warrantyMonths : null,
    installation: terms.installation,
    needsOwnerConfirmation: needs.slice(0, 8),
  };
}

// ─── the contract functions ──────────────────────────────────────────────────────────────

export class UnknownProductError extends Error {
  constructor(sku: string) {
    super(`No product with SKU "${sku}".`);
    this.name = "UnknownProductError";
  }
}

/** Local and production databases can disagree on a price (250 vs 249): say which one this is. */
export function priceSource(): OfferFacts["priceSource"] {
  return process.env.NODE_ENV === "production" ? "prod_db" : "local_db";
}

const PRODUCT_SELECT = {
  id: true, sku: true, name: true, nameKa: true, category: true, description: true, salePriceGel: true, freeDelivery: true, kind: true,
  bundleComponents: { select: { quantity: true, product: { select: { id: true, sku: true, name: true, nameKa: true, category: true, description: true } } } },
} as const;

export async function buildOfferFacts(sku: string): Promise<OfferFacts> {
  const product = await prisma.product.findUnique({ where: { sku }, select: PRODUCT_SELECT });
  if (!product) throw new UnknownProductError(sku);
  const components = product.bundleComponents.map((c) => c.product);
  // For a bundle, facts come from its items too: the kit's camera IS the solar-4g.
  const mainItem = product.kind === "bundle" ? components[0] ?? null : null;
  const itemIds = product.kind === "bundle" ? components.map((c) => c.id) : [product.id];

  const [offers, siblings, terms] = await Promise.all([
    prisma.product.findMany({
      where: { kind: "bundle", isActive: true, archivedAt: null, id: { not: product.id }, bundleComponents: { some: { productId: { in: itemIds } } } },
      select: { name: true, nameKa: true, salePriceGel: true, freeDelivery: true, bundleComponents: { select: { quantity: true, product: { select: { name: true } } } } },
      orderBy: { salePriceGel: "asc" },
    }),
    // Inactive items stay in: the rotating solar-4g-ptz is off sale and is exactly the trap.
    prisma.product.findMany({
      where: { kind: "item", archivedAt: null, id: { notIn: itemIds } },
      select: { sku: true, name: true, nameKa: true, category: true, description: true },
    }),
    getOwnerTerms(),
  ]);
  const claimSubject = mainItem ?? product;
  const claims = await ownAdClaims(
    { sku: claimSubject.sku, name: claimSubject.name, description: claimSubject.description, category: claimSubject.category },
    siblings,
  );
  const componentText = components.map((c) => `${c.name} ${c.nameKa ?? ""} ${c.description ?? ""}`).join(" ");
  const facts = composeOfferFacts({
    product: {
      sku: product.sku,
      name: product.name,
      nameKa: product.nameKa,
      category: product.category ?? mainItem?.category ?? null,
      description: product.kind === "bundle" ? [product.description, ...product.bundleComponents.map((c) => `${c.quantity}× ${c.product.name}${c.product.description ? `: ${c.product.description}` : ""}`)].filter(Boolean).join("\n") : product.description,
      kind: product.kind,
      salePriceGel: Number(product.salePriceGel),
      freeDelivery: product.freeDelivery,
    },
    offers: offers.map((o) => ({
      name: o.nameKa ?? o.name,
      priceGel: Number(o.salePriceGel),
      freeDelivery: o.freeDelivery,
      contains: o.bundleComponents.map((c) => `${c.quantity}× ${c.product.name}`),
    })),
    siblings,
    ownAdClaims: claims,
    terms,
    priceSource: priceSource(),
    componentText,
  });
  return facts;
}

/**
 * OfferFacts of OUR product that competes in a competitor segment (solar_4g / sim_4g / solar_wifi →
 * our solar 4G camera, wifi_* → our Wi-Fi camera …). Active items only; null when we sell nothing there.
 */
export async function offerFactsForProductType(productType: string | null): Promise<OfferFacts | null> {
  const sku = await skuForProductType(productType);
  return sku ? buildOfferFacts(sku) : null;
}

export async function skuForProductType(productType: string | null): Promise<string | null> {
  const categories = productType ? CATEGORIES_BY_SEGMENT[productType] : undefined;
  if (!categories) return null;
  const items = await prisma.product.findMany({
    where: { kind: "item", isActive: true, archivedAt: null, category: { in: categories } },
    select: { sku: true, category: true, name: true, nameKa: true, description: true },
    orderBy: { sku: "asc" },
  });
  for (const category of categories) {
    const inCategory = items.filter((i) => i.category === category);
    const exact = inCategory.find((i) => productTypeOf(i) === productType);
    if (exact ?? inCategory[0]) return (exact ?? inCategory[0])!.sku;
  }
  return null;
}
