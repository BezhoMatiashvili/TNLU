-- CreateTable
CREATE TABLE "conversation_analysis" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "outcomeTier" TEXT NOT NULL,
    "productModel" TEXT,
    "productRaw" TEXT,
    "priceGel" DECIMAL(65,30),
    "quantity" INTEGER,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "hasAddress" BOOLEAN NOT NULL DEFAULT false,
    "demandSummary" TEXT,
    "unmetNeedsJson" JSONB,
    "objectionsJson" JSONB,
    "evidenceQuote" TEXT,
    "evidenceMessageIds" JSONB,
    "confidence" DECIMAL(65,30),
    "modelUsed" TEXT NOT NULL,
    "rawVerdict" JSONB NOT NULL,
    "analyzedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "conversation_analysis_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "conversation_analysis_conversationId_key" ON "conversation_analysis"("conversationId");

-- CreateIndex
CREATE INDEX "conversation_analysis_outcomeTier_idx" ON "conversation_analysis"("outcomeTier");

-- AddForeignKey
ALTER TABLE "conversation_analysis" ADD CONSTRAINT "conversation_analysis_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversation"("conversationId") ON DELETE RESTRICT ON UPDATE CASCADE;
