import { notFound } from "next/navigation";
import Link from "next/link";
import { PageHeader } from "@/components/ui/page-header";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { ScorecardView } from "@/components/competitors/scorecard-view";
import { getCheck } from "@/lib/competitors/checker";
import { STATS_FEATURES } from "@/lib/competitors/taxonomy";
import { isUuid } from "@/lib/inventory/images";

// Typed by hand: this route is new, so its generated PageProps do not exist until the next build.
type Props = { params: Promise<{ id: string }> };

const FEATURE_LABELS = Object.fromEntries(Object.entries(STATS_FEATURES).map(([k, v]) => [k, v.label]));

export default async function CompetitorCheckResultPage(props: Props) {
  const { id } = await props.params;
  const check = isUuid(id) ? await getCheck(id) : null;
  if (!check) notFound();
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors/check", label: "Pre-flight check" }}
        title="Pre-flight scorecard"
        actions={
          <Link href={`/competitors/check?product=${encodeURIComponent(check.productSku)}`} className={BTN_SECONDARY}>
            Check another draft
          </Link>
        }
      />
      <ScorecardView initial={check} featureLabels={FEATURE_LABELS} />
    </div>
  );
}
