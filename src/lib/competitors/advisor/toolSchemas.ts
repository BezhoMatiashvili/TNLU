import { z } from "zod";
import { HOOK_DEVICE, JEV_CREATIVE, JEV_MESSAGE, JEV_OFFER, PRODUCT_TYPE_V2 } from "@/lib/competitors/taxonomy";
import { SEGMENT_FAMILIES } from "@/lib/competitors/labels";

/**
 * The advisor's tool inputs: zod schemas (→ JSON Schema via toToolSchema for the model, and the
 * validator for its arguments). Pure, so argument handling is unit-tested. Enums come from the
 * taxonomy itself, so a filter can only name a value the judgements can actually hold.
 */

const keys = <T extends Record<string, unknown>>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];

/**
 * Every enum filter also accepts "any" = no filter. GPT fills every optional property of a tool
 * (strict function calling), and without an explicit "any" it picked "other" — a real value that
 * matched nothing. normalizeArgs() drops "any".
 */
export const ANY = "any";
const withAny = <T extends readonly string[]>(values: T) => [ANY, ...values] as [string, ...string[]];

export const PRODUCT_TYPES = [...keys(PRODUCT_TYPE_V2.criteria), ...keys(SEGMENT_FAMILIES)] as [string, ...string[]];
const productType = z
  .enum(withAny(PRODUCT_TYPES))
  .describe("A product type (solar_4g, sim_4g, solar_wifi, wifi_outdoor, wifi_indoor, dash_cam…) or a family (autonomous_outdoor, wifi, car, kits, all). A type is compared within its family.");

export const SearchAdsArgs = z.object({
  productType: productType.optional(),
  source: z.enum(withAny(["ad_library", "own"])).optional().describe("ad_library = competitors; own = TNLU's own ads (with real spend); any = both."),
  tier: z.enum(withAny(["winner", "average", "loser", "new"])).optional().describe("Performance tier (competitors by behaviour: kept running, duplicated; own ads by real cost per conversation); any = all tiers."),
  hookDevice: z.enum(withAny(keys(HOOK_DEVICE.criteria))).optional().describe("How the ad opens (Jev); any = no filter. Use a filter only when you need it."),
  archetype: z.enum(withAny(keys(JEV_CREATIVE.creativeArchetype.criteria))).optional().describe("Creative archetype (Jev); any = no filter."),
  angle: z.enum(withAny(keys(JEV_MESSAGE.primaryAngle.criteria))).optional().describe("Main reason to buy (Jev); any = no filter."),
  channel: z.enum(withAny(keys(JEV_OFFER.conversionChannel.criteria))).optional().describe("Where the ad sends people to buy (Jev); any = no filter."),
  text: z.string().max(200).optional().describe("Words to find in the ad text, headline, summaries or transcripts (Georgian or English)."),
  advertiser: z.string().max(120).optional().describe("Part of an advertiser's page name."),
  limit: z.number().optional().describe("How many ads to return (1-12, default 8)."),
});

export const GetAdArgs = z.object({
  id: z.string().min(1).max(80).describe("The ad's id (uuid) from a tool result, or its adArchiveId."),
});

export const SegmentArgs = z.object({ productType: productType.optional() });
export const StatsArgs = z.object({
  productType: productType.optional(),
  source: z.enum(withAny(["ad_library", "own"])).optional().describe("ad_library = competitor winners vs the rest (default); own = our ads by real cost."),
});
export const ProfileArgs = z.object({ advertiser: z.string().min(1).max(120).describe("The advertiser's page name (or part of it), or its page id.") });
export const OfferFactsArgs = z.object({ sku: z.string().min(1).max(80).describe("Our product's SKU (see list_products).") });
export const CheckCopyArgs = z.object({
  productSku: z.string().min(1).max(80).describe("Which of our products the copy is for."),
  primaryText: z.string().min(1).max(3_000).describe("The Georgian primary text (or a hook line) to check."),
  headline: z.string().max(200).optional().describe("Georgian headline."),
  script: z.string().max(3_000).optional().describe("Video script / voice-over lines, if any."),
});
export const NoArgs = z.object({});

export const TOOL_ARGS = {
  list_products: NoArgs,
  market_overview: SegmentArgs,
  search_ads: SearchAdsArgs,
  get_ad: GetAdArgs,
  winning_patterns: StatsArgs,
  own_ad_performance: SegmentArgs,
  customer_voice: SegmentArgs,
  competitor_profile: ProfileArgs,
  latest_report: NoArgs,
  offer_facts: OfferFactsArgs,
  check_copy: CheckCopyArgs,
} as const;
export type ToolName = keyof typeof TOOL_ARGS;
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOL_ARGS)[N]>;

export const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOL_ARGS, name);

/**
 * Models fill unused filters with "" or null (GPT sends `text: ""`); both mean "not given". Numbers
 * may arrive as strings. Only the top level is normalised — every tool input is flat.
 */
export function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    if (typeof v === "string") {
      const t = v.trim();
      if (!t || t === ANY) continue;
      out[k] = k === "limit" && /^\d+$/.test(t) ? Number(t) : t;
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** Arguments JSON → typed input, or a message the model can act on (never an exception). */
export function parseToolArgs<N extends ToolName>(name: N, json: string): { ok: true; args: ToolArgs<N> } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = json.trim() ? JSON.parse(json) : {};
  } catch {
    return { ok: false, error: `The arguments for ${name} were not valid JSON.` };
  }
  const parsed = TOOL_ARGS[name].safeParse(normalizeArgs(raw));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    return { ok: false, error: `Invalid arguments for ${name} — ${issues}. Fix them and call again.` };
  }
  return { ok: true, args: parsed.data as ToolArgs<N> };
}

/** 1–12, default 8: the model cannot ask for a result bigger than it can read. */
export function clampLimit(limit: number | undefined, fallback = 8, max = 12): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(max, Math.max(1, Math.round(limit)));
}
