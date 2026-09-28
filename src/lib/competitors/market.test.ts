import { test } from "node:test";
import assert from "node:assert/strict";
import { families, prevalence, priceLandscape, priceNote, quantile, weekStarts, weeklyCounts, whitespaceRows } from "./market";
import { aspectOf, familyKeyOf, isPlatformDomain, normalisedBody, singleCameraPrices, type MarketAd } from "./marketData";

test("quantiles interpolate like numpy, and tiny price samples are called what they are", () => {
  assert.equal(quantile([100, 200, 300, 400], 0.25), 175);
  assert.equal(quantile([100, 200, 300, 400], 0.5), 250);
  assert.equal(quantile([300], 0.75), 300);
  assert.equal(quantile([], 0.5), null);
  assert.match(priceNote(1)!, /single data point/);
  assert.match(priceNote(3)!, /too few/);
  assert.equal(priceNote(12), null);
});

test("weeks start on Monday (UTC) and count dates into the right week", () => {
  const weeks = weekStarts(new Date("2026-09-28T10:00:00Z"), 3); // a Monday
  assert.deepEqual(weeks, ["2026-09-14", "2026-09-21", "2026-09-28"]);
  assert.deepEqual(weekStarts(new Date("2026-09-27T23:00:00Z"), 1), ["2026-09-21"], "Sunday belongs to the week that began Monday");
  const counts = weeklyCounts([new Date("2026-09-14T00:00:00Z"), new Date("2026-09-20T23:59:00Z"), new Date("2026-09-28T05:00:00Z"), new Date("2026-08-01")], weeks);
  assert.deepEqual(counts, [2, 0, 1]);
  assert.deepEqual(weeklyCounts([new Date("2026-09-22")], weeks, [5]), [0, 5, 0]);
});

test("single-camera prices exclude kits, sets, cards, delivery and installation", () => {
  const prices = (items: [string, number, string][]) =>
    singleCameraPrices({ prices: items.map(([item, amountGel, kind]) => ({ item, amountGel, kind: kind as "current", where: "copy" as const })) });
  assert.deepEqual(
    prices([
      ["the solar 4G camera", 300, "current"],
      ["camera with 64GB memory card", 249, "current"],
      ["4-camera kit with NVR", 1299, "current"],
      ["set of 2 cameras", 390, "current"],
      ["memory card", 50, "current"],
      ["delivery", 10, "delivery_fee"],
      ["installation of the camera", 60, "current"],
      ["the camera", 600, "old_crossed_out"],
      ["4 camera package", 1299, "current"],
      ["8-channel NVR kit", 1999, "current"],
      ["16-camera set", 2999, "current"],
      ["car video recorder", 45, "current"],
      ["Botslab G300H Plus dashcam", 339, "current"],
      ["FULL HD camera with delivery and installation", 180, "current"],
      ["256GB memory card", 50, "current"],
    ]),
    [300, 249, 45, 339, 180],
  );
});

test("aspect of the stored thumbnail, and creative-family keys", () => {
  assert.equal(aspectOf(270, 480), "9:16");
  assert.equal(aspectOf(384, 480), "4:5");
  assert.equal(aspectOf(480, 270), "16:9");
  assert.equal(aspectOf(480, 300), "8:5");
  assert.equal(normalisedBody("  🔥 მზის  კამერა!!! 250₾ "), "მზის კამერა 250");
  const base = { id: "x", source: "ad_library", pageId: "p", conceptId: null, visualHash: null, body: "Hello!" };
  assert.equal(familyKeyOf({ ...base, conceptId: "c1" }), "concept:c1");
  assert.equal(familyKeyOf({ ...base, visualHash: "abc" }), "hash:p:abc");
  assert.equal(familyKeyOf(base), "body:p:hello");
  assert.equal(familyKeyOf({ ...base, source: "own", videoId: "v9" }), "own:video:v9");
  assert.equal(familyKeyOf({ ...base, source: "own", body: "" }), "own:ad:x");
  assert.ok(isPlatformDomain("fb.com") && isPlatformDomain("l.facebook.com") && isPlatformDomain("m.me"));
  assert.ok(!isPlatformDomain("smart-camera.sakartveloshop.com"));
});

