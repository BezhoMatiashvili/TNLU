import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The page's own shape while it loads: the title, the two switches, then lesson cards. Same chrome
 * as the real thing (PageHeader's 28px title line, Card paddings), so the first paint doesn't jump.
 */
export default function LessonsLoading() {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      <div className="flex flex-col gap-1">
        <div className="flex h-7 items-center">
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-full max-w-xl" />
        </div>
      </div>
      <Card>
        <CardHeader>
          <div className="flex h-5 items-center">
            <Skeleton className="h-3 w-20" />
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
      {[0, 1].map((card) => (
        <Card key={card}>
          <CardHeader>
            <div className="flex h-5 items-center">
              <Skeleton className="h-3 w-40 max-w-full" />
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-40 w-full" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
