-- DropIndex
DROP INDEX "bot_reply_attempt_conversationId_replyingToMessageId_key";

-- AlterTable
ALTER TABLE "bot_reply_attempt" ADD COLUMN     "channel" TEXT NOT NULL DEFAULT 'messenger',
ADD COLUMN     "commentId" TEXT,
ADD COLUMN     "errorMessage" TEXT,
ALTER COLUMN "conversationId" DROP NOT NULL;

-- CreateTable
CREATE TABLE "comment" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "parentCommentId" TEXT,
    "authorId" TEXT,
    "authorName" TEXT,
    "message" TEXT,
    "createdTime" TIMESTAMP(3) NOT NULL,
    "botEnabled" BOOLEAN NOT NULL DEFAULT true,
    "rawJson" JSONB NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "comment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "comment_commentId_key" ON "comment"("commentId");

-- CreateIndex
CREATE INDEX "comment_postId_idx" ON "comment"("postId");

-- CreateIndex
CREATE UNIQUE INDEX "bot_reply_attempt_channel_replyingToMessageId_key" ON "bot_reply_attempt"("channel", "replyingToMessageId");
