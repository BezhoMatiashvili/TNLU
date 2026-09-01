-- AlterTable
ALTER TABLE "ad" ADD COLUMN     "postId" TEXT;

-- CreateTable
CREATE TABLE "post" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "pageId" TEXT NOT NULL,
    "message" TEXT,
    "createdTime" TIMESTAMP(3),
    "permalinkUrl" TEXT,
    "statusType" TEXT,
    "rawJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "post_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "post_postId_key" ON "post"("postId");
