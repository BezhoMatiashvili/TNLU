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
