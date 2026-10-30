import { prisma } from "../../src/lib/db";
import { listAllProducts } from "../../src/lib/sales/catalog";
import { PO_INCLUDE, toPurchaseOrderDto } from "../../src/lib/purchasing/dto";
import { listPurchaseOrders, getPurchaseOrder } from "../../src/lib/purchasing/orders";
import { listSuppliers } from "../../src/lib/purchasing/suppliers";
import { isPoStatus } from "../../src/lib/purchasing/status";
import { getRestockPlan } from "../../src/lib/purchasing/restock";

/**
 * Every Prisma-mapped table. Dedicated tools cover the usual questions;
 * `query_table` is the escape hatch so a table without its own tool is still readable.
 * Writes stay out of this file — stock, orders, and ads mutations go through the dashboard.
 */
type TableModule = "page" | "ads" | "leads" | "conversations" | "sales" | "purchasing" | "ops";

type Delegate = {
  findMany: (args: Record<string, unknown>) => Promise<unknown[]>;
  count: (args?: Record<string, unknown>) => Promise<number>;
};

function asDelegate(model: object): Delegate {
  return model as Delegate;
}

type TableSpec = {
  table: string;
  module: TableModule;
  description: string;
  bulkyFields: string[];
  defaultOrder: Record<string, "asc" | "desc">;
  delegate: () => Delegate;
};

