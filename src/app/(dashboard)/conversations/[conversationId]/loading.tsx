import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export default function ConversationDetailLoading() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-6 w-48" />
      <Skeleton className="h-4 w-56 max-w-full" />
      <Skeleton className="h-6 w-64 max-w-full" />
      <Card>
        <CardHeader>
          <Skeleton className="h-4 w-40" />
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className={`h-10 ${i % 2 === 0 ? "w-2/3" : "ml-auto w-1/2"}`} />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
