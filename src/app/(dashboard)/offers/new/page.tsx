import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { OfferForm } from "@/components/offers/offer-form";
import { listOfferPartChoices } from "@/lib/offers/offers";

export default async function NewOfferPage() {
  const choices = await listOfferPartChoices();
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/offers", label: "Offers" }}
        title="New offer"
        description={
          <>
            Pick what goes in the set and the price for all of it. The bot pitches it to anyone interested in
            what is inside, and each sale takes every part out of stock.
          </>
        }
      />
      <Card>
        <CardHeader>
          <CardTitle>Offer details</CardTitle>
        </CardHeader>
        <CardContent>
          <OfferForm mode="create" choices={choices} />
        </CardContent>
      </Card>
    </div>
  );
}
