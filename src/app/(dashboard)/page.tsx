import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { PageHeader } from "@/components/ui/page-header";
import { FreshnessBanner } from "@/components/freshness-banner";
import { HomeSection } from "@/components/dashboard/home-section";
import SectionBoundary from "@/components/dashboard/section-boundary";
import { HomeSectionNav } from "@/components/dashboard/section-nav";
import { INLINE_LINK, KpiStrip, KpiStripFallback } from "@/components/dashboard/kpi-strip";
import { AttentionCard, AttentionCardFallback } from "@/components/dashboard/attention-card";
import { TodoCount } from "@/components/dashboard/todo-count";
import { SalesCard, SalesCardFallback } from "@/components/dashboard/sales-card";
import { ProfitCard, ProfitCardFallback } from "@/components/dashboard/profit-card";
import { DeliveryCard, DeliveryCardFallback } from "@/components/dashboard/delivery-card";
import { CamerasCard, CamerasCardFallback } from "@/components/dashboard/cameras-card";
import { AdsCard, AdsCardFallback } from "@/components/dashboard/ads-card";
import { BotCard, BotCardFallback } from "@/components/dashboard/bot-card";
import { ChatLabelsCard, ChatLabelsCardFallback } from "@/components/dashboard/chat-labels-card";
import { HOME_LABELS, HOME_SECTION_IDS, type HomeSectionId } from "@/lib/dashboard/labels";
import { PERIOD_KEYS, parsePeriodParam, type PeriodKey } from "@/lib/dashboard/period";
import { CABINET_ORIGIN, DASHBOARD_PATH } from "@/lib/westore/cabinet/http";

/**
 * Home: the business on one scrolling page, in Georgian, phone first. A sticky bar holds the one
 * filter (the period, ?p=) and chips that jump to each section; each section loads on its own.
 *
 * The page itself awaits nothing but the URL, so its shell paints at once. Every section is
 * SectionBoundary > Suspense > an async card. Both are keyed by the period, so changing it shows
 * that section's skeleton again (and clears a failed one) while the others fill in as they're
 * ready, instead of the whole page waiting for its slowest query. A section that throws shows
 * only its own error card with a retry. To-do and Chats (always the last 7 days) don't depend on
 * the period, so they are keyed "now" and simply stay put.
 *
 * Old Home content lives on inside Ads (spend in lari, the campaign board, followers, leads,
 * impressions/clicks) and To-do (unread chats).
 */

type Section = {
  /** Period-scoped: remounts on a period change. To-do and Chats aren't. */
  keyed: boolean;
  fallback: ReactNode;
  body: ReactNode;
  /** Beside the heading: the page this section summarises. */
  action?: ReactNode;
};

function SectionLink({ href, external = false, children }: { href: string; external?: boolean; children: ReactNode }) {
  if (external) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={INLINE_LINK}>
        {children}
        <Icon name="externalLink" className="shrink-0" />
      </a>
    );
  }
  return (
    <Link href={href} className={INLINE_LINK}>
      {children}
      <Icon name="chevronRight" className="shrink-0" />
    </Link>
  );
}

