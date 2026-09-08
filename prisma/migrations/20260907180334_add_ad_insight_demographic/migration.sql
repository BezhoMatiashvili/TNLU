-- CreateTable
CREATE TABLE "ad_insight_demographic" (
    "id" TEXT NOT NULL,
    "adId" TEXT NOT NULL,
    "adsetId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "adAccountId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "ageRange" TEXT NOT NULL,
    "gender" TEXT NOT NULL,
    "publisherPlatform" TEXT NOT NULL,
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

    CONSTRAINT "ad_insight_demographic_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ad_insight_demographic_date_idx" ON "ad_insight_demographic"("date");

-- CreateIndex
CREATE UNIQUE INDEX "ad_insight_demographic_adId_date_ageRange_gender_publisherP_key" ON "ad_insight_demographic"("adId", "date", "ageRange", "gender", "publisherPlatform");

-- AddForeignKey
ALTER TABLE "ad_insight_demographic" ADD CONSTRAINT "ad_insight_demographic_adId_fkey" FOREIGN KEY ("adId") REFERENCES "ad"("adId") ON DELETE RESTRICT ON UPDATE CASCADE;
