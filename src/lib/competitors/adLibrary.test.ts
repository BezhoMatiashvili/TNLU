import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, buildLibraryUrl, checkEcho, domainOf, parseLibraryHtml, ptDay, readEcho, type LibraryEcho } from "./adLibrary";

test("URLs carry every verified filter with literal [] keys", () => {
  const url = buildLibraryUrl({
    kind: "keyword",
    term: "უსაფრთხოების კამერა",
    advertiserId: "42",
    mediaType: "meme",
    sort: "recent",
    startDate: { min: "2020-01-01", max: "2026-09-26" },
    platform: "instagram",
    language: "ka",
  });
  assert.ok(url.startsWith("https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=GE&is_targeted_country=false&media_type=meme&q="));
  assert.ok(url.includes("%20")); // spaces as %20, like the site's own links
  for (const part of [
    "search_type=keyword_unordered",
    "sort_data[mode]=relevancy_monthly_grouped",
    "sort_data[direction]=desc",
    "start_date[min]=2020-01-01",
    "start_date[max]=2026-09-26",
    "publisher_platforms[0]=instagram",
    "content_languages[0]=ka",
    "page_ids[0]=42",
  ]) {
    assert.ok(url.includes(part), part);
  }
  assert.ok(buildLibraryUrl({ kind: "page", pageId: "105844048498538" }).endsWith("search_type=page&view_all_page_id=105844048498538"));
});

test("a one-day window must be min=D, max=D+1: min == max is refused", () => {
  assert.throws(() => buildLibraryUrl({ kind: "page", pageId: "1", startDate: { min: "2026-07-29", max: "2026-07-29" } }), RangeError);
  assert.throws(() => buildLibraryUrl({ kind: "page", pageId: "1", startDate: { min: "2026-07-30", max: "2026-07-29" } }), RangeError);
});

test("Ad Library days are Pacific-time days", () => {
  assert.equal(ptDay(new Date("2026-09-27T07:00:00Z")), "2026-09-27"); // PDT midnight
  assert.equal(ptDay(new Date("2026-09-27T06:59:00Z")), "2026-09-26");
  assert.equal(ptDay(new Date("2026-12-01T08:00:00Z")), "2026-12-01"); // PST midnight
  assert.equal(addDays("2026-09-30", 1), "2026-10-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

const ECHO: LibraryEcho = {
  activeStatus: "active",
  country: "GE",
  mediaType: "all",
  searchType: "keyword_unordered",
  queryString: "კამერა",
  viewAllPageID: "0",
  startDate: { min: null, max: null },
  sortData: { direction: "DESCENDING", mode: "SORT_BY_RELEVANCY_MONTHLY_GROUPED" },
  publisherPlatforms: [],
  contentLanguages: [],
  pageIDs: [],
};

test("the echo check flags dropped filters and foreign searches", () => {
  const ok = checkEcho({ kind: "keyword", term: " კამერა ", sort: "recent" }, ECHO);
  assert.deepEqual(ok, { foreign: false, dropped: [], problems: [] });

  // The server nulled the window (what min == max does): not the filtered search.
  const window = checkEcho({ kind: "keyword", term: "კამერა", startDate: { min: "2020-01-01", max: "2026-09-26" } }, ECHO);
  assert.deepEqual(window.dropped, ["startDate"]);
  assert.equal(window.foreign, false);

  const media = checkEcho({ kind: "keyword", term: "კამერა", mediaType: "none" }, ECHO);
  assert.deepEqual(media.dropped, ["mediaType"]);

  const foreign = checkEcho({ kind: "keyword", term: "CCTV" }, ECHO);
  assert.equal(foreign.foreign, true);

  const page = checkEcho({ kind: "page", pageId: "7" }, { ...ECHO, searchType: "page", viewAllPageID: "7", startDate: null, sortData: null });
  assert.deepEqual(page, { foreign: false, dropped: [], problems: [] });

  assert.deepEqual(checkEcho({ kind: "page", pageId: "7" }, null).dropped, ["echo"]);
});

test("the echo and the results are read from the page HTML", () => {
  const variables = JSON.stringify({ ...ECHO, startDate: { min: "2020-01-01", max: "2026-09-26" } });
  const item = (id: string, start: number, extra: object = {}) => ({
    ad_archive_id: id,
    page_id: "p",
    start_date: start,
    snapshot: { page_name: "Shop", caption: "https://www.Shop.ge/cams", cards: [{ title: "{{product.name}}", body: "Card", caption: "shop.ge" }] },
    ...extra,
  });
  const connection = {
    search_results_connection: {
      count: 3,
      page_info: { has_next_page: false },
      edges: [
        { node: { collated_results: [item("1", 1790492400, { is_aaa_eligible: true, total_active_time: "oops" })] } },
        { node: { collated_results: [item("2", 1790406000), item("3", 1789542000)] } },
      ],
    },
  };
  const html = `<script>{"preloaderID":"adp_AdLibraryFoundationRootQueryRelayPreloader_1","queryID":"9","variables":${variables}}</script>
<script type="application/json" data-sjs>${JSON.stringify({ require: [connection] })}</script>`;
  assert.equal(readEcho(html)?.startDate?.max, "2026-09-26");
  const res = parseLibraryHtml(html, { kind: "keyword", term: "კამერა", sort: "recent", startDate: { min: "2020-01-01", max: "2026-09-26" } });
  assert.equal(res.echoMismatch, false);
  assert.equal(res.total, 3);
  assert.equal(res.hasMore, false);
  assert.equal(res.ads.length, 3);
  assert.equal(res.dropped, 0);
  // The last group's FIRST ad (id 2), not its older sibling (id 3).
  assert.equal(res.lastGroupStart?.toISOString(), new Date(1790406000 * 1000).toISOString());
  const first = res.ads[0]!;
  assert.equal(first.landingDomain, "shop.ge");
  assert.equal(first.flags.isAaaEligible, true);
  assert.equal(first.flags.totalActiveTimeSec, null); // a wrong type blanks the field, never drops the ad
  assert.deepEqual(first.cards, [{ title: null, body: "Card", linkDescription: null, linkUrl: null, caption: "shop.ge" }]);
});

test("landing domains are hosts, nothing else", () => {
  assert.equal(domainOf("smart-camera.sakartveloshop.com"), "smart-camera.sakartveloshop.com");
  assert.equal(domainOf("https://pcshop.ge/ka-ge/deals/outlet/"), "pcshop.ge");
  assert.equal(domainOf("Send message"), null);
  assert.equal(domainOf(""), null);
});