const TABLE_CATALOG: TableSpec[] = [
  {
    table: "fb_page",
    module: "page",
    description: "TNLU Security Facebook Page identity (name, fans, about).",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.fbPage),
  },
  {
    table: "page_snapshot",
    module: "page",
    description: "Daily fan/follower count snapshots. Trend starts the day the app first synced.",
    bulkyFields: ["rawJson"],
    defaultOrder: { date: "desc" },
    delegate: () => asDelegate(prisma.pageSnapshot),
  },
  {
    table: "page_insight_daily",
    module: "page",
    description: "Long-format Page Graph API metrics (metric + value per day).",
    bulkyFields: ["rawJson"],
    defaultOrder: { date: "desc" },
    delegate: () => asDelegate(prisma.pageInsightDaily),
  },
  {
    table: "ad_account",
    module: "ads",
    description: "Synced Meta ad accounts. Only the dedicated TNLU account is writable.",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.adAccount),
  },
  {
    table: "campaign",
    module: "ads",
    description: "Ad campaigns. Prefer list_campaigns for the usual columns.",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.campaign),
  },
  {
    table: "ad_set",
    module: "ads",
    description: "Ad sets under a campaign, including targeting JSON.",
    bulkyFields: ["rawJson", "targetingJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.adSet),
  },
  {
    table: "ad",
    module: "ads",
    description: "Individual ads (creative/post linkage).",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.ad),
  },
  {
    table: "post",
    module: "ads",
    description: "Facebook Page posts that an ad creative promotes.",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(prisma.post),
  },
  {
    table: "ad_insight_daily",
    module: "ads",
    description: "Daily ad spend/impressions/clicks/leads. Prefer get_ad_performance.",
    bulkyFields: ["rawJson", "actionsJson"],
    defaultOrder: { date: "desc" },
    delegate: () => asDelegate(prisma.adInsightDaily),
  },
  {
    table: "lead",
    module: "leads",
    description: "Leads Center form submissions. Prefer list_leads.",
    bulkyFields: ["rawJson", "rawFieldData"],
    defaultOrder: { createdTime: "desc" },
    delegate: () => asDelegate(prisma.lead),
  },
  {
    table: "conversation",
    module: "conversations",
    description: "Messenger threads. Prefer list_conversations / get_conversation.",
    bulkyFields: ["rawJson"],
    defaultOrder: { updatedTime: "desc" },
    delegate: () => asDelegate(prisma.conversation),
  },
  {
    table: "message",
    module: "conversations",
    description: "Individual Messenger messages. Prefer get_conversation or search_messages.",
    bulkyFields: ["rawJson"],
    defaultOrder: { createdTime: "desc" },
    delegate: () => asDelegate(prisma.message),
  },
  {
    table: "conversation_analysis",
    module: "conversations",
    description:
      "Offline LLM verdict per conversation (outcomeTier, product, objections). " +
      "Prefer summarize_conversations / list_conversation_analyses.",
    bulkyFields: ["rawVerdict"],
    defaultOrder: { analyzedAt: "desc" },
    delegate: () => asDelegate(prisma.conversationAnalysis),
  },
  {
    table: "comment",
    module: "conversations",
    description: "Facebook/Instagram Page post comments (separate from Messenger).",
    bulkyFields: ["rawJson"],
    defaultOrder: { createdTime: "desc" },
    delegate: () => asDelegate(prisma.comment),
  },
  {
    table: "bot_reply_attempt",
    module: "ops",
    description: "Idempotency log of bot send attempts (messenger / comment / website).",
    bulkyFields: [],
    defaultOrder: { createdAt: "desc" },
    delegate: () => asDelegate(prisma.botReplyAttempt),
  },
  {
    table: "write_action_log",
    module: "ads",
    description: "Audit trail of ads write previews and executions.",
    bulkyFields: ["requestedPayload", "previousValue", "newValue", "metaResponse"],
    defaultOrder: { performedAt: "desc" },
    delegate: () => asDelegate(prisma.writeActionLog),
  },
  {
    table: "sync_run",
    module: "ops",
    description: "History of sync jobs. Prefer get_sync_status for the latest per type.",
    bulkyFields: ["rawLog"],
    defaultOrder: { startedAt: "desc" },
    delegate: () => asDelegate(prisma.syncRun),
  },
  {
    table: "app_setting",
    module: "ops",
    description: "Key/value config (bot prompt, FAQs, sync intervals, ads write toggle).",
    bulkyFields: [],
    defaultOrder: { key: "asc" },
    delegate: () => asDelegate(prisma.appSetting),
  },
  {
    table: "product",
    module: "sales",
    description: "Sellable catalog. Prefer get_stock.",
    bulkyFields: [],
    defaultOrder: { name: "asc" },
    delegate: () => asDelegate(prisma.product),
  },
  {
    table: "product_image",
    module: "sales",
    description: "Product photo metadata. JPEG bytes are never returned by the MCP.",
    bulkyFields: [],
    defaultOrder: { sortOrder: "asc" },
    delegate: () => asDelegate(prisma.productImage),
  },
  {
    table: "customer_order",
    module: "sales",
    description: "Customer orders (Prisma model Order). Prefer list_orders.",
    bulkyFields: ["rawToolCall"],
    defaultOrder: { createdAt: "desc" },
    delegate: () => asDelegate(prisma.order),
  },
  {
    table: "order_item",
    module: "sales",
    description: "Line items on a customer order.",
    bulkyFields: [],
    defaultOrder: { id: "desc" },
    delegate: () => asDelegate(prisma.orderItem),
  },
  {
    table: "stock_movement",
    module: "sales",
    description: "Append-only stock ledger. Prefer get_stock_movements.",
    bulkyFields: [],
    defaultOrder: { createdAt: "desc" },
    delegate: () => asDelegate(prisma.stockMovement),
  },
  {
    table: "supplier",
    module: "purchasing",
    description: "China suppliers. Prefer list_suppliers.",
    bulkyFields: [],
    defaultOrder: { name: "asc" },
    delegate: () => asDelegate(prisma.supplier),
  },
  {
    table: "purchase_order",
    module: "purchasing",
    description: "Goods bought from suppliers. Prefer list_purchase_orders / get_purchase_order.",
    bulkyFields: [],
    defaultOrder: { poNumber: "desc" },
    delegate: () => asDelegate(prisma.purchaseOrder),
  },
  {
    table: "purchase_order_item",
    module: "purchasing",
    description: "Lines on a purchase order, including landed unit cost.",
    bulkyFields: [],
    defaultOrder: { id: "desc" },
    delegate: () => asDelegate(prisma.purchaseOrderItem),
  },
];

