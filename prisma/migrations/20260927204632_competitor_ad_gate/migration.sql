-- AlterTable
ALTER TABLE "competitor_ad" ADD COLUMN     "frames" JSONB,
ADD COLUMN     "measurements" JSONB,
ADD COLUMN     "productType" TEXT,
ADD COLUMN     "realMetrics" JSONB,
ADD COLUMN     "relevance" DOUBLE PRECISION,
ADD COLUMN     "source" TEXT NOT NULL DEFAULT 'ad_library';

-- CreateIndex
CREATE INDEX "competitor_ad_relevance_idx" ON "competitor_ad"("relevance");
