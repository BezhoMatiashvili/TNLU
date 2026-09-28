/** Display labels shared by server pages and client components (no server imports here). */

export const TIER_LABEL: Record<string, string> = {
  winner: "Winner",
  average: "Average",
  loser: "Loser",
  new: "Too new",
};

export const TIER_VARIANT: Record<string, "success" | "neutral" | "critical" | "accent"> = {
  winner: "success",
  average: "neutral",
  loser: "critical",
  new: "accent",
};

export const PRODUCT_LABEL: Record<string, string> = {
  solar_4g: "Solar 4G",
  solar_wifi: "Solar Wi-Fi",
  sim_4g: "4G / SIM",
  wifi_outdoor: "Wi-Fi outdoor",
  wifi_indoor: "Wi-Fi indoor",
  cctv_kit: "CCTV kit",
  dash_cam: "Dash cam",
  trail_cam: "Trail cam",
  hidden_mini: "Hidden / mini",
  doorbell: "Doorbell",
  other_camera: "Other camera",
  not_camera: "Not a camera",
};

export const FOCUS_LABEL: Record<string, string> = {
  camera_specialist: "Camera specialist",
  gadget_shop: "Gadget shop",
  electronics_retailer: "Electronics retailer",
  installer_service: "Installer",
  unrelated: "Unrelated",
};

export const PLATFORM_LABEL: Record<string, string> = {
  FACEBOOK: "Facebook",
  INSTAGRAM: "Instagram",
  MESSENGER: "Messenger",
  AUDIENCE_NETWORK: "Audience Network",
  WHATSAPP: "WhatsApp",
  THREADS: "Threads",
};

export const humanize = (key: string | null | undefined) => (key ? key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : "—");

/** `MAP[key]` when labelled, else the key made readable — for vocabularies that can grow. */
export const labelOf = (map: Record<string, string>, key: string | null | undefined) => (key ? (map[key] ?? humanize(key)) : "—");

// ─── Jev v2 vocabularies (taxonomy.ts) — every key has a label; labels.test.ts checks it ────

export const HOOK_DEVICE_LABEL: Record<string, string> = {
  caught_on_camera: "Caught on camera (incident footage)",
  problem_scene: "Problem scene",
  direct_question: "Question to the viewer",
  bold_claim: "Bold claim",
  price_or_deal: "Price or deal",
  seller_greeting: "Seller greeting / announcement",
  unboxing_reveal: "Unboxing reveal",
  product_hero: "Product hero shot",
  demo_in_action: "Demo in action",
  news_or_viral: "News or viral clip",
  testimonial: "Testimonial",
  text_headline: "Text headline",
  other: "Other",
};

export const ARCHETYPE_LABEL: Record<string, string> = {
  ugc_review: "UGC review",
  seller_talking_head: "Seller talking head",
  hands_demo_unboxing: "Hands demo / unboxing",
  problem_solution: "Problem → solution",
  caught_on_camera: "Caught on camera",
  before_after: "Before / after",
  comparison: "Comparison",
  testimonial_compilation: "Testimonial compilation",
  brand_promo_recut: "Re-cut brand promo",
  spec_slideshow: "Spec slideshow",
  static_poster: "Static poster",
  meme_or_humor: "Meme / humour",
  other: "Other",
};

export const ANGLE_LABEL: Record<string, string> = {
  theft_protection: "Theft protection",
  watch_loved_ones: "Watch loved ones",
  remote_property: "Remote property (dacha, village, farm)",
  autonomy_no_wifi_power: "No Wi-Fi / no power needed",
  smart_features: "Smart features",
  price_value: "Price / value",
  business_security: "Business security",
  gift: "Gift",
  evidence_recording: "Evidence recording",
  deterrence: "Deterrence (siren, light)",
  other: "Other",
};

export const DRIVER_LABEL: Record<string, string> = {
  fear_threat: "Fear of theft",
  peace_of_mind: "Peace of mind",
  control_visibility: "Control / see everything",
  care_for_family: "Care for family",
  savings: "Savings",
  pride_novelty: "Pride / novelty",
  curiosity: "Curiosity",
  convenience: "Convenience",
  other: "Other",
};

export const CHANNEL_LABEL: Record<string, string> = {
  messenger: "Messenger",
  whatsapp_or_viber: "WhatsApp / Viber",
  phone_call: "Phone call",
  website_or_landing: "Website / landing page",
  comments: "Comments",
  store_visit: "Store visit",
  mixed_unclear: "Mixed / unclear",
};