const TABLES_BY_NAME = new Map(TABLE_CATALOG.map((spec) => [spec.table, spec]));

export const TABLE_NAMES = TABLE_CATALOG.map((spec) => spec.table);

function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object" && value !== null && "toNumber" in value && typeof value.toNumber === "function") {
    return value.toNumber();
  }
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object") {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      const converted = jsonSafe(nested);
      if (converted !== undefined) out[key] = converted;
    }
    return out;
  }
  return value;
}

export function listDbSchema() {
  const byModule = new Map<TableModule, TableSpec[]>();
  for (const spec of TABLE_CATALOG) {
    const list = byModule.get(spec.module) ?? [];
    list.push(spec);
    byModule.set(spec.module, list);
  }
  return {
    tableCount: TABLE_CATALOG.length,
    modules: [...byModule.entries()].map(([module, tables]) => ({
      module,
      tables: tables.map((spec) => ({
        table: spec.table,
        description: spec.description,
        bulkyFieldsOmittedByDefault: spec.bulkyFields,
      })),
    })),
  };
}

export async function queryTable(opts: {
  table: string;
  where?: Record<string, unknown>;
  take?: number;
  skip?: number;
  orderBy?: string;
  order?: "asc" | "desc";
  includeBulkyJson?: boolean;
}) {
  const spec = TABLES_BY_NAME.get(opts.table);
  if (!spec) {
    throw new Error(`Unknown table "${opts.table}". Call list_db_schema for the full catalog.`);
  }

  const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
  const skip = Math.max(opts.skip ?? 0, 0);
  const omit =
    !opts.includeBulkyJson && spec.bulkyFields.length > 0
      ? Object.fromEntries(spec.bulkyFields.map((field) => [field, true]))
      : undefined;
  const orderBy = opts.orderBy ? { [opts.orderBy]: opts.order ?? "desc" } : spec.defaultOrder;

  const delegate = spec.delegate();
  const where = opts.where && Object.keys(opts.where).length > 0 ? opts.where : undefined;

  const [rows, total] = await Promise.all([
    delegate.findMany({ where, take, skip, orderBy, omit }),
    delegate.count(where ? { where } : {}),
  ]);

  return {
    table: spec.table,
    module: spec.module,
    total,
    returned: rows.length,
    skip,
    rows: rows.map(jsonSafe),
  };
}

