import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as reads from "./reads.js";
import * as writes from "./writes.js";

const server = new McpServer({ name: "tnlu-ads-mcp", version: "0.1.0" });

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

// --- Read tools: query the local Postgres DB directly, no Meta API call and
// no dependency on the dashboard process being up. ---

server.registerTool(
  "list_campaigns",
  {
    description:
      `List all ad campaigns synced into the local database, across every synced ad account. The writable ` +
      `account is ${DEDICATED_ACCOUNT_ID} — any other account shown here is read-only display only. ` +
      "Optionally filter by adAccountId.",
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
  "list_conversations",
  {
    description: "List Messenger conversations synced from the TNLU Security Facebook Page, most recently updated first.",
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
    description: "Get every message in one Messenger conversation, given its conversationId (see list_conversations).",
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
      "Get the most recent sync run per data type (page/ads/leads/conversations) — use this to check how " +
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
      return textResult(await writes.createCampaignTool({ ...args, confirm: args.confirm ?? false }));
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
      "adAccountId is rejected. confirm defaults to false (preview only, nothing changed).",
    inputSchema: { campaignId: z.string(), adAccountId: z.string(), confirm: z.boolean().optional() },
  },
  async ({ campaignId, adAccountId, confirm }) => {
    try {
      return textResult(await writes.pauseCampaignTool(campaignId, adAccountId, confirm ?? false));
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
      return textResult(await writes.resumeCampaignTool(campaignId, adAccountId, confirm ?? false));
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
      return textResult(await writes.updateBudgetTool(campaignId, adAccountId, dailyBudget, confirm ?? false));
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
      "or cancelled. Cash on delivery — 'delivered' is the only status that means money was collected.",
    inputSchema: {
      status: z.enum(["pending", "delivered", "cancelled"]).optional(),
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
      "(oversold: true) means more has been promised to customers than is physically held.",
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
      "Cancelled orders are excluded, matching how their stock is returned.",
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
      "Move an order to pending, delivered, or cancelled (orderId comes from list_orders). Stock follows " +
      "automatically: cancelling returns the units to stock, reopening takes them out again. Use " +
      "'delivered' when the courier has handed the goods over and collected the cash.",
    inputSchema: {
      orderId: z.string(),
      status: z.enum(["pending", "delivered", "cancelled"]),
    },
  },
  async ({ orderId, status }) => {
    try {
      return textResult(await writes.setOrderStatusTool(orderId, status));
    } catch (err) {
      return errorResult(err);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
