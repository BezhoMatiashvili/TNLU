import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { OfferForm } from "@/components/offers/offer-form";
import { OfferActions } from "@/components/offers/offer-actions";
import { ProductImagesManager } from "@/components/inventory/product-images-manager";
import { formatNumber, timeAgo } from "@/lib/analytics/format";
import { isUuid, MAX_IMAGES_PER_PRODUCT } from "@/lib/inventory/images";
import { getOffer, listOfferPartChoices } from "@/lib/offers/offers";

export default async function OfferDetailPage(props: PageProps<"/offers/[offerId]">) {
  const { offerId } = await props.params;
  const [offer, choices] = await Promise.all([isUuid(offerId) ? getOffer(offerId) : null, listOfferPartChoices()]);
  if (!offer) notFound();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/offers", label: "Offers" }}
        title={offer.name}
        badges={
          <>
            <Badge className="font-mono">{offer.sku}</Badge>
            <Badge variant={offer.isActive ? "success" : "neutral"}>{offer.isActive ? "On" : "Off"}</Badge>
            <Badge variant={offer.availableSets > 0 ? "success" : "critical"}>
              {formatNumber(offer.availableSets)} {offer.availableSets === 1 ? "set" : "sets"} in stock
            </Badge>
          </>
        }
        description={
          <>
            {offer.nameKa ? `${offer.nameKa} · ` : ""}
            {formatNumber(offer.salePriceGel)} ₾{offer.freeDelivery ? " · free delivery" : ""} · updated{" "}
            {timeAgo(offer.updatedAt)}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent>
            <OfferForm
              mode="edit"
              offerId={offer.id}
              choices={choices}
              initial={{
                sku: offer.sku,
                name: offer.name,
                nameKa: offer.nameKa ?? "",
                description: offer.description ?? "",
                salePriceGel: String(offer.salePriceGel),
                aliases: offer.aliases.join("\n"),
                freeDelivery: offer.freeDelivery,
                isActive: offer.isActive,
                parts: offer.parts.map((part) => ({ productId: part.productId, quantity: String(part.quantity) })),
              }}
            />
          </CardContent>
        </Card>

        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Stock of what is inside</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm">
              {offer.parts.map((part) => (
                <div key={part.productId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <Link
                    href={`/inventory/${part.productId}`}
                    className="-my-2 inline-flex min-h-10 items-center text-accent hover:underline sm:my-0 sm:min-h-0"
                  >
                    {part.quantity > 1 ? `${part.quantity} × ` : ""}
                    {part.name}
                  </Link>
                  <span className="tabular-nums text-foreground-muted">
                    {formatNumber(part.stockQty)} in stock{part.isActive ? "" : " · not sold alone"}
                  </span>
                </div>
              ))}
              <p className="text-xs text-foreground-muted">
                The scarcest part sets how many offers can be sold. Restock parts from Purchasing or Inventory —
                an offer is never counted or purchased itself.
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Photos</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {offer.images.length === 0 && (
                <p className="text-xs text-foreground-muted">
                  No photos of its own, so the bot sends the photos of {offer.parts[0]?.name ?? "its main product"}.
                  Upload a photo of the whole set to use that instead.
                </p>
              )}
              <ProductImagesManager
                productId={offer.id}
                images={offer.images.map((image) => ({
                  id: image.id,
                  width: image.width,
                  height: image.height,
                  sizeBytes: image.sizeBytes,
                  sortOrder: image.sortOrder,
                }))}
                maxImages={MAX_IMAGES_PER_PRODUCT}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Availability</CardTitle>
            </CardHeader>
            <CardContent>
              <OfferActions offerId={offer.id} isActive={offer.isActive} orderCount={offer.orderCount} />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