export async function listCampaigns(opts: { adAccountId?: string } = {}) {
  return prisma.campaign.findMany({
    where: opts.adAccountId ? { adAccountId: opts.adAccountId } : undefined,
    select: {
      campaignId: true,
      name: true,
      status: true,
      objective: true,
      dailyBudget: true,
      lifetimeBudget: true,
      adAccountId: true,
      autoMatched: true,
      manualOverride: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });
}

export async function getAdPerformance(opts: { campaignId?: string; days?: number } = {}) {
  const days = opts.days ?? 30;
  const since = new Date();
  since.setDate(since.getDate() - days);

  const rows = await prisma.adInsightDaily.findMany({
    where: {
      date: { gte: since },
      ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    },
    select: {
      date: true,
      campaignId: true,
      adId: true,
      spend: true,
      impressions: true,
      clicks: true,
      leadsCount: true,
      costPerLead: true,
    },
    orderBy: { date: "desc" },
  });

  const totals = rows.reduce(
    (acc, r) => {
      acc.spend += Number(r.spend);
      acc.impressions += r.impressions;
      acc.clicks += r.clicks;
      acc.leads += r.leadsCount ?? 0;
      return acc;
    },
    { spend: 0, impressions: 0, clicks: 0, leads: 0 },
  );

  return { windowDays: days, rowCount: rows.length, totals, rows };
}

/**
 * Meta's own aggregate demographic performance (age/gender/platform), from
 * AdInsightDemographic — real served-impression data, not an inference. Grouped
 * by bucket rather than returned as flat daily rows, since "which segment
 * performs best" is the actual ad-optimization question this answers.
 */
export async function getAdDemographics(opts: { campaignId?: string; days?: number } = {}) {
  const days = opts.days ?? 30;
  const since = new Date();
  since.setDate(since.getDate() - days);

  const rows = await prisma.adInsightDemographic.findMany({
    where: {
      date: { gte: since },
      ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    },
    select: {
      ageRange: true,
      gender: true,
      publisherPlatform: true,
      spend: true,
      impressions: true,
      clicks: true,
      leadsCount: true,
    },
  });

  const buckets = new Map<
    string,
    { ageRange: string; gender: string; publisherPlatform: string; spend: number; impressions: number; clicks: number; leads: number }
  >();
  for (const r of rows) {
    const key = `${r.ageRange}|${r.gender}|${r.publisherPlatform}`;
    const bucket = buckets.get(key) ?? {
      ageRange: r.ageRange,
      gender: r.gender,
      publisherPlatform: r.publisherPlatform,
      spend: 0,
      impressions: 0,
      clicks: 0,
      leads: 0,
    };
    bucket.spend += Number(r.spend);
    bucket.impressions += r.impressions;
    bucket.clicks += r.clicks;
    bucket.leads += r.leadsCount ?? 0;
    buckets.set(key, bucket);
  }

  return {
    windowDays: days,
    rowCount: rows.length,
    buckets: [...buckets.values()]
      .map((b) => ({ ...b, costPerLead: b.leads > 0 ? Math.round((b.spend / b.leads) * 100) / 100 : null }))
      .sort((a, b) => b.spend - a.spend),
  };
}

export async function listConversations(opts: { limit?: number } = {}) {
  return prisma.conversation.findMany({
    take: opts.limit ?? 50,
    select: {
      conversationId: true,
      participantName: true,
      snippet: true,
      unreadCount: true,
      updatedTime: true,
      botEnabled: true,
      analysis: {
        select: {
          outcomeTier: true,
          productModel: true,
          priceGel: true,
          confidence: true,
        },
      },
    },
    orderBy: { updatedTime: "desc" },
  });
}

export async function getConversation(conversationId: string) {
  const conversation = await prisma.conversation.findUnique({
    where: { conversationId },
    select: {
      conversationId: true,
      participantName: true,
      updatedTime: true,
      unreadCount: true,
      snippet: true,
      analysis: {
        select: {
          outcomeTier: true,
          productModel: true,
          productRaw: true,
          priceGel: true,
          quantity: true,
          customerName: true,
          customerPhone: true,
          hasAddress: true,
          demandSummary: true,
          unmetNeedsJson: true,
          objectionsJson: true,
          evidenceQuote: true,
          confidence: true,
          modelUsed: true,
          analyzedAt: true,
        },
      },
    },
  });
  if (!conversation) return null;

  const messages = await prisma.message.findMany({
    where: { conversationId },
    select: { senderType: true, senderName: true, messageText: true, createdTime: true },
    orderBy: { createdTime: "asc" },
  });

  return { ...conversation, messages };
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function bumpCount(counts: Map<string, number>, key: string) {
  const trimmed = key.trim();
  if (!trimmed) return;
  counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
}

function topCounts(counts: Map<string, number>, limit = 15) {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([value, count]) => ({ value, count }));
}

export async function summarizeConversations() {
  const [totalConversations, analyzed, byTier, byProduct, byAge] = await Promise.all([
    prisma.conversation.count(),
    prisma.conversationAnalysis.count(),
    prisma.conversationAnalysis.groupBy({
      by: ["outcomeTier"],
      _count: { _all: true },
    }),
    prisma.conversationAnalysis.groupBy({
      by: ["productModel"],
      _count: { _all: true },
      orderBy: { _count: { productModel: "desc" } },
    }),
    prisma.conversationAnalysis.groupBy({
      by: ["ageRange"],
      _count: { _all: true },
    }),
  ]);

  const extras = await prisma.conversationAnalysis.findMany({
    select: { objectionsJson: true, unmetNeedsJson: true, priceGel: true, outcomeTier: true },
  });

  const objections = new Map<string, number>();
  const unmetNeeds = new Map<string, number>();
  let priced = 0;
  let priceSum = 0;
  for (const row of extras) {
    for (const item of asStringArray(row.objectionsJson)) bumpCount(objections, item);
    for (const item of asStringArray(row.unmetNeedsJson)) bumpCount(unmetNeeds, item);
    if (row.priceGel != null) {
      priced += 1;
      priceSum += Number(row.priceGel);
    }
  }

  return {
    totalConversations,
    analyzed,
    notAnalyzed: totalConversations - analyzed,
    byOutcomeTier: Object.fromEntries(byTier.map((row) => [row.outcomeTier, row._count._all])),
    byProduct: byProduct
      .filter((row) => row.productModel)
      .map((row) => ({ productModel: row.productModel, count: row._count._all })),
    byAgeRange: Object.fromEntries(byAge.map((row) => [row.ageRange ?? "unknown", row._count._all])),
    topObjections: topCounts(objections),
    topUnmetNeeds: topCounts(unmetNeeds),
    averageQuotedPriceGel: priced > 0 ? Math.round((priceSum / priced) * 100) / 100 : null,
    pricedConversations: priced,
    note:
      "These rows come from the offline LLM pass in scripts/analyze-conversations.ts. " +
      "confirmed_order means the customer committed in chat (cash-on-delivery) — not that cash was collected. " +
      "ageRange is an LLM guess from chat tone/content, not a stated fact.",
  };
}

export async function listConversationAnalyses(
  opts: { outcomeTier?: string; productModel?: string; limit?: number } = {},
) {
  return prisma.conversationAnalysis.findMany({
    where: {
      ...(opts.outcomeTier ? { outcomeTier: opts.outcomeTier } : {}),
      ...(opts.productModel ? { productModel: { contains: opts.productModel, mode: "insensitive" } } : {}),
    },
    take: opts.limit ?? 50,
    orderBy: { analyzedAt: "desc" },
    select: {
      conversationId: true,
      outcomeTier: true,
      productModel: true,
      productRaw: true,
      priceGel: true,
      quantity: true,
      customerName: true,
      customerPhone: true,
      hasAddress: true,
      deliveryAddress: true,
      ageRange: true,
      demandSummary: true,
      unmetNeedsJson: true,
      objectionsJson: true,
      evidenceQuote: true,
      confidence: true,
      analyzedAt: true,
      conversation: { select: { participantName: true, updatedTime: true } },
    },
  });
}

export async function searchMessages(opts: { q: string; limit?: number }) {
  const q = opts.q.trim();
  if (!q) throw new Error("q must not be empty.");
  return prisma.message.findMany({
    where: { messageText: { contains: q, mode: "insensitive" } },
    take: Math.min(opts.limit ?? 50, 200),
    orderBy: { createdTime: "desc" },
    select: {
      conversationId: true,
      senderType: true,
      senderName: true,
      messageText: true,
      createdTime: true,
      conversation: { select: { participantName: true } },
    },
  });
}

export async function listComments(opts: { limit?: number; postId?: string } = {}) {
  return prisma.comment.findMany({
    where: opts.postId ? { postId: opts.postId } : undefined,
    take: opts.limit ?? 50,
    orderBy: { createdTime: "desc" },
    select: {
      commentId: true,
      postId: true,
      platform: true,
      authorName: true,
      message: true,
      createdTime: true,
      botEnabled: true,
      parentCommentId: true,
    },
  });
}

export async function listAdAccounts() {
  return prisma.adAccount.findMany({
    select: {
      adAccountId: true,
      name: true,
      currency: true,
      timezoneName: true,
      accountStatus: true,
      isDedicatedTnlu: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });
}

export async function listAdSets(opts: { campaignId?: string; limit?: number } = {}) {
  return prisma.adSet.findMany({
    where: opts.campaignId ? { campaignId: opts.campaignId } : undefined,
    take: opts.limit ?? 50,
    orderBy: { updatedAt: "desc" },
    select: {
      adsetId: true,
      campaignId: true,
      name: true,
      status: true,
      dailyBudget: true,
      updatedAt: true,
    },
  });
}

export async function listAds(opts: { campaignId?: string; adsetId?: string; limit?: number } = {}) {
  return prisma.ad.findMany({
    where: {
      ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
      ...(opts.adsetId ? { adsetId: opts.adsetId } : {}),
    },
    take: opts.limit ?? 50,
    orderBy: { updatedAt: "desc" },
    select: {
      adId: true,
      adsetId: true,
      campaignId: true,
      name: true,
      status: true,
      creativeId: true,
      postId: true,
      updatedAt: true,
    },
  });
}

export async function listPosts(opts: { limit?: number } = {}) {
  return prisma.post.findMany({
    take: opts.limit ?? 50,
    orderBy: { updatedAt: "desc" },
    select: {
      postId: true,
      pageId: true,
      message: true,
      createdTime: true,
      permalinkUrl: true,
      statusType: true,
    },
  });
}

export async function getPageInsights(opts: { days?: number } = {}) {
  const days = opts.days ?? 30;
  const since = new Date();
  since.setDate(since.getDate() - days);
  const rows = await prisma.pageInsightDaily.findMany({
    where: { date: { gte: since } },
    select: { date: true, metric: true, period: true, value: true },
    orderBy: { date: "desc" },
  });
  return { windowDays: days, rowCount: rows.length, rows };
}

export async function listSuppliersTool(opts: { activeOnly?: boolean } = {}) {
  return listSuppliers(opts);
}

export async function listPurchaseOrdersTool(opts: { status?: string; supplierId?: string } = {}) {
  if (opts.status && !isPoStatus(opts.status)) {
    throw new Error(`status must be one of draft, ordered, shipped, received, cancelled.`);
  }
  return listPurchaseOrders({
    status: opts.status && isPoStatus(opts.status) ? opts.status : null,
    supplierId: opts.supplierId ?? null,
  });
}

export async function getPurchaseOrderTool(opts: { id?: string; poNumber?: number }) {
  if (opts.id) return getPurchaseOrder(opts.id);
  if (opts.poNumber != null) {
    const row = await prisma.purchaseOrder.findUnique({
      where: { poNumber: opts.poNumber },
      include: PO_INCLUDE,
    });
    return row ? toPurchaseOrderDto(row) : null;
  }
  throw new Error("Pass id or poNumber.");
}

export async function listLeads(opts: { hasContactInfo?: boolean; limit?: number } = {}) {
  return prisma.lead.findMany({
    where: opts.hasContactInfo !== undefined ? { hasContactInfo: opts.hasContactInfo } : undefined,
    take: opts.limit ?? 100,
    select: {
      leadId: true,
      formName: true,
      campaignId: true,
      createdTime: true,
      fullName: true,
      email: true,
      phone: true,
      hasContactInfo: true,
      status: true,
    },
    orderBy: { createdTime: "desc" },
  });
}

export async function getPageStats() {
  const page = await prisma.fbPage.findFirst({
    select: { pageId: true, name: true, category: true, website: true, about: true, fanCount: true, followersCount: true },
  });
  const latestSnapshot = await prisma.pageSnapshot.findFirst({
    orderBy: { date: "desc" },
    select: { date: true, fanCount: true, followersCount: true },
  });
  return { page, latestSnapshot };
}

export async function getSyncStatus() {
  const types = ["page", "ads", "leads", "conversations", "comments", "westore"];
  const latest = await Promise.all(
    types.map((syncType) =>
      prisma.syncRun.findFirst({
        where: { syncType },
        orderBy: { startedAt: "desc" },
        select: { syncType: true, status: true, startedAt: true, finishedAt: true, recordsSynced: true, errorMessage: true },
      }),
    ),
  );
  return latest.filter(Boolean);
}

// --- Sales & stock -----------------------------------------------------------
// Same local Postgres, same rows the Orders page renders. Reads only: every stock
// or order MUTATION goes through the dashboard API (see writes.ts), so the ledger
// has exactly one writer no matter which client asked.

export async function listOrders(opts: { status?: string; limit?: number } = {}) {
  const orders = await prisma.order.findMany({
    where: opts.status ? { status: opts.status } : undefined,
    take: opts.limit ?? 50,
    orderBy: { createdAt: "desc" },
    include: { items: { include: { product: { select: { sku: true, name: true } } } } },
  });

  return orders.map((order) => ({
    orderNumber: order.orderNumber,
    orderId: order.id,
    status: order.status,
    channel: order.channel,
    source: order.source,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    deliveryAddress: order.deliveryAddress,
    totalGel: Number(order.totalGel),
    items: order.items.map((item) => ({
      sku: item.product.sku,
      name: item.product.name,
      quantity: item.quantity,
      unitPriceGel: Number(item.unitPriceGel),
    })),
    evidenceQuote: order.evidenceQuote,
    conversationId: order.conversationId,
    createdAt: order.createdAt,
  }));
}

export async function getStock() {
  // listAllProducts, not a raw query: an offer's stockQty column is always 0 and only its
  // computed availability (complete sets its contents make) means anything.
  const [products, archived] = await Promise.all([
    listAllProducts(),
    prisma.product.findMany({ where: { archivedAt: { not: null } }, select: { sku: true } }),
  ]);
  // A deleted offer that had orders is kept only for their history (lib/offers/offers.ts).
  const hidden = new Set(archived.map((p) => p.sku));
  return products
    .filter((product) => !hidden.has(product.sku))
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name))
    .map((product) => ({
      sku: product.sku,
      name: product.name,
      nameKa: product.nameKa,
      salePriceGel: product.salePriceGel,
      stockQty: product.stockQty,
      isActive: product.isActive,
      category: product.category,
      kind: product.kind === "bundle" ? "offer" : "item",
      ...(product.kind === "bundle"
        ? { includes: product.contents.map((part) => `${part.quantity} × ${part.sku}`), freeDelivery: product.freeDelivery }
        : {}),
      oversold: product.stockQty < 0,
    }));
}

