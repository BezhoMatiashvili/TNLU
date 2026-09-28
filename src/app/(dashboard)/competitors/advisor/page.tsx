import Link from "next/link";
import { PageHeader } from "@/components/ui/page-header";
import { CreditNotice } from "@/components/competitors/credit-notice";
import { BTN_SECONDARY } from "@/components/ui/styles";
import { AdvisorApp } from "@/components/competitors/advisor-app";
import { AdvisorFacts } from "@/components/competitors/advisor-facts";
import { getThread, listThreads } from "@/lib/competitors/advisor/threads";
import { productChoices } from "@/lib/competitors/ideas";
import { getOwnerTerms } from "@/lib/competitors/offerFacts";
import { isUuid } from "@/lib/inventory/images";

// Typed by hand: this route is new, so its generated PageProps do not exist until the next build.
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;

/** The ad advisor: ask about our cameras, the market or our own ads; "what ad should I make" gets a playbook. */
export default async function CompetitorAdvisorPage(props: Props) {
  const params = await props.searchParams;
  const threadParam = one(params.thread);
  const [threads, products, terms, thread] = await Promise.all([
    listThreads(),
    productChoices(),
    getOwnerTerms(),
    threadParam && isUuid(threadParam) ? getThread(threadParam) : null,
  ]);
  const product = one(params.product);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title="Ad advisor"
        description={
          <>
            A strategist that researches before it answers: competitor ads and what wins among them, our own ads&apos; real spend and results, and
            what customers ask in Messenger. It only claims what our product facts back, and says how big every sample is.
          </>
        }
        actions={
          <Link href="/competitors/check" className={BTN_SECONDARY}>
            Check a draft ad
          </Link>
        }
      />
      <CreditNotice />
      <AdvisorFacts initial={terms} />
      <AdvisorApp
        products={products.map((p) => ({ sku: p.sku, label: `${p.nameKa ?? p.name} — ${p.salePriceGel} ₾` }))}
        initialThreads={threads}
        initialThread={thread}
        prefill={{ q: one(params.q)?.slice(0, 2_000) ?? null, product: product && products.some((p) => p.sku === product) ? product : null }}
      />
    </div>
  );
}
