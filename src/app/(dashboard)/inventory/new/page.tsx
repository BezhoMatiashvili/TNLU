import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ProductForm } from "@/components/inventory/product-form";

export default function NewProductPage() {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/inventory" className="text-xs text-accent hover:underline">
          ← Inventory
        </Link>
        <h1 className="text-lg font-semibold">Add product</h1>
        <p className="text-sm text-foreground-muted">
          Everything here is what the bot will tell customers, so write the name and
          description the way you would say them in chat. Stock entered now is recorded as
          the first count in the ledger.
        </p>
      </div>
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