export async function getStockMovements(opts: { sku?: string; limit?: number } = {}) {
  return prisma.stockMovement.findMany({
    where: opts.sku ? { product: { sku: opts.sku } } : undefined,
    take: opts.limit ?? 50,
    orderBy: { createdAt: "desc" },
    select: {
      delta: true,
      reason: true,
      balanceAfter: true,
      actor: true,
      note: true,
      refType: true,
      refId: true,
      createdAt: true,
      product: { select: { sku: true, name: true } },
    },
  });
}

export async function getSalesSummary(opts: { days?: number } = {}) {
  const days = opts.days ?? 30;
  const since = new Date();
  since.setDate(since.getDate() - days);

  const orders = await prisma.order.findMany({
    where: { createdAt: { gte: since } },
    include: { items: { include: { product: { select: { sku: true, name: true } } } } },
  });

  // An ALLOWLIST of the statuses that hold stock, not "everything except cancelled".
  // Totals must move exactly as the shelf does, and there is now a third outcome that
  // holds no stock: "lost" — a customer who committed to something the shop had run out
  // of, recorded so the demand survives. It is real evidence and worthless revenue, so it
  // is reported separately rather than folded into either the booked or cancelled figure.
  const live = orders.filter((order) => order.status === "pending" || order.status === "delivered");
  const lost = orders.filter((order) => order.status === "lost");

  const sumBySku = (rows: typeof orders) => {
    const bySku = new Map<string, { name: string; units: number; valueGel: number }>();
    for (const order of rows) {
      for (const item of order.items) {
        const entry = bySku.get(item.product.sku) ?? { name: item.product.name, units: 0, valueGel: 0 };
        entry.units += item.quantity;
        entry.valueGel += item.quantity * Number(item.unitPriceGel);
        bySku.set(item.product.sku, entry);
      }
    }
    return [...bySku.entries()].map(([sku, value]) => ({
      sku,
      ...value,
      valueGel: Math.round(value.valueGel * 100) / 100,
    }));
  };

  // A lost sale that was later recovered is retired by re-sourcing it (see recordOrder in
  // src/lib/sales/orders.ts, LOST_SUPERSEDED_SOURCE). It is stored as cancelled so no
  // reader counts it as revenue or as demand — but it is not a customer changing their
  // mind, and reporting it as one would turn every recovered sale into a cancellation.
  const recovered = orders.filter((order) => order.source === "bot-safety-net-booked");

  return {
    windowDays: days,
    ordersBooked: live.length,
    ordersCancelled: orders.filter(
      (order) => order.status === "cancelled" && order.source !== "bot-safety-net-booked",
    ).length,
    /** Sales that were recorded as lost and then actually booked once stock arrived. */
    ordersRecovered: recovered.length,
    ordersLost: lost.length,
    ordersPending: orders.filter((order) => order.status === "pending").length,
    ordersDelivered: orders.filter((order) => order.status === "delivered").length,
    valueBookedGel: Math.round(live.reduce((sum, order) => sum + Number(order.totalGel), 0) * 100) / 100,
    valueLostGel: Math.round(lost.reduce((sum, order) => sum + Number(order.totalGel), 0) * 100) / 100,
    byProduct: sumBySku(live),
    /** Demand that walked away, by sku — what to restock first. */
    lostByProduct: sumBySku(lost),
  };
}

