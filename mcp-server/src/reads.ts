import { Prisma } from "@prisma/client";
import { prisma } from "../../src/lib/db";
import { listAllProducts } from "../../src/lib/sales/catalog";
import { PO_INCLUDE, toPurchaseOrderDto } from "../../src/lib/purchasing/dto";
import { listPurchaseOrders, getPurchaseOrder } from "../../src/lib/purchasing/orders";
import { listSuppliers } from "../../src/lib/purchasing/suppliers";
import { isPoStatus } from "../../src/lib/purchasing/status";
import { getRestockPlan } from "../../src/lib/purchasing/restock";
import { estimateTokens } from "./result.js";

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
  {
    table: "bundle_component",
    module: "sales",
    description: "What each offer (bundle product) contains: quantity units of productId per offer sold.",
    bulkyFields: [],
    defaultOrder: { bundleId: "asc" },
    delegate: () => asDelegate(prisma.bundleComponent),
  },
  {
    table: "ad_insight_demographic",
    module: "ads",
    description:
      "Daily ad results by age×gender (publisherPlatform 'all') or by platform (ageRange/gender 'all') — two views of " +
      "the same spend, never add them. Prefer get_ad_demographics.",
    bulkyFields: ["rawJson"],
    defaultOrder: { date: "desc" },
    delegate: () => asDelegate(prisma.adInsightDemographic),
  },
  {
    table: "westore_shipment",
    module: "ops",
    description: "Each hand-over of an order to Westore (state, Westore order id/status, tracking, COD). Prefer list_westore_shipments.",
    bulkyFields: ["payload", "cartAdded"],
    defaultOrder: { updatedAt: "desc" },
    delegate: () => asDelegate(westoreDelegate("westoreShipment")),
  },
  {
    table: "westore_shipment_event",
    module: "ops",
    description: "Full history of every Westore shipment: state and status changes, links, attention flags.",
    bulkyFields: ["detail"],
    defaultOrder: { at: "desc" },
    delegate: () => asDelegate(westoreDelegate("westoreShipmentEvent")),
  },
];

/** The Westore tables arrive with their own release; until then say so instead of a TypeError. */
function westoreDelegate(model: "westoreShipment" | "westoreShipmentEvent"): object {
  const delegate = (prisma as unknown as Record<string, object | undefined>)[model];
  if (!delegate) throw new Error("The Westore tables aren't on this server yet (they arrive with the Westore release).");
  return delegate;
}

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

/** where/orderBy take Prisma's camelCase field names, not the Postgres columns' — list them. */
const MODEL_BY_TABLE = new Map(Prisma.dmmf.datamodel.models.map((model) => [model.dbName ?? model.name, model]));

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
        fields: MODEL_BY_TABLE.get(spec.table)
          ?.fields.filter((field) => field.kind !== "object")
          .map((field) => `${field.name}:${field.type}`),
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
  // order alone flips the table's default sort ("the earliest messages": order asc, no orderBy).
  const orderBy = opts.orderBy
    ? { [opts.orderBy]: opts.order ?? "desc" }
    : opts.order
      ? Object.fromEntries(Object.keys(spec.defaultOrder).map((field) => [field, opts.order]))
      : spec.defaultOrder;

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

/** Meta's count of Messenger conversations an ad started: the result TNLU's ads are bought for. */
const CHAT_ACTION = "onsite_conversion.messaging_conversation_started_7d";

function actionValue(actionsJson: unknown, type: string): number {
  if (!Array.isArray(actionsJson)) return 0;
  let total = 0;
  for (const action of actionsJson as { action_type?: unknown; value?: unknown }[]) {
    if (action?.action_type === type) total += Number(action.value) || 0;
  }
  return total;
}

type AdScope = "tnlu" | "other" | "unattributed";

/**
 * The ad account is shared with other businesses — the same rule as Home (lib/dashboard/ads.ts):
 * a campaign's manualOverride is the owner's call; otherwise an ad is TNLU's when the post it
 * promotes is on TNLU's Page (META_PAGE_ID), another business's when it is another Page's, and
 * unattributed when it promotes no post.
 */
