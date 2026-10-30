import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * Every page in the dashboard group without a loading.tsx of its own inherits this one
 * (Settings among them), so it is a generic page shape rather than Home's: a title bar and two
 * cards. Home renders its shell at once and streams its own per-section skeletons, so this only
 * flashes there during navigation.
 *
 * Same chrome as the real thing — PageHeader's h1 line (28px) and description line, Card
 * paddings — so the first paint doesn't jump.
 */
export default function DashboardLoading() {
  return (
    <div className="flex flex-col gap-4 md:gap-6" aria-hidden>
      <div className="flex flex-col gap-1">
        <div className="flex h-7 items-center">
          <Skeleton className="h-5 w-40" />
        </div>
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-72 max-w-full" />
        </div>
      </div>
      {[0, 1].map((card) => (
        <Card key={card}>
          <CardHeader>
            <div className="flex h-5 items-center">
              <Skeleton className="h-3 w-36 max-w-full" />
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex h-5 items-center">
              <Skeleton className="h-3 w-3/4" />
            </div>
            <Skeleton className="h-[160px] w-full" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