function sectionsFor(period: PeriodKey): Record<HomeSectionId, Section> {
  const { links } = HOME_LABELS;
  return {
    summary: { keyed: true, fallback: <KpiStripFallback />, body: <KpiStrip period={period} /> },
    todo: { keyed: false, fallback: <AttentionCardFallback />, body: <AttentionCard /> },
    sales: {
      keyed: true,
      fallback: <SalesCardFallback />,
      body: <SalesCard period={period} />,
      action: <SectionLink href="/orders">{links.orders}</SectionLink>,
    },
    profit: { keyed: true, fallback: <ProfitCardFallback />, body: <ProfitCard period={period} /> },
    delivery: {
      keyed: true,
      fallback: <DeliveryCardFallback />,
      body: <DeliveryCard period={period} />,
      action: (
        <SectionLink href={`${CABINET_ORIGIN}${DASHBOARD_PATH}`} external>
          {links.westoreCabinet}
        </SectionLink>
      ),
    },
    cameras: {
      keyed: true,
      fallback: <CamerasCardFallback />,
      body: <CamerasCard period={period} />,
      action: (
        <span className="flex flex-wrap gap-x-4">
          <SectionLink href="/inventory">{links.inventory}</SectionLink>
          <SectionLink href="/purchasing">{links.purchasing}</SectionLink>
        </span>
      ),
    },
    ads: {
      keyed: true,
      fallback: <AdsCardFallback />,
      body: <AdsCard period={period} />,
      action: <SectionLink href="/campaigns">{links.campaigns}</SectionLink>,
    },
    chats: {
      keyed: false,
      fallback: <ChatLabelsCardFallback />,
      body: <ChatLabelsCard />,
      action: <SectionLink href="/conversations">{links.allChats}</SectionLink>,
    },
    bot: {
      keyed: true,
      fallback: <BotCardFallback />,
      body: <BotCard period={period} />,
      action: <SectionLink href="/conversations">{links.conversations}</SectionLink>,
    },
  };
}

/**
 * The sync-freshness strip. It sits outside every section boundary, so a failure to read it must
 * drop the strip rather than reach error.tsx and blank the page.
 */
async function Freshness() {
  try {
    return await FreshnessBanner();
  } catch (err) {
    console.error("[dashboard] sync freshness unavailable:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Dev-only resilience drill (design §11.5): DASHBOARD_FAIL_SECTION=<section id> makes that
 * section throw and DASHBOARD_DELAY_MS holds every section back, so the error card and the
 * skeletons can be seen and audited on a phone. Never active in production.
 */
function drillActive(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    Boolean(process.env.DASHBOARD_FAIL_SECTION || process.env.DASHBOARD_DELAY_MS)
  );
}

async function Drill({ id, children }: { id: string; children: ReactNode }) {
  const delayMs = Math.min(Number(process.env.DASHBOARD_DELAY_MS) || 0, 30_000);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (process.env.DASHBOARD_FAIL_SECTION === id) throw new Error(`DASHBOARD_FAIL_SECTION=${id}`);
  return children;
}

export default async function HomePage(props: PageProps<"/">) {
  const searchParams = await props.searchParams;
  // ?p= wins; the old ?range=7|30|90 still maps across; anything else is 30 days.
  const period = parsePeriodParam(searchParams.p, searchParams.range);
  const t = HOME_LABELS;
  const sections = sectionsFor(period);
  const drill = drillActive();

  return (
    // lang="ka": the app is English, this page is Georgian — screen readers pick the right voice.
    <div lang="ka" className="flex flex-col gap-4 md:gap-6">
      <PageHeader title={t.title} description={t.description} />
      {/* The freshness strip is shared app chrome, still in English. The placeholder holds its
          one phone line so the page doesn't shift when it streams in. */}
      <div lang="en">
        <Suspense fallback={<div aria-hidden className="h-[42px] rounded-lg border border-border bg-surface sm:h-[38px]" />}>
          <Freshness />
        </Suspense>
      </div>
      <HomeSectionNav
        period={period}
        periods={PERIOD_KEYS.map((key) => ({ key, label: t.periods[key] }))}
        items={HOME_SECTION_IDS.map((id) => ({ id, label: t.nav[id] }))}
        badges={{
          todo: (
            <Suspense fallback={null}>
              <TodoCount />
            </Suspense>
          ),
        }}
      />
      {HOME_SECTION_IDS.map((id) => {
        const section = sections[id];
        const key = section.keyed ? period : "now";
        return (
          <HomeSection key={id} id={id} title={t.nav[id]} action={section.action}>
            {/* Boundary outside Suspense, keyed alike: a period change also clears an error. */}
            <SectionBoundary key={key} title={t.nav[id]}>
              <Suspense key={key} fallback={section.fallback}>
                {drill ? <Drill id={id}>{section.body}</Drill> : section.body}
              </Suspense>
            </SectionBoundary>
          </HomeSection>
        );
      })}
    </div>
  );
}