async function adScopeResolver() {
  const pageId = process.env.META_PAGE_ID?.trim() || null;
  const [campaigns, ads] = await Promise.all([
    prisma.campaign.findMany({ select: { campaignId: true, name: true, manualOverride: true } }),
    prisma.ad.findMany({ select: { adId: true, postId: true } }),
  ]);
  const campaignById = new Map(campaigns.map((c) => [c.campaignId, c]));
  const postByAd = new Map(ads.map((a) => [a.adId, a.postId]));
  const scopeOf = (campaignId: string, adId: string): AdScope => {
    const override = campaignById.get(campaignId)?.manualOverride;
    if (override === true) return "tnlu";
    if (override === false) return "other";
    const post = postByAd.get(adId);
    if (!post || !pageId) return "unattributed";
    return post.split("_")[0] === pageId ? "tnlu" : "other";
  };
  return { scopeOf, campaignName: (id: string) => campaignById.get(id)?.name ?? null, pageIdKnown: pageId !== null };
}

type Tally = { spend: number; impressions: number; clicks: number; chats: number; leadForms: number };
const emptyTally = (): Tally => ({ spend: 0, impressions: 0, clicks: 0, chats: 0, leadForms: 0 });

function addRow(t: Tally, r: { spend: unknown; impressions: number; clicks: number; leadsCount: number | null; actionsJson: unknown }) {
  t.spend += Number(r.spend);
  t.impressions += r.impressions;
  t.clicks += r.clicks;
  t.chats += actionValue(r.actionsJson, CHAT_ACTION);
  t.leadForms += r.leadsCount ?? 0;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function finish(t: Tally) {
  return {
    spend: round2(t.spend),
    impressions: t.impressions,
    clicks: t.clicks,
    chats: t.chats,
    costPerChat: t.chats > 0 ? round2(t.spend / t.chats) : null,
    ctrPct: t.impressions > 0 ? round2((t.clicks / t.impressions) * 100) : null,
    leadForms: t.leadForms,
  };
}

async function accountCurrencies(adAccountIds: string[]) {
  const accounts = await prisma.adAccount.findMany({ where: { adAccountId: { in: adAccountIds } }, select: { currency: true } });
  return [...new Set(accounts.map((a) => a.currency).filter(Boolean))];
}

const SCOPE_NOTE =
  "Spend is in the ad account's currency (see currency), not lari. chats = Messenger conversations started " +
  "(Meta's messaging_conversation_started_7d), the result these ads are bought for; leadForms counts lead-form " +
  "submissions only. The account is shared with other businesses: scope tnlu keeps TNLU's ads (campaign override, " +
  "else the promoted post is on TNLU's Page); totals shows every scope so they reconcile with the account.";

export async function getAdPerformance(opts: { campaignId?: string; days?: number; scope?: "tnlu" | "all" } = {}) {
  const days = opts.days ?? 30;
  const scope = opts.scope ?? "tnlu";
  const since = new Date();
  since.setDate(since.getDate() - days);

  const [rows, { scopeOf, campaignName, pageIdKnown }] = await Promise.all([
    prisma.adInsightDaily.findMany({
      where: { date: { gte: since }, ...(opts.campaignId ? { campaignId: opts.campaignId } : {}) },
      select: {
        date: true,
        campaignId: true,
        adId: true,
        adAccountId: true,
        spend: true,
        impressions: true,
        clicks: true,
        leadsCount: true,
        actionsJson: true,
      },
      orderBy: { date: "desc" },
    }),
    adScopeResolver(),
  ]);

  const totals: Record<AdScope | "account", Tally> = {
    tnlu: emptyTally(),
    other: emptyTally(),
    unattributed: emptyTally(),
    account: emptyTally(),
  };
  const byCampaign = new Map<string, Tally & { scope: AdScope }>();
  const byDay = new Map<string, Tally>();
  for (const r of rows) {
    const rowScope = scopeOf(r.campaignId, r.adId);
    addRow(totals[rowScope], r);
    addRow(totals.account, r);
    if (scope === "tnlu" && rowScope !== "tnlu") continue;
    const key = `${r.campaignId}|${rowScope}`;
    const campaign = byCampaign.get(key) ?? { ...emptyTally(), scope: rowScope };
    addRow(campaign, r);
    byCampaign.set(key, campaign);
    const day = r.date.toISOString().slice(0, 10);
    const dayTally = byDay.get(day) ?? emptyTally();
    addRow(dayTally, r);
    byDay.set(day, dayTally);
  }

  return {
    windowDays: days,
    scope,
    currency: await accountCurrencies([...new Set(rows.map((r) => r.adAccountId))]),
    ...(pageIdKnown
      ? {}
      : { warning: "META_PAGE_ID is not set, so ads can't be told apart by Page: only campaign overrides count as TNLU." }),
    totals: {
      tnlu: finish(totals.tnlu),
      other: finish(totals.other),
      unattributed: finish(totals.unattributed),
      account: finish(totals.account),
    },
    campaigns: [...byCampaign.entries()]
      .map(([key, t]) => ({ campaignId: key.split("|")[0], name: campaignName(key.split("|")[0]), scope: t.scope, ...finish(t) }))
      .sort((a, b) => b.spend - a.spend),
    daily: [...byDay.entries()].map(([date, t]) => ({ date, ...finish(t) })).sort((a, b) => b.date.localeCompare(a.date)),
    note: SCOPE_NOTE,
  };
}

/**
 * Meta's own demographic performance from AdInsightDemographic — real served-impression data,
 * not an inference. The sync stores two separate breakdowns of the same spend (age × gender with
 * platform "all", and platform with age/gender "all"), so they are reported apart: adding them
 * together would count every lari twice.
 */
export async function getAdDemographics(opts: { campaignId?: string; days?: number; scope?: "tnlu" | "all" } = {}) {
  const days = opts.days ?? 30;
  const scope = opts.scope ?? "tnlu";
  const since = new Date();
  since.setDate(since.getDate() - days);

  const [rows, { scopeOf }] = await Promise.all([
    prisma.adInsightDemographic.findMany({
      where: { date: { gte: since }, ...(opts.campaignId ? { campaignId: opts.campaignId } : {}) },
      select: {
        adId: true,
        campaignId: true,
        adAccountId: true,
        ageRange: true,
        gender: true,
        publisherPlatform: true,
        spend: true,
        impressions: true,
        clicks: true,
        leadsCount: true,
        actionsJson: true,
      },
    }),
    adScopeResolver(),
  ]);

  const ageGender = new Map<string, Tally & { ageRange: string; gender: string }>();
  const platform = new Map<string, Tally & { publisherPlatform: string }>();
  let used = 0;
  for (const r of rows) {
    if (scope === "tnlu" && scopeOf(r.campaignId, r.adId) !== "tnlu") continue;
    used += 1;
    if (r.publisherPlatform === "all") {
      const key = `${r.ageRange}|${r.gender}`;
      const bucket = ageGender.get(key) ?? { ...emptyTally(), ageRange: r.ageRange, gender: r.gender };
      addRow(bucket, r);
      ageGender.set(key, bucket);
    } else if (r.ageRange === "all" && r.gender === "all") {
      const bucket = platform.get(r.publisherPlatform) ?? { ...emptyTally(), publisherPlatform: r.publisherPlatform };
      addRow(bucket, r);
      platform.set(r.publisherPlatform, bucket);
    }
  }
  const out = <T extends Tally>(m: Map<string, T>, label: (t: T) => Record<string, string>) =>
    [...m.values()].map((t) => ({ ...label(t), ...finish(t) })).sort((a, b) => b.spend - a.spend);

  return {
    windowDays: days,
    scope,
    currency: await accountCurrencies([...new Set(rows.map((r) => r.adAccountId))]),
    rowsUsed: used,
    byAgeGender: out(ageGender, (t) => ({ ageRange: t.ageRange, gender: t.gender })),
    byPlatform: out(platform, (t) => ({ publisherPlatform: t.publisherPlatform })),
    note: "Two views of the same spend — each adds up to the total on its own; never add them together. " + SCOPE_NOTE,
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

export async function getConversation(conversationId: string, opts: { limit?: number; before?: string } = {}) {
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
  if (!conversation) throw new Error(`No conversation with id "${conversationId}". list_conversations shows the ids.`);

  // The newest messages first: a long chat (500+ messages) is far more than one tool reply can
  // carry, and what was said last is what matters. Older ones are paged with `before`.
  const take = Math.min(Math.max(opts.limit ?? 150, 1), 500);
  const before = opts.before ? new Date(opts.before) : null;
  if (before && Number.isNaN(before.getTime())) throw new Error(`before must be an ISO date-time, got "${opts.before}".`);
  const [totalMessages, newest] = await Promise.all([
    prisma.message.count({ where: { conversationId } }),
    prisma.message.findMany({
      where: { conversationId, ...(before ? { createdTime: { lt: before } } : {}) },
      select: { senderType: true, senderName: true, messageText: true, createdTime: true },
      orderBy: { createdTime: "desc" },
      take,
    }),
  ]);
  const messages: typeof newest = [];
  let tokens = 0;
  for (const message of newest) {
    const cost = estimateTokens(JSON.stringify(message));
    if (messages.length > 0 && tokens + cost > MESSAGE_TOKENS) break;
    messages.push(message);
    tokens += cost;
  }
  messages.reverse();

  const oldestShown = messages[0]?.createdTime;
  const olderMessages = oldestShown
    ? await prisma.message.count({ where: { conversationId, createdTime: { lt: oldestShown } } })
    : 0;
  return {
    ...conversation,
    totalMessages,
    shownMessages: messages.length,
    olderMessages,
    ...(olderMessages > 0 && oldestShown
      ? { nextBefore: oldestShown.toISOString(), note: "Older messages exist: call again with before=nextBefore." }
      : {}),
    messages,
  };
}

/** Room for the messages inside one result (MAX_RESULT_TOKENS), next to the chat's analysis. */
const MESSAGE_TOKENS = 15_000;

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

  const [extras, analyzedRange] = await Promise.all([
    prisma.conversationAnalysis.findMany({
      select: { objectionsJson: true, unmetNeedsJson: true, priceGel: true, outcomeTier: true },
    }),
    prisma.conversationAnalysis.aggregate({ _min: { analyzedAt: true }, _max: { analyzedAt: true } }),
  ]);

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
    analyzedBetween: { first: analyzedRange._min.analyzedAt, last: analyzedRange._max.analyzedAt },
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
      "These rows come from the offline LLM pass in scripts/analyze-conversations.ts, which runs only by hand " +
      "(see analyzedBetween); chats newer than that are in notAnalyzed — read them with search_messages or get_conversation. " +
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
  return rows.length > 0
    ? { windowDays: days, rowCount: rows.length, rows }
    : {
        windowDays: days,
        rowCount: 0,
        rows,
        note:
          "No Page insights are stored: the page sync skips them (Meta needs 2FA on the page for that endpoint). " +
          "get_page_stats has the follower/fan counts.",
      };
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
  if (opts.id) {
    const order = await getPurchaseOrder(opts.id);
    if (!order) throw new Error(`No purchase order with id ${opts.id}. list_purchase_orders shows them.`);
    return order;
  }
  if (opts.poNumber != null) {
    const row = await prisma.purchaseOrder.findUnique({
      where: { poNumber: opts.poNumber },
      include: PO_INCLUDE,
    });
    if (!row) throw new Error(`There is no purchase order #${opts.poNumber}. list_purchase_orders shows them.`);
    return toPurchaseOrderDto(row);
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
    types.map(async (syncType) => {
      const [run, lastSuccess] = await Promise.all([
        prisma.syncRun.findFirst({
          where: { syncType },
          orderBy: { startedAt: "desc" },
          select: { syncType: true, status: true, startedAt: true, finishedAt: true, recordsSynced: true, errorMessage: true },
        }),
        // The newest run is often still "running" (the conversations walk takes ~40 min) or an
        // error; freshness is when data last landed.
        prisma.syncRun.findFirst({
          where: { syncType, status: "success" },
          orderBy: { startedAt: "desc" },
          select: { finishedAt: true },
        }),
      ]);
      return run ? { ...run, lastSuccessAt: lastSuccess?.finishedAt ?? null } : null;
    }),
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
  const where = opts.sku ? { product: { sku: opts.sku } } : undefined;
  const take = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const [total, movements] = await Promise.all([prisma.stockMovement.count({ where }), listStockMovements(where, take)]);
  return {
    total,
    shown: movements.length,
    ...(total > movements.length
      ? { note: `The newest ${movements.length} of ${total}; pass a larger limit (max 500) for older ones.` }
      : {}),
    movements,
  };
}

function listStockMovements(where: { product: { sku: string } } | undefined, take: number) {
  return prisma.stockMovement.findMany({
    where,
    take,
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
    // A part that is only sold inside an offer is ordered with its main item (orderWith): asking
    // about the camera must still show the card that has to come in the same box.
    .filter((line) => !opts.sku || line.sku === opts.sku || line.orderWith === opts.sku)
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
