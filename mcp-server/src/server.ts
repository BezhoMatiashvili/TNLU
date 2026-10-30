import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as reads from "./reads.js";
import * as writes from "./writes.js";
import * as delivery from "./delivery.js";
import * as competitors from "./competitors.js";
import * as ops from "./ops.js";
import { registerOpsTools } from "./opsTools.js";
import { TOOL_ARGS, type ToolName } from "../../src/lib/competitors/advisor/toolSchemas";
import { TOOL_DEFINITIONS } from "../../src/lib/competitors/advisor/tools";

const server = new McpServer(
  { name: "tnlu-ads-mcp", version: "0.1.0" },
  {
    instructions:
      "Ads write tools only preview unless called with confirm:true — a result with applied:false changed " +
      "nothing on Meta. Only tell the owner something was paused or changed when the result says " +
      "applied:true, and for ad on/off state check verified/liveAfter (or get_delivery_status), never the " +
      "list_* tools, which read a DB mirror that lags behind writes. Pausing a campaign stops its delivery " +
      "but leaves its ads switched ON in Ads Manager; to turn ads off, use pause_all_ads or pause_ad. " +
      "Shop tools that delete, receive goods, switch the bot for everyone or send an order to Westore also " +
      "preview first; show the owner the preview and call again with confirm:true only after they approve. " +
      "An order exists at Westore only when send_order_to_westore says applied:true.",
  },
);

// Read once at startup so tool descriptions can't drift from the actual
// enforced scope (src/lib/meta/scopeGuard.ts reads the same env var at call
// time) — hardcoding this account ID in description text was exactly what
// went stale the last time the writable account changed.
const DEDICATED_ACCOUNT_ID = process.env.META_DEDICATED_AD_ACCOUNT_ID ?? "(META_DEDICATED_AD_ACCOUNT_ID not set)";

function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const PREVIEW_NOTE = "PREVIEW ONLY — nothing was changed on Meta. Call this tool again with confirm:true to apply it.";

/**
 * A preview and a real write both come back as plain JSON, and a model reading a preview has
 * reported it to the owner as done. `applied` leads every write result so the two can't blur.
 */
function writeResult(data: unknown, extra: Record<string, unknown> = {}) {
  const status = (data as { status?: string } | null)?.status;
  if (status === "preview") return textResult({ applied: false, note: PREVIEW_NOTE, ...(data as object) });
  if (status === "success") return textResult({ applied: true, ...(data as object), ...extra });
  return textResult(data);
}

/**
 * After a confirmed status write, re-read the object from Meta so the result proves the change
 * landed instead of trusting Meta's bare {success:true}.
 */
async function verifyStatus(data: unknown, objectId: string, expected: "PAUSED" | "ACTIVE") {
  if ((data as { status?: string } | null)?.status !== "success") return {};
  try {
    const live = await delivery.readLiveStatus(objectId);
    return { verified: live.status === expected, liveAfter: { status: live.status, effectiveStatus: live.effective_status } };
  } catch (err) {
    return { verified: false, liveAfter: { error: err instanceof Error ? err.message : String(err) } };
  }
}

const CAMPAIGN_PAUSE_NOTE =
  "The campaign is off, so nothing in it delivers — but its ad sets and ads keep their own status ACTIVE, " +
  "so Ads Manager still shows their toggles ON (delivery: \"Campaign off\"). If the owner asked for the " +
  "ads to be off, also run pause_all_ads (or pause_ad).";

// The list_* ad tools read the DB mirror, not Meta.
const MIRROR_NOTE =
  "Reads the synced DB mirror, not Meta live: it lags behind any write until the next ads sync, and status " +
  "is each object's own on/off switch, not whether it delivers (an ad in a paused campaign still says " +
  "ACTIVE). For what is actually on right now, use get_delivery_status.";

// --- Read tools: query the local Postgres DB directly, no Meta API call and
// no dependency on the dashboard process being up. ---