export const OBJECTION_LABEL: Record<string, string> = {
  price_value: "Price / value",
  trust_legitimacy: "Trust / scam fear",
  payment_cod_prepay: "Prepayment vs pay on delivery",
  warranty_returns: "Warranty / returns",
  no_wifi: "No Wi-Fi",
  no_power: "No electricity",
  data_plan_cost: "SIM / mobile data",
  installation: "Installation",
  app_setup_ease: "App / setup",
  storage_card: "Memory card / storage",
  weather_durability: "Weather / durability",
  night_or_range_performance: "Night vision / image quality",
  device_theft: "Camera theft / vandalism",
  delivery_speed_coverage: "Delivery time / area",
  other: "Other",
};

export const USE_CASE_LABEL: Record<string, string> = {
  dacha_country_house: "Dacha / country house",
  village_house: "Village house",
  private_house_yard: "Private house / yard",
  city_apartment: "City apartment",
  farm_livestock: "Farm / livestock",
  vineyard_or_field: "Vineyard / field",
  construction_site: "Construction site",
  shop_or_office: "Shop / office",
  warehouse_or_garage: "Warehouse / garage",
  parking_or_car: "Parking / car",
  elderly_parents: "Elderly parents",
  kids: "Kids",
  pets: "Pets",
  vacation_absence: "Away from home",
  other: "Other",
};

export const OUTCOME_LABEL: Record<string, string> = {
  inquiry: "Inquiry only",
  probable: "Probable order",
  confirmed_order: "Confirmed order",
  no_interest: "No interest",
};

export type EvidenceGrade = "anecdotal" | "weak" | "moderate" | "strong";

export const GRADE_LABEL: Record<EvidenceGrade, string> = {
  strong: "Strong",
  moderate: "Moderate",
  weak: "Weak",
  anecdotal: "Anecdotal",
};

export const GRADE_VARIANT: Record<EvidenceGrade, "success" | "accent" | "neutral" | "warning"> = {
  strong: "success",
  moderate: "accent",
  weak: "neutral",
  anecdotal: "warning",
};

// ─── Product segments ─────────────────────────────────────────────────────────────────────

/**
 * Competitor segments are compared inside a product FAMILY (taxonomy §5.3.5): per-type groups are
 * too small to count anything, and within a family the ads compete for the same buyer. Prices are
 * the exception — they are only ever compared within one product type.
 */
export const SEGMENT_FAMILIES = {
  autonomous_outdoor: { label: "Autonomous outdoor (solar / 4G / trail)", types: ["solar_4g", "sim_4g", "solar_wifi", "trail_cam"] },
  wifi: { label: "Wi-Fi cameras", types: ["wifi_outdoor", "wifi_indoor"] },
  car: { label: "Car / dash cams", types: ["dash_cam"] },
  kits: { label: "CCTV kits", types: ["cctv_kit"] },
  all: { label: "All cameras", types: null },
} as const satisfies Record<string, { label: string; types: readonly string[] | null }>;

export type SegmentFamily = keyof typeof SEGMENT_FAMILIES;

export type Segment = {
  /** What was asked for: a family key, a product type, or "all". */
  key: string;
  label: string;
  family: SegmentFamily | null;
  /** Product types compared; null = every camera type. */
  types: string[] | null;
  /** The single product type asked for, when one was (prices are compared on it). */
  focusType: string | null;
};

const CAMERA_TYPES = Object.keys(PRODUCT_LABEL).filter((t) => t !== "not_camera");

export function isSegmentFamily(key: string): key is SegmentFamily {
  return Object.hasOwn(SEGMENT_FAMILIES, key);
}

/** Resolves a family key, a product type or nothing into the product types to compare. */
export function resolveSegment(key: string | null | undefined): Segment {
  if (key && key !== "all" && isSegmentFamily(key)) {
    const f = SEGMENT_FAMILIES[key];
    return { key, label: f.label, family: key, types: f.types ? [...f.types] : null, focusType: null };
  }
  if (key && CAMERA_TYPES.includes(key)) {
    const family = (Object.keys(SEGMENT_FAMILIES) as SegmentFamily[]).find((f) => (SEGMENT_FAMILIES[f].types as readonly string[] | null)?.includes(key));
    if (family) {
      const types = [...(SEGMENT_FAMILIES[family].types as readonly string[])];
      const label = types.length > 1 ? `${PRODUCT_LABEL[key]} · compared within ${SEGMENT_FAMILIES[family].label}` : PRODUCT_LABEL[key]!;
      return { key, label, family, types, focusType: key };
    }
    return { key, label: PRODUCT_LABEL[key]!, family: null, types: [key], focusType: key };
  }
  return { key: "all", label: SEGMENT_FAMILIES.all.label, family: "all", types: null, focusType: null };
}

/** Does an ad / chat of `productType` belong to the segment? Unknown types only count toward "all". */
export function inSegment(segment: Segment, productType: string | null | undefined): boolean {
  if (productType === "not_camera") return false;
  return segment.types === null || (productType != null && segment.types.includes(productType));
}
