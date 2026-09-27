import Image from "next/image";
import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { MobileList, MobileListItem, MobileListMeta } from "@/components/ui/mobile-list";
import { BTN_PRIMARY } from "@/components/ui/styles";
import { OfferActions } from "@/components/offers/offer-actions";
import { formatNumber } from "@/lib/analytics/format";
import { listOffers, type Offer } from "@/lib/offers/offers";

function formatGel(amount: number): string {
  return `${formatNumber(Math.round(amount * 100) / 100)} ₾`;
}

function contentsLine(offer: Offer): string {
  return offer.parts.map((part) => `${part.quantity > 1 ? `${part.quantity} × ` : ""}${part.name}`).join(" + ");
}

/** What the bot does with this offer right now, in one badge. */
function botStatus(offer: Offer): { label: string; variant: "success" | "warning" | "neutral" } {
  if (!offer.isActive) return { label: "Off", variant: "neutral" };
  if (offer.availableSets <= 0) return { label: "Sold out — not offered", variant: "warning" };
  return { label: "Bot is offering it", variant: "success" };
}

function setsVariant(sets: number): "success" | "warning" | "critical" {
  return sets > 3 ? "success" : sets > 0 ? "warning" : "critical";
}

function Thumb({ offer }: { offer: Offer }) {
  return offer.primaryImage ? (
    <Image
      src={`/api/product-images/${offer.primaryImage.id}?v=thumb`}
      alt=""
      width={offer.primaryImage.width}
      height={offer.primaryImage.height}
      unoptimized
      className="h-10 w-10 rounded-md border border-border object-cover"
    />
  ) : (
    <div className="flex h-10 w-10 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-foreground-muted">
      none
    </div>
  );
}

export default async function OffersPage() {
  const offers = await listOffers();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Offers"
        description={
          <>
            Sets of products sold together at one price, such as a camera with a memory card and free delivery.
            The bot leads with an offer whenever a customer wants something inside it. An offer has no stock of
            its own: it is available while every part is in stock, and each sale takes the parts out of
            Inventory.
          </>
        }
        actions={
          <Link href="/offers/new" className={BTN_PRIMARY}>
            New offer
          </Link>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>All offers</CardTitle>
        </CardHeader>
        <CardContent>
          {offers.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              No offers yet. Create one from products you already stock. Parts that are not sold on their
              own, like a memory card, can go inside an offer too.
            </p>
          ) : (
            <>
              {/* Phones: one card per offer, each a link — editing, switching off and deleting live on
                  the offer's own page, since a link card must hold nothing interactive. */}
              <MobileList>
                {offers.map((offer) => {
                  const status = botStatus(offer);
                  return (
                    <MobileListItem
                      key={offer.id}
                      href={`/offers/${offer.id}`}
                      leading={<Thumb offer={offer} />}
                      title={offer.nameKa ?? offer.name}
                      titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                      trailing={formatGel(offer.salePriceGel)}
                    >
                      <div className="line-clamp-2">
                        {contentsLine(offer)}
                        {offer.freeDelivery ? " + free delivery" : ""}
                      </div>
                      <MobileListMeta>
                        <Badge variant={status.variant}>{status.label}</Badge>
                        <Badge variant={setsVariant(offer.availableSets)}>
                          {formatNumber(offer.availableSets)} {offer.availableSets === 1 ? "set" : "sets"}
                        </Badge>
                        <span>
                          {formatNumber(offer.orderCount)} order{offer.orderCount === 1 ? "" : "s"}
                        </span>
                      </MobileListMeta>
                    </MobileListItem>
                  );
                })}
              </MobileList>

              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>Photo</Th>
                    <Th>Offer</Th>
                    <Th>Includes</Th>
                    <Th className="text-right">Price</Th>
                    <Th className="text-right">Sets in stock</Th>
                    <Th>Bot</Th>
                    <Th className="text-right" hideBelow="lg">
                      Orders
                    </Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {offers.map((offer) => {
                    const status = botStatus(offer);
                    return (
                      <Tr key={offer.id}>
                        <Td>
                          <Thumb offer={offer} />
                        </Td>
                        <Td>
                          <Link href={`/offers/${offer.id}`} className="font-medium text-accent hover:underline">
                            {offer.name}
                          </Link>
                          {offer.nameKa && <p className="text-xs text-foreground-muted">{offer.nameKa}</p>}
                        </Td>
                        <Td className="text-foreground-muted">
                          {contentsLine(offer)}
                          {offer.freeDelivery && <span className="block text-xs text-success">+ free delivery</span>}
                        </Td>
                        <Td numeric>
                          {formatGel(offer.salePriceGel)}
                          {offer.partsValueGel > offer.salePriceGel && (
                            <span className="block text-xs text-foreground-muted line-through">
                              {formatGel(offer.partsValueGel)}
                            </span>
                          )}
                        </Td>
                        <Td numeric>
                          <Badge variant={setsVariant(offer.availableSets)}>{formatNumber(offer.availableSets)}</Badge>
                        </Td>
                        <Td>
                          <Badge variant={status.variant}>{status.label}</Badge>
                        </Td>
                        <Td numeric hideBelow="lg">
                          {formatNumber(offer.orderCount)}
                        </Td>
                        <Td>
                          <OfferActions
                            offerId={offer.id}
                            isActive={offer.isActive}
                            orderCount={offer.orderCount}
                            variant="list"
                          />
                        </Td>
                      </Tr>
                    );
                  })}
                </Tbody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