/**
 * The dashboard's restock plan (Purchasing page), optionally as a what-if at another daily ad
 * spend or chat rate. Dates come back as YYYY-MM-DD so a model reads them without timezone
 * arithmetic.
 */
export async function getRestockPlanTool(opts: { sku?: string; adSpendUsdPerDay?: number; chatsPerDay?: number } = {}) {
  const whatIf =
    opts.adSpendUsdPerDay != null || opts.chatsPerDay != null
      ? { adSpendUsdPerDay: opts.adSpendUsdPerDay, chatsPerDay: opts.chatsPerDay }
      : undefined;
  const plan = await getRestockPlan({ whatIf });
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  const lines = plan.lines
    .filter((line) => !opts.sku || line.sku === opts.sku)
    .map(({ runsOutOn, orderBy, arrivesAround, ...line }) => ({
      ...line,
      runsOutOn: day(runsOutOn),
      orderBy: day(orderBy),
      arrivesAround: day(arrivesAround),
    }));
  if (opts.sku && lines.length === 0) throw new Error(`No plannable product with sku ${opts.sku}.`);
  return {
    today: day(plan.generatedAt),
    whatIf: plan.whatIf,
    leadTimeDays: plan.leadTimeDays,
    leadTimeSource: plan.leadTimeSource,
    signals: plan.signals,
    lines,
    launch: plan.launch && {
      ...plan.launch,
      lines: plan.launch.lines.map(({ orderBy, ...line }) => ({ ...line, orderBy: day(orderBy) })),
    },
    offers: plan.offers,
    cashNeededSoonGel: plan.cashNeededSoonGel,
  };
}
