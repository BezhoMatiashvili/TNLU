import { prisma } from "../../src/lib/db";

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
  const types = ["page", "ads", "leads", "conversations"];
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
  const products = await prisma.product.findMany({
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    select: { sku: true, name: true, nameKa: true, salePriceGel: true, stockQty: true, isActive: true, category: true },
  });
  return products.map((product) => ({
    ...product,
    salePriceGel: Number(product.salePriceGel),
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

  // Cancelled orders are excluded from every total, exactly as their stock is given
  // back — the money view and the shelf view must never disagree.
  const live = orders.filter((order) => order.status !== "cancelled");
  const byProduct = new Map<string, { name: string; units: number; valueGel: number }>();
  for (const order of live) {
    for (const item of order.items) {
      const entry = byProduct.get(item.product.sku) ?? { name: item.product.name, units: 0, valueGel: 0 };
      entry.units += item.quantity;
      entry.valueGel += item.quantity * Number(item.unitPriceGel);
      byProduct.set(item.product.sku, entry);
    }
  }

  return {
    windowDays: days,
    ordersBooked: live.length,
    ordersCancelled: orders.length - live.length,
    ordersPending: orders.filter((order) => order.status === "pending").length,
    ordersDelivered: orders.filter((order) => order.status === "delivered").length,
    valueBookedGel: Math.round(live.reduce((sum, order) => sum + Number(order.totalGel), 0) * 100) / 100,
    byProduct: [...byProduct.entries()].map(([sku, value]) => ({ sku, ...value })),
  };
}
