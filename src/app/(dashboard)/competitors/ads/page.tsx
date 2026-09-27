import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { BTN_SECONDARY, INPUT_SM, LABEL } from "@/components/ui/styles";
import { AdCardView } from "@/components/competitors/ad-card";
import { PRODUCT_LABEL, TIER_LABEL } from "@/lib/competitors/labels";
import { TIER_ORDER, adFilterOptions, listAdCards, type AdFilters } from "@/lib/competitors/queries";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

export default async function CompetitorAdsPage(props: PageProps<"/competitors/ads">) {
  const sp = await props.searchParams;
  const filters: AdFilters = {
    tier: one(sp.tier),
    pageId: one(sp.pageId),
    productType: one(sp.productType),
    format: one(sp.format),
    q: one(sp.q),
    source: one(sp.source),
  };
  const own = filters.source === "own";
  const [ads, options] = await Promise.all([listAdCards(filters, 120), adFilterOptions()]);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/competitors", label: "Competitors" }}
        title={own ? "Our ads" : "Competitor ads"}
        description={
          <>
            {own
              ? "TNLU's own ads, run through the same Gemini + Jev analysis and ranked by their REAL cost per started Messenger conversation."
              : "Camera ads only, best-performing first. Score and tier come from how long an ad has run, how often it was duplicated and on how many placements — ranked against the same advertiser's other ads."}
          </>
        }
      />
      <Card>
        <CardContent className="pt-4">
          <form className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-7" method="get">
            <label>
              <span className={LABEL}>Whose ads</span>
              <select name="source" defaultValue={filters.source ?? ""} className={INPUT_SM}>
                <option value="">Competitors</option>
                <option value="own">Ours (real results)</option>
              </select>
            </label>
            <label>
              <span className={LABEL}>Tier</span>
              <select name="tier" defaultValue={filters.tier ?? ""} className={INPUT_SM}>
                <option value="">All</option>
                {TIER_ORDER.map((t) => (
                  <option key={t} value={t}>
                    {TIER_LABEL[t]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className={LABEL}>Advertiser</span>
              <select name="pageId" defaultValue={filters.pageId ?? ""} className={INPUT_SM}>
                <option value="">All</option>
                {options.pages.map((p) => (
                  <option key={p.pageId} value={p.pageId}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className={LABEL}>Product</span>
              <select name="productType" defaultValue={filters.productType ?? ""} className={INPUT_SM}>
                <option value="">All</option>
                {options.productTypes.map((t) => (
                  <option key={t} value={t}>
                    {PRODUCT_LABEL[t] ?? t}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className={LABEL}>Format</span>
              <select name="format" defaultValue={filters.format ?? ""} className={INPUT_SM}>
                <option value="">All</option>
                {options.formats.map((f) => (
                  <option key={f} value={f}>
                    {f.toLowerCase()}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className={LABEL}>Text contains</span>
              <input name="q" defaultValue={filters.q ?? ""} className={INPUT_SM} />
            </label>
            <div className="flex items-end">
              <button type="submit" className={BTN_SECONDARY}>
                Filter
              </button>
            </div>
          </form>
        </CardContent>
      </Card>
      {ads.length === 0 ? (
        <p className="text-sm text-foreground-muted">No camera ads match.</p>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {ads.map((ad) => (
            <AdCardView key={ad.id} ad={ad} />
          ))}
        </div>
      )}
    </div>
  );
}
