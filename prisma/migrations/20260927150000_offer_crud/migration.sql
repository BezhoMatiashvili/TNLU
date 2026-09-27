-- AlterTable
ALTER TABLE "order_item" ADD COLUMN     "bundleContents" JSONB;

-- AlterTable
ALTER TABLE "product" ADD COLUMN     "archivedAt" TIMESTAMP(3);