server.registerTool(
  "list_campaigns",
  {
    description:
      `List all ad campaigns synced into the local database, across every synced ad account. The writable ` +
      `account is ${DEDICATED_ACCOUNT_ID} — any other account shown here is read-only display only. ` +
      `Optionally filter by adAccountId. ${MIRROR_NOTE}`,
    inputSchema: { adAccountId: z.string().optional() },
  },
  async ({ adAccountId }) => {
    try {
      return textResult(await reads.listCampaigns({ adAccountId }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_ad_performance",
  {
    description:
      "Get ad spend/impressions/clicks/leads performance from the local database (ad_insight_daily), " +
      "optionally filtered by campaignId, over a trailing window in days (default 30).",
    inputSchema: { campaignId: z.string().optional(), days: z.number().int().positive().optional() },
  },
  async ({ campaignId, days }) => {
    try {
      return textResult(await reads.getAdPerformance({ campaignId, days }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_ad_demographics",
  {
    description:
      "Get Meta's own aggregate ad performance broken down by age bracket, gender, and platform " +
      "(Facebook vs Instagram) from the local database (ad_insight_demographic) — real served-impression " +
      "data, not an inference. Grouped by bucket, sorted by spend, optionally filtered by campaignId, " +
      "over a trailing window in days (default 30).",
    inputSchema: { campaignId: z.string().optional(), days: z.number().int().positive().optional() },
  },
  async ({ campaignId, days }) => {
    try {
      return textResult(await reads.getAdDemographics({ campaignId, days }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_conversations",
  {
    description:
      "List Messenger conversations synced from the TNLU Security Facebook Page, most recently updated first. " +
      "Includes the offline analysis outcomeTier/product when one exists.",
    inputSchema: { limit: z.number().int().positive().optional() },
  },
  async ({ limit }) => {
    try {
      return textResult(await reads.listConversations({ limit }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_conversation",
  {
    description:
      "Get every message in one Messenger conversation, given its conversationId (see list_conversations). " +
      "Includes the offline LLM analysis (outcome, product, objections) when one exists.",
    inputSchema: { conversationId: z.string() },
  },
  async ({ conversationId }) => {
    try {
      return textResult(await reads.getConversation(conversationId));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_leads",
  {
    description: "List Leads Center submissions synced from the Facebook Page's lead-gen forms, most recent first.",
    inputSchema: {
      hasContactInfo: z.boolean().optional(),
      limit: z.number().int().positive().optional(),
    },
  },
  async ({ hasContactInfo, limit }) => {
    try {
      return textResult(await reads.listLeads({ hasContactInfo, limit }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_page_stats",
  {
    description: "Get the TNLU Security Facebook Page's identity and latest follower/fan-count snapshot.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await reads.getPageStats());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_sync_status",
  {
    description:
      "Get the most recent sync run per data type (page/ads/leads/conversations/comments) — use this to check how " +
      "fresh the data behind the other read tools is.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await reads.getSyncStatus());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_db_schema",
  {
    description:
      "Catalog of every Postgres table this MCP can read, grouped by module (page, ads, leads, " +
      "conversations, sales, purchasing, ops). Use this first when the question is not covered by a " +
      "dedicated tool, then query_table.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(reads.listDbSchema());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "query_table",
  {
    description:
      "Read rows from any table in the local TNLU database. table is the Postgres name from " +
      "list_db_schema (e.g. conversation_analysis, purchase_order, comment). where is a Prisma-style " +
      "filter object. Caps at 200 rows; bulky JSON (rawJson, rawVerdict, image bytes) is omitted " +
      "unless includeBulkyJson is true. Prefer dedicated tools when one exists.",
    inputSchema: {
      table: z.enum(reads.TABLE_NAMES as [string, ...string[]]),
      where: z.record(z.string(), z.unknown()).optional(),
      take: z.number().int().positive().optional(),
      skip: z.number().int().nonnegative().optional(),
      orderBy: z.string().optional(),
      order: z.enum(["asc", "desc"]).optional(),
      includeBulkyJson: z.boolean().optional(),
    },
  },
  async (args) => {
    try {
      return textResult(await reads.queryTable(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "summarize_conversations",
  {
    description:
      "Aggregate the offline LLM analysis of every Messenger conversation: counts by outcomeTier " +
      "(confirmed_order / probable / inquiry / no_interest), products asked for, objections, and " +
      "unmet needs. This is the tool for 'analyze my conversations' — it reads conversation_analysis, " +
      "not raw transcripts. confirmed_order is a chat commitment (cash-on-delivery), not collected cash.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await reads.summarizeConversations());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_conversation_analyses",
  {
    description:
      "List per-conversation LLM verdicts (outcome, product, price, objections, evidence quote). " +
      "Filter by outcomeTier or productModel substring.",
    inputSchema: {
      outcomeTier: z.enum(["confirmed_order", "probable", "inquiry", "no_interest"]).optional(),
      productModel: z.string().optional(),
      limit: z.number().int().positive().optional(),
    },
  },
  async (args) => {
    try {
      return textResult(await reads.listConversationAnalyses(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "search_messages",
  {
    description: "Search Messenger message text (case-insensitive substring) across every conversation.",
    inputSchema: { q: z.string(), limit: z.number().int().positive().optional() },
  },
  async ({ q, limit }) => {
    try {
      return textResult(await reads.searchMessages({ q, limit }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_comments",
  {
    description: "List Facebook/Instagram Page post comments (a different surface from Messenger).",
    inputSchema: { postId: z.string().optional(), limit: z.number().int().positive().optional() },
  },
  async (args) => {
    try {
      return textResult(await reads.listComments(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_ad_accounts",
  {
    description: "List synced Meta ad accounts. Only the dedicated TNLU account is writable.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await reads.listAdAccounts());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_ad_sets",
  {
    description: `List ad sets (up to limit, default 500), optionally filtered to one campaignId. ${MIRROR_NOTE}`,
    inputSchema: { campaignId: z.string().optional(), limit: z.number().int().positive().optional() },
  },
  async (args) => {
    try {
      return textResult(await reads.listAdSets({ ...args, limit: args.limit ?? 500 }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_ads",
  {
    description: `List individual ads (up to limit, default 500), optionally filtered by campaignId or adsetId. ${MIRROR_NOTE}`,
    inputSchema: {
      campaignId: z.string().optional(),
      adsetId: z.string().optional(),
      limit: z.number().int().positive().optional(),
    },
  },
  async (args) => {
    try {
      return textResult(await reads.listAds({ ...args, limit: args.limit ?? 500 }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_posts",
  {
    description: "List Facebook Page posts that an ad creative promotes.",
    inputSchema: { limit: z.number().int().positive().optional() },
  },
  async (args) => {
    try {
      return textResult(await reads.listPosts(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_page_insights",
  {
    description: "Page Graph API metrics from page_insight_daily over a trailing window (default 30 days).",
    inputSchema: { days: z.number().int().positive().optional() },
  },
  async ({ days }) => {
    try {
      return textResult(await reads.getPageInsights({ days }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

// --- Write tools: proxy to the dashboard's /api/ads/* routes (never a direct
// Meta call from this process). Every one defaults confirm to false, which
// only previews — no write reaches Meta and no kill-switch is required.
// confirm:true requires the dashboard's ADS_WRITE_ENABLED env var AND its
// app_setting.ads_write_enabled DB toggle to both be true, or the call is
// rejected. Every attempt targeting an ad account other than the dedicated
// TNLU account (DEDICATED_ACCOUNT_ID, above) is rejected before anything else runs. ---

server.registerTool(
  "create_campaign",
  {
    description:
      `Create a new ad campaign in the dedicated TNLU ad account (${DEDICATED_ACCOUNT_ID} only). Always created ` +
      "PAUSED — use resume_campaign as a separate step to launch it. specialAdCategories is required (pass [] " +
      "for None once confirmed appropriate). confirm defaults to false (preview only, nothing created).",
    inputSchema: {
      adAccountId: z.string(),
      name: z.string(),
      objective: z.string(),
      specialAdCategories: z.array(z.string()),
      confirm: z.boolean().optional(),
    },
  },
  async (args) => {
    try {
      return writeResult(await writes.createCampaignTool({ ...args, confirm: args.confirm ?? false }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "pause_campaign",
  {
    description:
      `Pause an ad campaign. Restricted to the dedicated TNLU ad account (${DEDICATED_ACCOUNT_ID}) — any other ` +
      "adAccountId is rejected. confirm defaults to false (preview only, nothing changed). This stops delivery " +
      "but does NOT switch off the campaign's ads: they keep status ACTIVE and still show ON in Ads Manager. " +
      "When the owner asks to turn ads off / deactivate ads, use pause_all_ads (or pause_ad) instead.",
    inputSchema: { campaignId: z.string(), adAccountId: z.string(), confirm: z.boolean().optional() },
  },
  async ({ campaignId, adAccountId, confirm }) => {
    try {
      const result = await writes.pauseCampaignTool(campaignId, adAccountId, confirm ?? false);
      return writeResult(result, { ...(await verifyStatus(result, campaignId, "PAUSED")), note: CAMPAIGN_PAUSE_NOTE });
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "resume_campaign",
  {
    description:
      "Resume (activate) an ad campaign. WARNING: if it has a funded active ad set, this can start real ad " +
      "spend within seconds — there is no way to make this a no-op. Restricted to the dedicated TNLU ad " +
      "account. confirm defaults to false (preview only, no risk); only pass confirm:true after the account " +
      "owner has explicitly approved resuming this specific campaign.",
    inputSchema: { campaignId: z.string(), adAccountId: z.string(), confirm: z.boolean().optional() },
  },
  async ({ campaignId, adAccountId, confirm }) => {
    try {
      const result = await writes.resumeCampaignTool(campaignId, adAccountId, confirm ?? false);
      return writeResult(result, await verifyStatus(result, campaignId, "ACTIVE"));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "update_budget",
  {
    description:
      "Update a campaign's daily budget, in minor currency units (e.g. cents/tetri). Restricted to the " +
      "dedicated TNLU ad account. confirm defaults to false (preview only, nothing changed).",
    inputSchema: {
      campaignId: z.string(),
      adAccountId: z.string(),
      dailyBudget: z.number().positive(),
      confirm: z.boolean().optional(),
    },
  },
  async ({ campaignId, adAccountId, dailyBudget, confirm }) => {
    try {
      return writeResult(await writes.updateBudgetTool(campaignId, adAccountId, dailyBudget, confirm ?? false));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "inspect_ad",
  {
    description:
      "Live read (direct Meta call, not the local DB) of one ad's actual creative: its video/link " +
      "attachment and current body copy. Use this before duplicate_ad to see exactly what will carry " +
      "over and what the current text says. adId comes from list_ads.",
    inputSchema: { adId: z.string() },
  },
  async ({ adId }) => {
    try {
      return textResult(await writes.inspectAdTool(adId));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "duplicate_ad",
  {
    description:
      `Create a new ad by duplicating an existing one's creative — this is the ad/creative creation ` +
      "(video attachment + description text) this MCP previously could not do; create_campaign only " +
      "makes an empty container. Reads sourceAdId's creative, builds a new creative that's identical " +
      "except bodyText replaces the ad copy (the video or link attachment carries over automatically), " +
      "then creates a new ad in adsetId (defaults to the source ad's own ad set) pointing at it. The new " +
      `ad is always created PAUSED. Restricted to the dedicated TNLU ad account (${DEDICATED_ACCOUNT_ID}). ` +
      "confirm defaults to false (preview only — shows the exact creative/ad payloads that would be " +
      "created, nothing is created on Meta).",
    inputSchema: {
      adAccountId: z.string(),
      sourceAdId: z.string(),
      name: z.string(),
      bodyText: z.string(),
      adsetId: z.string().optional(),
      confirm: z.boolean().optional(),
    },
  },
  async (args) => {
    try {
      return writeResult(await writes.duplicateAdTool({ ...args, confirm: args.confirm ?? false }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "pause_ad",
  {
    description:
      `Pause one ad directly, without touching its campaign or ad set (other ads sharing that budget keep ` +
      "running). The natural follow-up to duplicate_ad: once the new ad is live, pause the stale one it " +
      `replaced. Restricted to the dedicated TNLU ad account (${DEDICATED_ACCOUNT_ID}). confirm defaults to ` +
      "false (preview only, nothing changed).",
    inputSchema: { adId: z.string(), adAccountId: z.string(), confirm: z.boolean().optional() },
  },
  async ({ adId, adAccountId, confirm }) => {
    try {
      const result = await writes.pauseAdTool(adId, adAccountId, confirm ?? false);
      return writeResult(result, await verifyStatus(result, adId, "PAUSED"));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "pause_all_ads",
  {
    description:
      "Switch OFF every ad in the dedicated TNLU ad account whose own status is ACTIVE — use this for \"pause / " +
      "deactivate / turn off all (active) ads\". Picks targets live from Meta, including ads that are not " +
      "delivering only because their campaign is paused (Ads Manager still shows those ON). Each ad goes " +
      "through the same gated, audited path as pause_ad. Campaigns and ad sets are left as they are. " +
      "confirm defaults to false (preview only: lists what would be paused, nothing changed). With confirm:true " +
      "the result re-reads Meta afterwards: only report success to the owner when verified is true; if status " +
      "is \"incomplete\", say how many are still on and why (call again to finish a run that ran out of time); " +
      "if \"unverified\", pausedNow ads were switched off but the re-check failed — call get_delivery_status " +
      "before reporting.",
    inputSchema: { confirm: z.boolean().optional() },
  },
  async ({ confirm }) => {
    try {
      return textResult(await delivery.pauseAllAds(confirm ?? false));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_delivery_status",
  {
    description:
      "Live read from Meta (not the DB mirror) of what is actually on in the dedicated TNLU ad account: every " +
      "campaign, ad set and ad counted by status (its own on/off switch — what Ads Manager's toggle shows) and " +
      "effective_status (whether it can deliver, e.g. CAMPAIGN_PAUSED), plus which ads are delivering now and " +
      "which are switched on but held back by a paused parent. Use it to answer \"is anything running?\" and to " +
      "check the result of any pause or resume before reporting it.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await delivery.getDeliveryStatus());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "resume_ad",
  {
    description:
      "Activate one ad directly. duplicate_ad always creates its new ad PAUSED — when the ad set and " +
      "campaign around it are already live, this is the step that makes it start delivering. WARNING: if " +
      "the ad set has a funded active budget, this can start real ad spend within seconds — same caveat as " +
      `resume_campaign. Restricted to the dedicated TNLU ad account (${DEDICATED_ACCOUNT_ID}). confirm ` +
      "defaults to false (preview only, no risk); only pass confirm:true after the account owner has " +
      "explicitly approved activating this specific ad.",
    inputSchema: { adId: z.string(), adAccountId: z.string(), confirm: z.boolean().optional() },
  },
  async ({ adId, adAccountId, confirm }) => {
    try {
      const result = await writes.resumeAdTool(adId, adAccountId, confirm ?? false);
      return writeResult(result, await verifyStatus(result, adId, "ACTIVE"));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "update_lifetime_budget",
  {
    description:
      "Update a campaign's lifetime budget, in minor currency units (e.g. cents/tetri) — for campaigns " +
      "configured with a lifetime budget instead of a daily one (a campaign has exactly one of the two, " +
      "never both). Restricted to the dedicated TNLU ad account. confirm defaults to false (preview only, " +
      "nothing changed).",
    inputSchema: {
      campaignId: z.string(),
      adAccountId: z.string(),
      lifetimeBudget: z.number().positive(),
      confirm: z.boolean().optional(),
    },
  },
  async ({ campaignId, adAccountId, lifetimeBudget, confirm }) => {
    try {
      return writeResult(
        await writes.updateLifetimeBudgetTool(campaignId, adAccountId, lifetimeBudget, confirm ?? false),
      );
    } catch (err) {
      return errorResult(err);
    }
  },
);

// --- Sales & stock tools: the operational side of the business, as opposed to the
// ads side above. Reads hit the local DB directly; the two writes go through the
// dashboard so the stock ledger keeps a single writer. ---

server.registerTool(
  "list_orders",
  {
    description:
      "List customer orders recorded by the bot or the dashboard, newest first. Optionally filter by " +
      "status: pending (customer committed, awaiting delivery), delivered (courier collected the cash), " +
      "cancelled, or lost (the customer committed but the product was out of stock — no stock was " +
      "reserved and no money is owed; these are the restock leads, with the customer's phone number). " +
      "Cash on delivery — 'delivered' is the only status that means money was collected.",
    inputSchema: {
      status: z.enum(["pending", "delivered", "cancelled", "lost"]).optional(),
      limit: z.number().int().positive().optional(),
    },
  },
  async ({ status, limit }) => {
    try {
      return textResult(await reads.listOrders({ status, limit }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_stock",
  {
    description:
      "Current stock level and sale price for every product in the catalog. A negative stockQty " +
      "(oversold: true) means more has been promised to customers than is physically held. Rows with " +
      "kind \"offer\" are bundles (e.g. camera + memory card): their stockQty is how many complete sets " +
      "the items they include can make, and they cannot be adjusted directly — adjust their items.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await reads.getStock());
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_stock_movements",
  {
    description:
      "The stock ledger: every change to stock with its reason (sale, cancel_restore, purchase, " +
      "adjustment, initial_count), who caused it, and the resulting balance. Use this to answer " +
      "'why is the count what it is'. Optionally filter to one sku.",
    inputSchema: { sku: z.string().optional(), limit: z.number().int().positive().optional() },
  },
  async ({ sku, limit }) => {
    try {
      return textResult(await reads.getStockMovements({ sku, limit }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_sales_summary",
  {
    description:
      "Units and value sold over a trailing window (default 30 days), broken down by product. " +
      "Only pending and delivered orders count as sold, matching which statuses hold stock. " +
      "Cancelled and lost orders are excluded; lost demand (customers who committed to an " +
      "out-of-stock product) is reported separately as ordersLost / valueLostGel / lostByProduct.",
    inputSchema: { days: z.number().int().positive().optional() },
  },
  async ({ days }) => {
    try {
      return textResult(await reads.getSalesSummary({ days }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_restock_plan",
  {
    description:
      "When to place the next China order and how many, per product, so a new batch lands before the shelf " +
      "empties. Nothing is a fixed rule: the sales pace is read live as new chats/day × share of chats that buy. " +
      "Chats come from recent days (recent count most) or, if higher, from the last few days' ad spend × chats " +
      "per $ learned from history. The buying share is history nudged by recent in-stock results. signals " +
      "explains both; quote them when advising. Per line: order suggestedQty by orderBy (today when status is " +
      "order_now/stockout_risk), sellable around arrivesAround, costing cashNeededGel. reorderPoint is today's " +
      "trigger (shelf + on the way) and moves with demand; paceLow/HighPerMonth is the likely range. " +
      "stockout_risk means even an order today lands after the shelf empties (unavoidableGapDays): suggest " +
      "ordering now and slowing ads. supportedAdSpendUsdPerDay is the most daily ad spend the current stock " +
      "carries until a new order could land. launch (present while ads are off) is what to order the day ads " +
      "go back on at the usual spend. offers[].restockReserveGel is what each offer sale must put back for the " +
      "next batch; grossMarginGel still has to pay delivery (5.50–13₾), ads and storage before it is profit. " +
      "For 'what if I spend $X a day on ads?' pass adSpendUsdPerDay (or chatsPerDay). Nothing is saved.",
    inputSchema: {
      sku: z.string().optional(),
      adSpendUsdPerDay: z.number().min(0).max(1000).optional(),
      chatsPerDay: z.number().min(0).max(10_000).optional(),
    },
  },
  async ({ sku, adSpendUsdPerDay, chatsPerDay }) => {
    try {
      return textResult(await reads.getRestockPlanTool({ sku, adSpendUsdPerDay, chatsPerDay }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_suppliers",
  {
    description: "List purchasing suppliers (China vendors), including how many purchase orders each has.",
    inputSchema: { activeOnly: z.boolean().optional() },
  },
  async ({ activeOnly }) => {
    try {
      return textResult(await reads.listSuppliersTool({ activeOnly }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "list_purchase_orders",
  {
    description:
      "List purchase orders (goods from suppliers). Status: draft, ordered, shipped, received, cancelled. " +
      "Stock only moves when a PO is received.",
    inputSchema: {
      status: z.enum(["draft", "ordered", "shipped", "received", "cancelled"]).optional(),
      supplierId: z.string().optional(),
    },
  },
  async (args) => {
    try {
      return textResult(await reads.listPurchaseOrdersTool(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_purchase_order",
  {
    description: "Get one purchase order with line items and landed costs, by id or poNumber.",
    inputSchema: { id: z.string().optional(), poNumber: z.number().int().positive().optional() },
  },
  async (args) => {
    try {
      return textResult(await reads.getPurchaseOrderTool(args));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "adjust_stock",
  {
    description:
      "Change a product's stock. Pass exactly one of setTo (absolute — 'I counted 12 on the shelf') " +
      "or delta (relative — 3 for a delivery received, -1 for breakage). Every change is written to the " +
      "stock ledger with its reason, so this can never silently move a number. This affects what the " +
      "bot offers customers: a product at 0 or below is not offered at all.",
    inputSchema: {
      sku: z.string(),
      setTo: z.number().int().nonnegative().optional(),
      delta: z.number().int().optional(),
      reason: z.enum(["purchase", "adjustment", "initial_count"]).optional(),
      note: z.string().optional(),
    },
  },
  async ({ sku, setTo, delta, reason, note }) => {
    try {
      return textResult(await writes.adjustStockTool({ sku, setTo, delta, reason, note }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "set_order_status",
  {
    description:
      "Move an order (orderNumber like 151, or orderId from list_orders) to pending, delivered, or cancelled. " +
      "Stock follows automatically: cancelling returns the units to stock, reopening takes them out again. Use " +
      "'delivered' when the courier has handed the goods over and collected the cash. Orders sent to Westore " +
      "get their status from Westore automatically.",
    inputSchema: {
      orderNumber: z.number().int().positive().optional(),
      orderId: z.string().optional(),
      status: z.enum(["pending", "delivered", "cancelled"]),
    },
  },
  async ({ orderNumber, orderId, status }) => {
    try {
      return textResult(await ops.setOrderStatusTool({ orderNumber, orderId, status }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

// --- Competitor ad intelligence: the in-app advisor's own read tools, one MCP tool each, so both
// answer from the same data the same way. check_copy is the only one that calls a model (Jev, a
// fraction of a cent). ---

for (const definition of TOOL_DEFINITIONS) {
  const name = definition.name as ToolName;
  server.registerTool(
    `competitor_${name.replace(/^competitor_/, "")}`,
    {
      description: `${definition.description} (Competitor ad intelligence, /competitors in the dashboard.)`,
      inputSchema: TOOL_ARGS[name].shape,
    },
    async (args: Record<string, unknown>) => {
      try {
        return textResult(await competitors.competitorTool(name, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

server.registerTool(
  "ask_ad_advisor",
  {
    description:
      "Ask TNLU's ad advisor (the /competitors/advisor strategist) a question about competitors, the market or what ad " +
      "to make — e.g. 'what ad should I make for the solar 4G camera to beat competitors?'. It researches with the " +
      "competitor_* tools, answers with evidence (ads cited as [[ad:<uuid>]], every number with its sample size), and " +
      "for ad questions returns a playbook (hooks and scripts in Georgian, offer, test plan) that Jev has truth-checked " +
      "against our product facts. Takes 30-120 s and costs ≈ $0.02-0.20. The thread is saved so the owner can open it " +
      "in the dashboard; pass threadId to ask a follow-up.",
    inputSchema: {
      question: z.string().min(3).max(2_000),
      productSku: z.string().optional(),
      threadId: z.string().uuid().optional(),
    },
  },
  async ({ question, productSku, threadId }) => {
    try {
      return textResult(await competitors.askAdvisorTool({ question, productSku, threadId }));
    } catch (err) {
      return errorResult(err);
    }
  },
);

server.registerTool(
  "get_competitor_coverage",
  {
    description:
      "How completely the competitor collector reads Meta's Ad Library: per competitor page, live ads the library " +
      "reports vs ads actually read and whether the last walk was complete; per search term, the same plus how many " +
      "advertisers it lists; and totals (competitors, fully-read competitors, live competitor ads, advertisers discovered).",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await competitors.coverageTool());
    } catch (err) {
      return errorResult(err);
    }
  },
);

registerOpsTools(server);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
