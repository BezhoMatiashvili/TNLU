import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { CreditNotice } from "@/components/competitors/credit-notice";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { CheckerForm } from "@/components/competitors/checker-form";
import { listChecks } from "@/lib/competitors/checker";
import { productChoices } from "@/lib/competitors/ideas";

// Typed by hand: this route is new, so its generated PageProps do not exist until the next build.
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const VERDICT_VARIANT = { ready: "success", fix_first: "warning", blocked: "critical" } as const;
const VERDICT_LABEL = { ready: "Ready", fix_first: "Fix first", blocked: "Blocked" } as const;

/** Pre-flight check: a draft ad judged like competitor ads and compared with what wins — before money is spent. */
export default async function CompetitorCheckPage(props: Props) {
  const params = await props.searchParams;
  const [products, checks] = await Promise.all([productChoices(), listChecks(20)]);
  const product = typeof params.product === "string" ? params.product : null;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title="Pre-flight check"
        description={
          <>
            Upload a draft ad before spending on it. It is read and judged exactly like competitor ads, compared with what wins for that product,
            checked against our product facts, and you get a verdict with the fixes that matter most — in Georgian.
          </>
        }
        actions={
          <Link href="/competitors/advisor" className={BTN_SECONDARY}>
            Ask the advisor
          </Link>
        }
      />
      <CreditNotice />
      <Card>
        <CardHeader>
          <CardTitle>Draft ad</CardTitle>
        </CardHeader>
        <CardContent>
          <CheckerForm products={products.map((p) => ({ sku: p.sku, label: `${p.nameKa ?? p.name} — ${p.salePriceGel} ₾` }))} defaultSku={product} />
        </CardContent>
      </Card>
      {checks.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Earlier checks</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y divide-border">
              {checks.map((c) => (
                <li key={c.id}>
                  <Link href={`/competitors/check/${c.id}`} className="-mx-2 flex min-h-12 items-center gap-3 rounded-md px-2 py-2 hover:bg-border/40">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{c.title}</span>
                      <span className="text-xs text-foreground-muted">
                        {c.productSku} · {c.mediaKind ?? "text"} · {new Date(c.createdAt).toLocaleString()}
                      </span>
                    </span>
                    {c.status === "running" && <Badge variant="accent">checking</Badge>}
                    {c.status === "error" && <Badge variant="critical">error</Badge>}
                    {c.verdict && <Badge variant={VERDICT_VARIANT[c.verdict]}>{VERDICT_LABEL[c.verdict]} · {c.scorePct}%</Badge>}
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
