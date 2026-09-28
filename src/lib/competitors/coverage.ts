import { z } from "zod";
import { prisma } from "@/lib/db";

/**
 * How much of the Ad Library the collector really reads — the answer to "are we seeing ALL
 * competitor ads?". Per competitor page and per search term: what the library counts, how many ads
 * the last read got, and whether that read listed everything (has_next_page=false).
 */

/** competitor_keyword.source of a term the scan switched off after 5 complete searches without a competitor. */
export const AUTO_OFF_SOURCE = "auto_off";

export type CoverageSummary = {
  pages: { pageId: string; name: string; total: number | null; read: number | null; complete: boolean | null; lastCompleteAt: Date | null }[];
  keywords: {
    id: string;
    term: string;
    /** seed | expanded | manual | auto_off (switched off by the scan; the owner can turn it back on). */
    source: string;
    enabled: boolean;
    total: number | null;
    read: number | null;
    complete: boolean | null;
    advertisers: number | null;
    competitorHits: number;
    lastRunAt: Date | null;
    /** Extra: the last full (multi-load) walk or complete run. */
    lastFullWalkAt: Date | null;
  }[];
  totals: {
    competitors: number;
    /** Competitors whose last page walk listed every live ad. */
    completeCompetitors: number;
    liveCompetitorAds: number;
    /** Every advertiser known (any status but our own page). */
    advertisersDiscovered: number;
  };
};

const Coverage = z.object({ total: z.number().nullable(), read: z.number(), complete: z.boolean() }).loose();

export async function getCoverageSummary(): Promise<CoverageSummary> {
  const [competitors, keywords, liveCompetitorAds, advertisersDiscovered] = await Promise.all([
    prisma.competitorPage.findMany({
      where: { status: "competitor" },
      select: { pageId: true, name: true, coverage: true, lastCompleteAt: true, activeAdCount: true },
    }),
    prisma.competitorKeyword.findMany(),
    prisma.competitorAd.count({ where: { source: "ad_library", isActive: true, page: { status: "competitor" } } }),
    prisma.competitorPage.count({ where: { status: { not: "self" } } }),
  ]);
  const pages = competitors
    .map((p) => {
      const coverage = Coverage.safeParse(p.coverage);
      return {
        pageId: p.pageId,
        name: p.name,
        total: coverage.success ? coverage.data.total : p.activeAdCount,
        read: coverage.success ? coverage.data.read : null,
        complete: coverage.success ? coverage.data.complete : null,
        lastCompleteAt: p.lastCompleteAt,
      };
    })
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.name.localeCompare(b.name));
  return {
    pages,
    keywords: keywords
      .map((k) => ({
        id: k.id,
        term: k.term,
        source: k.source,
        enabled: k.enabled,
        total: k.lastResultCount,
        read: k.lastReadCount,
        complete: k.lastComplete,
        advertisers: k.lastAdvertiserCount,
        competitorHits: k.competitorHits,
        lastRunAt: k.lastRunAt,
        lastFullWalkAt: k.lastFullWalkAt,
      }))
      .sort(
        (a, b) =>
          Number(b.enabled) - Number(a.enabled) ||
          b.competitorHits - a.competitorHits ||
          (b.total ?? -1) - (a.total ?? -1) ||
          a.term.localeCompare(b.term),
      ),
    totals: {
      competitors: competitors.length,
      completeCompetitors: pages.filter((p) => p.complete === true).length,
      liveCompetitorAds,
      advertisersDiscovered,
    },
  };
}
