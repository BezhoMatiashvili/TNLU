"use client";

import { ProductRowActions } from "@/components/inventory/product-row-actions";

/**
 * Deactivating hides the product from the bot but keeps every order and stock
 * movement pointing at it. Deleting is offered only while nothing references the row;
 * a two-click confirm instead of window.confirm (browser dialogs block automation).
 */
export function ProductStatusActions({
  productId,
  isActive,
  canDelete,
}: {
  productId: string;
  isActive: boolean;
  canDelete: boolean;
}) {
  return (
    <ProductRowActions productId={productId} isActive={isActive} canDelete={canDelete} variant="detail" />
  );
}
