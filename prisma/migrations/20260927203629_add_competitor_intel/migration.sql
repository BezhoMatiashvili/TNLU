-- CreateTable
CREATE TABLE "competitor_page" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "profileUrl" TEXT,
    "pictureUrl" TEXT,
    "likeCount" INTEGER,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'candidate',
    "statusSource" TEXT NOT NULL DEFAULT 'auto',
    "relevance" DOUBLE PRECISION,
    "relevanceReason" TEXT,
    "sells" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "activeAdCount" INTEGER,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastPageScanAt" TIMESTAMP(3),
    "classifiedAt" TIMESTAMP(3),

    CONSTRAINT "competitor_page_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_ad" (
    "id" TEXT NOT NULL,
    "adArchiveId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "collationId" TEXT,
    "collationCount" INTEGER,
    "startDate" TIMESTAMP(3) NOT NULL,
    "lastDeliveryDate" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "stoppedAt" TIMESTAMP(3),
    "platforms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "displayFormat" TEXT,
    "ctaType" TEXT,
    "ctaText" TEXT,
    "title" TEXT,
    "body" TEXT,
    "linkUrl" TEXT,
    "linkDescription" TEXT,
    "media" JSONB NOT NULL,
    "thumb" BYTEA,
    "matchedKeywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rawSnapshot" JSONB NOT NULL,
    "score" DOUBLE PRECISION,
    "tier" TEXT,
    "scoreDetail" JSONB,
    "analysis" JSONB,
    "analysisModel" TEXT,
    "analyzedAt" TIMESTAMP(3),
    "analysisError" TEXT,

    CONSTRAINT "competitor_ad_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_keyword" (
    "id" TEXT NOT NULL,
    "term" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'seed',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastRunAt" TIMESTAMP(3),
    "lastResultCount" INTEGER,
    "competitorHits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_keyword_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_scan_run" (
    "id" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "requests" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB,
    "log" JSONB,
    "error" TEXT,

    CONSTRAINT "competitor_scan_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_insight" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "model" TEXT NOT NULL,
    "adCount" INTEGER NOT NULL,
    "stats" JSONB NOT NULL,
    "report" JSONB NOT NULL,

    CONSTRAINT "competitor_insight_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_ad_idea" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceAdId" TEXT,
    "productSku" TEXT,
    "model" TEXT NOT NULL,
    "instructions" TEXT,
    "variants" JSONB NOT NULL,

    CONSTRAINT "competitor_ad_idea_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "competitor_page_pageId_key" ON "competitor_page"("pageId");

-- CreateIndex
CREATE INDEX "competitor_page_status_idx" ON "competitor_page"("status");

-- CreateIndex
CREATE UNIQUE INDEX "competitor_ad_adArchiveId_key" ON "competitor_ad"("adArchiveId");

-- CreateIndex
CREATE INDEX "competitor_ad_pageId_idx" ON "competitor_ad"("pageId");

-- CreateIndex
CREATE INDEX "competitor_ad_tier_idx" ON "competitor_ad"("tier");

-- CreateIndex
CREATE INDEX "competitor_ad_isActive_idx" ON "competitor_ad"("isActive");

-- CreateIndex
CREATE UNIQUE INDEX "competitor_keyword_term_key" ON "competitor_keyword"("term");

-- CreateIndex
CREATE INDEX "competitor_scan_run_startedAt_idx" ON "competitor_scan_run"("startedAt");

-- CreateIndex
CREATE INDEX "competitor_ad_idea_createdAt_idx" ON "competitor_ad_idea"("createdAt");

-- AddForeignKey
ALTER TABLE "competitor_ad" ADD CONSTRAINT "competitor_ad_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "competitor_page"("pageId") ON DELETE CASCADE ON UPDATE CASCADE;
