import { test } from "node:test";
import assert from "node:assert/strict";
import { ADVERTISER_LIST_CAP, firstJson, readAdvertiserList, readTypeahead } from "./adLibraryGraphql";

test("answers are read with or without the for(;;) guard, first line only", () => {
  assert.deepEqual(firstJson('for (;;);{"a":1}\n{"b":2}'), { a: 1 });
  assert.deepEqual(firstJson('\n{"a":1}'), { a: 1 });
  assert.equal(firstJson("<html>login</html>"), null);
});

test("the advertiser filter lists pages with bucketed counts", () => {
  const answer = {
    data: {
      ad_library_main: {
        dynamic_filter_options: {
          content_languages: [{ count: 100, key: "ka", display_name: "Georgian" }],
          pages: [
            { count: 10, key: "738688362656819", display_name: "Aeroni • აერონი" },
            { count: 1, key: 1028056393724832, display_name: " 0703Mobileapp " },
          ],
          reached_regions: [],
        },
      },
    },
    extensions: { is_final: true },
  };
  const list = readAdvertiserList(answer);
  assert.deepEqual(list, {
    advertisers: [
      { pageId: "738688362656819", name: "Aeroni • აერონი", count: 10 },
      { pageId: "1028056393724832", name: "0703Mobileapp", count: 1 },
    ],
    truncated: false,
  });
  const full = { data: { ad_library_main: { dynamic_filter_options: { pages: Array.from({ length: ADVERTISER_LIST_CAP }, (_, i) => ({ key: String(i), display_name: `p${i}`, count: 1 })) } } } };
  assert.equal(readAdvertiserList(full)?.truncated, true);
  assert.equal(readAdvertiserList({ errors: [{ message: "nope" }] }), null);
});

test("typeahead page results keep Instagram and verification facts, tolerating odd types", () => {
  const pages = readTypeahead({
    data: {
      ad_library_main: {
        typeahead_suggestions: {
          keyword_results: ["sakartvelo shop"],
          page_results: [
            {
              page_id: "105844048498538",
              name: "Sakartvelo Shop",
              category: "Shopping & retail",
              likes: "3565",
              verification: "NOT_VERIFIED",
              ig_username: "sakartvelo.shop",
              ig_followers: 1200,
              ig_verification: false,
              page_alias: "sakartveloshop",
              page_is_deleted: false,
              image_uri: "https://…",
            },
          ],
          exact_phrase_results: "sakartvelo shop",
        },
      },
    },
  });
  assert.deepEqual(pages, [
    {
      pageId: "105844048498538",
      name: "Sakartvelo Shop",
      category: "Shopping & retail",
      likes: 3565,
      verification: "NOT_VERIFIED",
      igUsername: "sakartvelo.shop",
      igFollowers: 1200,
      igVerified: false,
      pageAlias: "sakartveloshop",
      isDeleted: false,
    },
  ]);
});

test("first reads go to likely Georgian sellers before foreign pages from broad English terms", async () => {
  const { firstWalkPriority } = await import("./advertisers");
  const georgianName = firstWalkPriority({ name: "უსაფრთხო სახლი", discoveredVia: "advertiser_list:security camera" });
  const georgianTerm = firstWalkPriority({ name: "CHIPI", discoveredVia: "advertiser_list:კამერა" });
  const foreign = firstWalkPriority({ name: "Drama Rush Hub", discoveredVia: "advertiser_list:security camera" });
  assert.ok(georgianName > georgianTerm && georgianTerm > foreign);
  assert.equal(foreign, 0);
});
