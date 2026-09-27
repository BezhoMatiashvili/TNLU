-- AlterTable
ALTER TABLE "product" ADD COLUMN     "freeDelivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'item';

-- CreateTable
CREATE TABLE "bundle_component" (
    "id" TEXT NOT NULL,
    "bundleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "bundle_component_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bundle_component_productId_idx" ON "bundle_component"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "bundle_component_bundleId_productId_key" ON "bundle_component"("bundleId", "productId");

-- CreateIndex
CREATE INDEX "product_kind_idx" ON "product"("kind");

-- AddForeignKey
ALTER TABLE "bundle_component" ADD CONSTRAINT "bundle_component_bundleId_fkey" FOREIGN KEY ("bundleId") REFERENCES "product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bundle_component" ADD CONSTRAINT "bundle_component_productId_fkey" FOREIGN KEY ("productId") REFERENCES "product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

