-- AlterTable
ALTER TABLE "conversation" ADD COLUMN     "messagesSyncedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "conversation_label" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "productInterest" TEXT,
    "answers" JSONB,
    "orderFacts" JSONB NOT NULL,
    "factsHash" TEXT NOT NULL,
    "lastMessageAt" TIMESTAMP(3) NOT NULL,
    "messageCount" INTEGER NOT NULL,
    "customerMessageCount" INTEGER NOT NULL,
    "model" TEXT,
    "costUsd" DECIMAL(10,6),
    "source" TEXT NOT NULL,
    "labeledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conversation_label_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "conversation_label_conversationId_key" ON "conversation_label"("conversationId");

-- CreateIndex
CREATE INDEX "conversation_label_category_lastMessageAt_idx" ON "conversation_label"("category", "lastMessageAt");

-- CreateIndex
CREATE INDEX "conversation_label_lastMessageAt_idx" ON "conversation_label"("lastMessageAt");

-- AddForeignKey
ALTER TABLE "conversation_label" ADD CONSTRAINT "conversation_label_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversation"("conversationId") ON DELETE CASCADE ON UPDATE CASCADE;

