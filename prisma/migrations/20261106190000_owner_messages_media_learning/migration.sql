-- Owner messages, media understanding and learning: four side tables, nothing existing is altered.
-- page_echo (webhook echoes), message_media (photo/voice understanding), bot_lesson + bot_lesson_scan (learning).

-- CreateTable
CREATE TABLE "page_echo" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "conversationId" TEXT,
    "appId" TEXT,
    "metadata" TEXT,
    "hasText" BOOLEAN NOT NULL DEFAULT false,
    "attachments" INTEGER NOT NULL DEFAULT 0,
    "outcome" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_echo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "message_media" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "kind" TEXT NOT NULL,
    "senderType" TEXT NOT NULL,
    "mimeType" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "text" TEXT,
    "details" JSONB,
    "sourceUrl" TEXT,
    "source" TEXT NOT NULL,
    "model" TEXT,
    "costUsd" DECIMAL(10,6),
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "message_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bot_lesson" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "lane" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "sku" TEXT,
    "kind" TEXT NOT NULL,
    "risks" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "conflicts" JSONB,
    "scanId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "ownerMessageIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "ownerQuote" TEXT NOT NULL,
    "customerQuote" TEXT,
    "botSaid" TEXT,
    "relation" TEXT NOT NULL,
    "confidence" DECIMAL(3,2) NOT NULL,
    "seenCount" INTEGER NOT NULL DEFAULT 1,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "edited" BOOLEAN NOT NULL DEFAULT false,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bot_lesson_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bot_lesson_scan" (
    "id" TEXT NOT NULL,
    "turnKey" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "ownerMessageIds" TEXT[],
    "turnAt" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "items" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "errorMessage" TEXT,
    "model" TEXT,
    "costUsd" DECIMAL(10,6),
    "promptVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bot_lesson_scan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "page_echo_messageId_key" ON "page_echo"("messageId");

-- CreateIndex
CREATE INDEX "page_echo_receivedAt_idx" ON "page_echo"("receivedAt");

-- CreateIndex
CREATE INDEX "page_echo_conversationId_receivedAt_idx" ON "page_echo"("conversationId", "receivedAt");

-- CreateIndex
CREATE INDEX "message_media_conversationId_createdAt_idx" ON "message_media"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "message_media_status_createdAt_idx" ON "message_media"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "message_media_messageId_position_key" ON "message_media"("messageId", "position");

-- CreateIndex
CREATE INDEX "bot_lesson_status_createdAt_idx" ON "bot_lesson"("status", "createdAt");

-- CreateIndex
CREATE INDEX "bot_lesson_scanId_idx" ON "bot_lesson"("scanId");

-- CreateIndex
CREATE UNIQUE INDEX "bot_lesson_scan_turnKey_key" ON "bot_lesson_scan"("turnKey");

-- CreateIndex
CREATE INDEX "bot_lesson_scan_turnAt_idx" ON "bot_lesson_scan"("turnAt");

-- CreateIndex
CREATE INDEX "bot_lesson_scan_conversationId_idx" ON "bot_lesson_scan"("conversationId");

-- AddForeignKey
ALTER TABLE "bot_lesson" ADD CONSTRAINT "bot_lesson_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "bot_lesson_scan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

