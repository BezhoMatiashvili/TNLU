import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { CopyButton } from "@/components/competitors/copy-button";
import { listIdeas } from "@/lib/competitors/ideas";
import { humanize } from "@/lib/competitors/labels";

const level = (score: number, levels: string[]) => levels[Math.round(score)] ?? "—";
const HOOK = ["weak", "average", "strong", "excellent"];
const CLARITY = ["unclear", "partly clear", "clear", "crystal clear"];

export default async function CompetitorIdeasPage() {
  const ideas = await listIdeas(20);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors/insights", label: "What makes an ad win" }}
        title="Ad ideas"
        description={<>Ads Gemini 2.5 Pro wrote for our products from winning competitor patterns, each scored by Jev on the scales that separate winners from losers.</>}
      />
      {ideas.length === 0 && <p className="text-sm text-foreground-muted">No ideas yet — write some from the report page or from any competitor ad.</p>}
      {ideas.map((idea) => (
        <Card key={idea.id} id={idea.id}>
          <CardHeader>
            <CardTitle>
              {idea.productSku} · {idea.createdAt.toLocaleString()}
              {idea.sourceAdId && (
                <>
                  {" "}
                  ·{" "}
                  <Link href={`/competitors/ads/${idea.sourceAdId}`} className="text-accent hover:underline">
                    from a competitor ad
                  </Link>
                </>
              )}
              {idea.instructions ? ` · “${idea.instructions}”` : ""}
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 lg:grid-cols-3">
            {idea.variants.map((v, i) => (
              <div key={i} className="flex flex-col gap-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="font-medium">{v.name}</span>
                  <Badge>{v.cta.replace(/_/g, " ").toLowerCase()}</Badge>
                </div>
                {v.jev?.unsupportedClaim !== undefined && v.jev.unsupportedClaim >= 0.5 && (
                  <p className="rounded-md bg-critical/10 px-2 py-1 text-xs text-critical">
                    Jev: this may promise something our product facts don&apos;t back ({Math.round(v.jev.unsupportedClaim * 100)}%) — check before using.
                  </p>
                )}
                {v.jev && (
                  <div className="flex flex-wrap gap-1 text-xs">
                    <Badge variant={v.jev.hookStrength >= 2 ? "success" : "warning"}>hook {level(v.jev.hookStrength, HOOK)}</Badge>
                    <Badge variant={v.jev.offerClarity >= 2 ? "success" : "warning"}>offer {level(v.jev.offerClarity, CLARITY)}</Badge>
                    <Badge variant={v.jev.localFeel >= 0.5 ? "success" : "warning"}>local {Math.round(v.jev.localFeel * 100)}%</Badge>
                    <Badge>{humanize(v.jev.hookType)}</Badge>
                  </div>
                )}
                <p className="text-sm font-medium">{v.headline}</p>
                <p className="text-sm whitespace-pre-line [overflow-wrap:anywhere]">{v.primaryText}</p>
                <div className="flex gap-2">
                  <CopyButton text={v.primaryText} label="Copy text" />
                  <CopyButton text={v.headline} label="Copy headline" />
                </div>
                <details className="text-sm">
                  <summary className="cursor-pointer text-foreground-muted">Creative brief{v.videoScript ? " & video script" : ""}</summary>
                  <p className="mt-1 whitespace-pre-line">{v.creativeBrief}</p>
                  {v.videoScript && <p className="mt-2 whitespace-pre-line text-foreground-muted">{v.videoScript}</p>}
                </details>
                <p className="text-xs text-foreground-muted">
                  <span className="font-medium">Why: </span>
                  {v.whyItShouldWin}
                </p>
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