const jev = (hook: string, angle: string, driver: string, showsPrice: number) =>
  ({
    creative: { hookDevice: { choice: hook }, creativeArchetype: { choice: "static_poster" } },
    message: { primaryAngle: { choice: angle }, emotionalDriver: { choice: driver } },
    offer: { showsPrice: { noul: showsPrice }, conversionChannel: { choice: "messenger" } },
  }) as unknown as MarketAd["jev"];

const mad = (id: string, pageId: string, tier: string, over: Partial<MarketAd> = {}): MarketAd =>
  ({
    id, adArchiveId: id, source: "ad_library", pageId, pageName: pageId, tier, score: 50, isActive: true, startDate: new Date("2026-09-01"),
    firstSeenAt: new Date("2026-09-20"), lifetimeDays: 20, collationCount: 1, platforms: [], displayFormat: "IMAGE", ctaType: null, body: null,
    landingDomain: null, productType: "solar_4g", familyKey: id, concept: null, analysis: { v1: null, v2: null, parsed: null },
    jev: jev("product_hero", "theft_protection", "fear_threat", 0.9), features: {}, measurements: null, aspect: "1:1", singlePrices: [], price: null, own: null,
    ...over,
  }) as MarketAd;

test("prevalence counts families, winners separately, with advertisers", () => {
  const fams = families([
    mad("a1", "A", "winner", { familyKey: "fa", jev: jev("caught_on_camera", "theft_protection", "fear_threat", 0.1) }),
    mad("a2", "A", "average", { familyKey: "fa", jev: jev("caught_on_camera", "theft_protection", "fear_threat", 0.1) }),
    mad("b1", "B", "average"),
    mad("c1", "C", "winner"),
  ]);
  assert.equal(fams.length, 3);
  const rows = prevalence(fams, (f) => f.rep.jev?.creative.hookDevice.choice ?? null, {});
  const cctv = rows.find((r) => r.key === "caught_on_camera")!;
  assert.deepEqual([cctv.all.k, cctv.all.n, cctv.winners.k, cctv.winners.n, cctv.advertisers], [1, 3, 1, 2, 1]);
});

test("price landscape: one price per family, points per advertiser", () => {
  const land = priceLandscape(
    "solar_4g",
    families([
      mad("a1", "A", "average", { familyKey: "f1", price: 280, singlePrices: [280, 320] }),
      mad("a2", "A", "average", { familyKey: "f1", price: 300, singlePrices: [300] }),
      mad("b1", "B", "average", { familyKey: "f2", price: 220, singlePrices: [220] }),
    ]),
  );
  assert.deepEqual([land.n, land.minGel, land.medianGel, land.maxGel], [2, 220, 250, 280]);
  assert.deepEqual(land.perAdvertiser.map((p) => [p.name, p.points]), [["B", [220]], ["A", [280, 300, 320]]]);
  assert.match(land.note!, /too few/);
});

test("whitespace: options (almost) no competitor uses, with our own evidence", () => {
  const comp = families(["x1", "x2", "x3", "x4"].map((id, i) => mad(id, `P${i}`, "average")));
  const own = families([mad("o1", "self", "winner", { source: "own", jev: jev("product_hero", "autonomy_no_wifi_power", "convenience", 0.9) })]);
  const rows = whitespaceRows(comp, own);
  const autonomy = rows.find((r) => r.key === "autonomy_no_wifi_power")!;
  assert.deepEqual([autonomy.competitor.k, autonomy.ownFamilies, autonomy.ownWinners], [0, 1, 1]);
  assert.equal(rows[0]!.ownWinners, 1, "our winners first");
  assert.ok(!rows.some((r) => r.key === "theft_protection"), "what everybody does is not white space");
});
