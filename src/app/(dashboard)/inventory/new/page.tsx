import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { ProductForm } from "@/components/inventory/product-form";

export default function NewProductPage() {
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/inventory", label: "Inventory" }}
        title="Add product"
        description={
          <>
            Everything here is what the bot will tell customers, so write the name and
            description the way you would say them in chat. Stock entered now is recorded as
            the first count in the ledger.
          </>
        }
      />
      <Card>
        <CardHeader>
          <CardTitle>Product details</CardTitle>
        </CardHeader>
        <CardContent>
          <ProductForm mode="create" />
        </CardContent>
      </Card>
    </div>
  );
}
