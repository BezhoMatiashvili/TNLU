-- AlterTable
ALTER TABLE "competitor_ad" ADD COLUMN     "analysisVersion" INTEGER,
ADD COLUMN     "archive" JSONB,
ADD COLUMN     "cards" JSONB,
ADD COLUMN     "conceptId" TEXT,
ADD COLUMN     "flags" JSONB,
ADD COLUMN     "landingDomain" TEXT,
ADD COLUMN     "teardown" JSONB,
ADD COLUMN     "teardownAt" TIMESTAMP(3),
ADD COLUMN     "teardownModel" TEXT,
ADD COLUMN     "visualHash" TEXT;

-- AlterTable
ALTER TABLE "competitor_keyword" ADD COLUMN     "lastAdvertiserCount" INTEGER,
ADD COLUMN     "lastComplete" BOOLEAN,
ADD COLUMN     "lastFullWalkAt" TIMESTAMP(3),
ADD COLUMN     "lastReadCount" INTEGER,
ADD COLUMN     "runs" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "competitor_page" ADD COLUMN     "coverage" JSONB,
ADD COLUMN     "details" JSONB,
ADD COLUMN     "detailsAt" TIMESTAMP(3),
ADD COLUMN     "discoveredVia" TEXT,
ADD COLUMN     "lastCompleteAt" TIMESTAMP(3),
ADD COLUMN     "profile" JSONB,
ADD COLUMN     "profileAt" TIMESTAMP(3),
ADD COLUMN     "profileModel" TEXT;

-- CreateTable
CREATE TABLE "competitor_page_day" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "activeAds" INTEGER NOT NULL,
    "cameraAds" INTEGER,
    "newAds" INTEGER NOT NULL,
    "stoppedAds" INTEGER NOT NULL,
    "likeCount" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_page_day_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_concept" (
    "id" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "visualHash" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'ad_library',
    "adCount" INTEGER NOT NULL DEFAULT 1,
    "activeAdCount" INTEGER NOT NULL DEFAULT 0,
    "launches" INTEGER NOT NULL DEFAULT 1,
    "firstStart" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "spanDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "maxCollation" INTEGER,
    "tier" TEXT,
    "score" DOUBLE PRECISION,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "competitor_concept_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_customer_voice" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "outcomeTier" TEXT NOT NULL,
    "productType" TEXT,
    "objections" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "useCases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "probabilities" JSONB,
    "sourceAnalyzedAt" TIMESTAMP(3) NOT NULL,
    "model" TEXT NOT NULL,
    "labeledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_customer_voice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_thread" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "productSku" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "advisor_thread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_message" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'done',
    "steps" JSONB,
    "playbook" JSONB,
    "checks" JSONB,
    "model" TEXT,
    "costUsd" DOUBLE PRECISION,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "advisor_message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "competitor_ad_check" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'running',
    "productSku" TEXT NOT NULL,
    "primaryText" TEXT,
    "headline" TEXT,
    "cta" TEXT,
    "mediaKind" TEXT,
    "mediaFile" TEXT,
    "measurements" JSONB,
    "frames" JSONB,
    "reading" JSONB,
    "decisions" JSONB,
    "scorecard" JSONB,
    "steps" JSONB,
    "model" TEXT,
    "costUsd" DOUBLE PRECISION,
    "error" TEXT,

    CONSTRAINT "competitor_ad_check_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_capability" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "code" INTEGER,
    "subcode" INTEGER,
    "message" TEXT,
    "fbtraceId" TEXT,
    "apiVersionServed" TEXT,
    "fieldsMissing" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "detail" JSONB,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meta_capability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_creative_stat" (
    "id" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "pageId" TEXT,
    "videoId" TEXT,
    "videoLengthSec" DOUBLE PRECISION,
    "impressions" INTEGER NOT NULL,
    "reach" INTEGER,
    "frequency" DOUBLE PRECISION,
    "spend" DOUBLE PRECISION NOT NULL,
    "clicks" INTEGER,
    "inlineLinkClicks" INTEGER,
    "plays" INTEGER,
    "views3s" INTEGER,
    "thruplays" INTEGER,
    "p25" INTEGER,
    "p50" INTEGER,
    "p75" INTEGER,
    "p95" INTEGER,
    "p100" INTEGER,
    "views15s" INTEGER,
    "views30s" INTEGER,
    "avgWatchSec" DOUBLE PRECISION,
    "costPerThruplay" DOUBLE PRECISION,
    "curve" JSONB,
    "rankings" JSONB,
    "byPlacement" JSONB,
    "igMediaId" TEXT,
    "igLikes" INTEGER,
    "igComments" INTEGER,
    "firstDay" TIMESTAMP(3),
    "lastDay" TIMESTAMP(3),
    "raw" JSONB,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_creative_stat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "competitor_page_day_pageId_day_key" ON "competitor_page_day"("pageId", "day");

-- CreateIndex
CREATE INDEX "competitor_concept_tier_idx" ON "competitor_concept"("tier");

-- CreateIndex
CREATE UNIQUE INDEX "competitor_concept_pageId_visualHash_key" ON "competitor_concept"("pageId", "visualHash");

-- CreateIndex
CREATE UNIQUE INDEX "competitor_customer_voice_conversationId_key" ON "competitor_customer_voice"("conversationId");

-- CreateIndex
CREATE INDEX "competitor_customer_voice_productType_idx" ON "competitor_customer_voice"("productType");

-- CreateIndex
CREATE INDEX "advisor_thread_updatedAt_idx" ON "advisor_thread"("updatedAt");

-- CreateIndex
CREATE INDEX "advisor_message_threadId_createdAt_idx" ON "advisor_message"("threadId", "createdAt");

-- CreateIndex
CREATE INDEX "competitor_ad_check_createdAt_idx" ON "competitor_ad_check"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "meta_capability_source_key" ON "meta_capability"("source");

-- CreateIndex
CREATE UNIQUE INDEX "ad_creative_stat_adId_key" ON "ad_creative_stat"("adId");

-- CreateIndex
CREATE INDEX "ad_creative_stat_pageId_idx" ON "ad_creative_stat"("pageId");

-- CreateIndex
CREATE INDEX "competitor_ad_conceptId_idx" ON "competitor_ad"("conceptId");

-- CreateIndex
CREATE INDEX "competitor_ad_visualHash_idx" ON "competitor_ad"("visualHash");

-- AddForeignKey
ALTER TABLE "competitor_page_day" ADD CONSTRAINT "competitor_page_day_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "competitor_page"("pageId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "competitor_ad" ADD CONSTRAINT "competitor_ad_conceptId_fkey" FOREIGN KEY ("conceptId") REFERENCES "competitor_concept"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "advisor_message" ADD CONSTRAINT "advisor_message_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "advisor_thread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing readings were produced by the original AdReading schema.
UPDATE "competitor_ad" SET "analysisVersion" = 1 WHERE "analysis" IS NOT NULL;
