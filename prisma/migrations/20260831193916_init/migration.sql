-- CreateTable
CREATE TABLE "fb_page" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "website" TEXT,
    "about" TEXT,
    "fanCount" INTEGER,
    "followersCount" INTEGER,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fb_page_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_snapshot" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "fanCount" INTEGER NOT NULL,
    "followersCount" INTEGER NOT NULL,
    "rawJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_snapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_insight_daily" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "metric" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "value" DECIMAL(65,30) NOT NULL,
    "rawJson" JSONB NOT NULL,

    CONSTRAINT "page_insight_daily_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_account" (
    "id" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "businessId" TEXT,
    "name" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "timezoneName" TEXT NOT NULL,
    "accountStatus" INTEGER NOT NULL,
    "isDedicatedTnlu" BOOLEAN NOT NULL DEFAULT false,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ad_account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "objective" TEXT,
    "dailyBudget" DECIMAL(65,30),
    "lifetimeBudget" DECIMAL(65,30),
    "startTime" TIMESTAMP(3),
    "stopTime" TIMESTAMP(3),
    "autoMatched" BOOLEAN NOT NULL DEFAULT false,
    "manualOverride" BOOLEAN,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_set" (
    "id" TEXT NOT NULL,
    "adsetId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "dailyBudget" DECIMAL(65,30),
    "targetingJson" JSONB,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ad_set_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad" (
    "id" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "adsetId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "creativeId" TEXT,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ad_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_insight_daily" (
    "id" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "adsetId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "spend" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "reach" INTEGER,
    "cpc" DECIMAL(65,30),
    "cpm" DECIMAL(65,30),
    "ctr" DECIMAL(65,30),
    "actionsJson" JSONB,
    "leadsCount" INTEGER,
    "costPerLead" DECIMAL(65,30),
    "rawJson" JSONB NOT NULL,

    CONSTRAINT "ad_insight_daily_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "formName" TEXT,
    "campaignId" TEXT,
    "adId" TEXT,
    "createdTime" TIMESTAMP(3) NOT NULL,
    "fullName" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "hasContactInfo" BOOLEAN NOT NULL,
    "rawFieldData" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'new',
    "notes" TEXT,
    "rawJson" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversation" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'facebook',
    "participantName" TEXT,
    "participantPsid" TEXT,
    "updatedTime" TIMESTAMP(3) NOT NULL,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "snippet" TEXT,
    "botEnabled" BOOLEAN NOT NULL DEFAULT false,
    "rawJson" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "senderId" TEXT,
    "senderName" TEXT,
    "senderType" TEXT NOT NULL,
    "messageText" TEXT,
    "createdTime" TIMESTAMP(3) NOT NULL,
    "rawJson" JSONB NOT NULL,

    CONSTRAINT "message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bot_reply_attempt" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "replyingToMessageId" TEXT NOT NULL,
    "sentMessageId" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_reply_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "write_action_log" (
    "id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "actionType" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "requestedPayload" JSONB NOT NULL,
    "previousValue" JSONB,
    "newValue" JSONB,
    "metaResponse" JSONB,
    "status" TEXT NOT NULL,
    "dryRun" BOOLEAN NOT NULL DEFAULT true,
    "confirmed" BOOLEAN NOT NULL DEFAULT false,
    "errorMessage" TEXT,
    "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "write_action_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_run" (
    "id" TEXT NOT NULL,
    "syncType" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'running',
    "recordsSynced" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "rawLog" JSONB,

    CONSTRAINT "sync_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_setting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "app_setting_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "fb_page_pageId_key" ON "fb_page"("pageId");

-- CreateIndex
CREATE UNIQUE INDEX "page_snapshot_pageId_date_key" ON "page_snapshot"("pageId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "page_insight_daily_pageId_date_metric_period_key" ON "page_insight_daily"("pageId", "date", "metric", "period");

-- CreateIndex
CREATE UNIQUE INDEX "ad_account_adAccountId_key" ON "ad_account"("adAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_campaignId_key" ON "campaign"("campaignId");

-- CreateIndex
CREATE INDEX "campaign_adAccountId_idx" ON "campaign"("adAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "ad_set_adsetId_key" ON "ad_set"("adsetId");

-- CreateIndex
CREATE INDEX "ad_set_campaignId_idx" ON "ad_set"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "ad_adId_key" ON "ad"("adId");

-- CreateIndex
CREATE INDEX "ad_adsetId_idx" ON "ad"("adsetId");

-- CreateIndex
CREATE INDEX "ad_insight_daily_date_idx" ON "ad_insight_daily"("date");

-- CreateIndex
CREATE UNIQUE INDEX "ad_insight_daily_adId_date_key" ON "ad_insight_daily"("adId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "lead_leadId_key" ON "lead"("leadId");

-- CreateIndex
CREATE INDEX "lead_createdTime_idx" ON "lead"("createdTime");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_conversationId_key" ON "conversation"("conversationId");

-- CreateIndex
CREATE INDEX "conversation_updatedTime_idx" ON "conversation"("updatedTime");

-- CreateIndex
CREATE UNIQUE INDEX "message_messageId_key" ON "message"("messageId");

-- CreateIndex
CREATE INDEX "message_conversationId_createdTime_idx" ON "message"("conversationId", "createdTime");

-- CreateIndex
CREATE UNIQUE INDEX "bot_reply_attempt_conversationId_replyingToMessageId_key" ON "bot_reply_attempt"("conversationId", "replyingToMessageId");

-- CreateIndex
CREATE INDEX "write_action_log_performedAt_idx" ON "write_action_log"("performedAt");

-- CreateIndex
CREATE INDEX "sync_run_syncType_startedAt_idx" ON "sync_run"("syncType", "startedAt");

-- AddForeignKey
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_adAccountId_fkey" FOREIGN KEY ("adAccountId") REFERENCES "ad_account"("adAccountId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ad_set" ADD CONSTRAINT "ad_set_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaign"("campaignId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ad" ADD CONSTRAINT "ad_adsetId_fkey" FOREIGN KEY ("adsetId") REFERENCES "ad_set"("adsetId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ad_insight_daily" ADD CONSTRAINT "ad_insight_daily_adId_fkey" FOREIGN KEY ("adId") REFERENCES "ad"("adId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message" ADD CONSTRAINT "message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversation"("conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;
