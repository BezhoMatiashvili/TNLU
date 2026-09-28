import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { CopyButton } from "@/components/competitors/copy-button";
import { listIdeas, type IdeaJev } from "@/lib/competitors/ideas";
import { humanize } from "@/lib/competitors/labels";

const level = (score: number, levels: string[]) => levels[Math.round(score)] ?? "—";
const HOOK = ["weak", "average", "strong", "excellent"];
const CLARITY = ["unclear", "partly clear", "clear", "crystal clear"];

/** Jev's truth checks against our product facts (older ideas only have unsupportedClaim). */
function truthWarnings(jev: IdeaJev | undefined): string[] {
  if (!jev) return [];
  const out: string[] = [];
  if ((jev.unsupportedClaim ?? 0) >= 0.5) out.push(`this may promise something our product facts don't back (${Math.round(jev.unsupportedClaim! * 100)}%)`);
  if ((jev.borrowsOtherProduct ?? 0) >= 0.5) out.push(`this may claim another product's feature (${Math.round(jev.borrowsOtherProduct! * 100)}%)`);
  if ((jev.unconfirmedTerm ?? 0) >= 0.5) out.push(`this relies on a term you have not confirmed yet (${Math.round(jev.unconfirmedTerm! * 100)}%)`);
  return out;
}

function Scale({ label, value }: { label: string; value: number }) {
  return <Badge variant={value >= 2 ? "success" : value >= 1.5 ? "accent" : "warning"}>{label} {value.toFixed(1)}/3</Badge>;
}

export default async function CompetitorIdeasPage() {
  const ideas = await listIdeas(20);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors/insights", label: "What makes an ad win" }}
        title="Ad ideas"
        description={<>Ads written for our products from winning competitor patterns, each scored by Jev on the scales that separate winners from losers and checked against our product facts.</>}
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
                {truthWarnings(v.jev).map((w) => (
                  <p key={w} className="rounded-md bg-critical/10 px-2 py-1 text-xs text-critical">
                    Jev: {w} — check before using.
                  </p>
                ))}
                {v.jev && v.jev.thumbStop !== undefined && (
                  <div className="flex flex-wrap gap-1 text-xs">
                    <Scale label="thumb-stop" value={v.jev.thumbStop} />
                    {v.jev.hookRelevance !== undefined && <Scale label="relevance" value={v.jev.hookRelevance} />}
                    {v.jev.nativeGeorgianQuality !== undefined && <Scale label="native Georgian" value={v.jev.nativeGeorgianQuality} />}
                    {v.jev.offerStrength !== undefined && <Scale label="offer" value={v.jev.offerStrength} />}
                    {v.jev.ctaClarity !== undefined && <Scale label="CTA" value={v.jev.ctaClarity} />}
                  </div>
                )}
                {v.jev && v.jev.thumbStop === undefined && v.jev.hookStrength !== undefined && (
                  <div className="flex flex-wrap gap-1 text-xs">
                    <Badge variant={v.jev.hookStrength >= 2 ? "success" : "warning"}>hook {level(v.jev.hookStrength, HOOK)}</Badge>
                    {v.jev.offerClarity !== undefined && <Badge variant={v.jev.offerClarity >= 2 ? "success" : "warning"}>offer {level(v.jev.offerClarity, CLARITY)}</Badge>}
                    {v.jev.localFeel !== undefined && <Badge variant={v.jev.localFeel >= 0.5 ? "success" : "warning"}>local {Math.round(v.jev.localFeel * 100)}%</Badge>}
                    {v.jev.hookType && <Badge>{humanize(v.jev.hookType)}</Badge>}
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
