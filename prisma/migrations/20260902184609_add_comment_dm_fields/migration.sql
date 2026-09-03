-- AlterTable
ALTER TABLE "bot_reply_attempt" ADD COLUMN     "publicReplyId" TEXT;

-- AlterTable
ALTER TABLE "comment" ADD COLUMN     "platform" TEXT NOT NULL DEFAULT 'facebook';
