import { test } from "node:test";
import assert from "node:assert/strict";
import { conceptKey, conceptStats, groupCompetitorConcepts, groupOwnFamilies, normalizeBody80, type ConceptAd } from "./conceptsCore";

const NOW = new Date("2026-09-28T00:00:00Z");
const day = (d: string) => new Date(`${d}T00:00:00Z`);
let seq = 0;
function ad(p: Partial<ConceptAd>): ConceptAd {
  return {
    id: `ad${++seq}`,
    pageId: "p1",
    visualHash: null,
    collationId: null,
    videoId: null,
    body: null,
    startDate: day("2026-09-01"),
    lastDeliveryDate: null,
    lastSeenAt: NOW,
    stoppedAt: null,
    isActive: true,
    collationCount: null,
    ...p,
  };
}

const ids = (groups: ConceptAd[][]) => groups.map((g) => g.map((a) => a.id).sort()).sort((a, b) => a[0]!.localeCompare(b[0]!));

test("competitor concepts: near pictures join, far ones do not, collation groups stay together, advertisers never mix", () => {
  const a = ad({ visualHash: "f0f0f0f0f0f0f0f0" });
  const b = ad({ visualHash: "f0f0f0f0f0f0f0f3" }); // 2 bits away → same creative
  const c = ad({ visualHash: "0f0f0f0f0f0f0f0f" }); // far away
  const d = ad({ visualHash: "0000ffff0000ffff", collationId: "col1" });
  const e = ad({ visualHash: "ffff0000ffff0000", collationId: "col1" }); // far picture, same collation
  const f = ad({ visualHash: "f0f0f0f0f0f0f0f0", pageId: "p2" }); // same picture, other advertiser
  const groups = groupCompetitorConcepts([a, b, c, d, e, f]);
  assert.deepEqual(ids(groups), ids([[a, b], [c], [d, e], [f]]));
});

test("own families: same video id; no video → same opening copy; bodiless images → same picture", () => {
  const contact = "შესაძენად მოგვწერეთ ან დაგვიკავშირდით ნომერზე: +995 555 12 34 56";
  const v1 = ad({ videoId: "954706216578523", body: "დიდი მოთხოვნიდან გამომდინარე დავამატეთ სიმ ბარათზე მომუშავე კამერა" });
  const v2 = ad({ videoId: "954706216578523", body: "სხვა ტექსტი, იგივე ვიდეო — ოღონდ საკმარისად გრძელი" });
  const v3 = ad({ videoId: "522498550170300", body: contact });
  const v4 = ad({ videoId: "1302728264257356", body: contact }); // a contact line opens different videos: NOT one family
  const i1 = ad({ body: "🔥 შავი პარასკევის მასშტაბური აქცია! გთავაზობთ საუკეთესო ფასს" });
  const i2 = ad({ body: "შავი პარასკევის მასშტაბური აქცია — გთავაზობთ საუკეთესო ფასს!!!" });
  const p1 = ad({ visualHash: "aaaaaaaaaaaaaaaa" });
  const p2 = ad({ visualHash: "aaaaaaaaaaaaaaab" });
  assert.deepEqual(ids(groupOwnFamilies([v1, v2, v3, v4, i1, i2, p1, p2])), ids([[v1, v2], [v3], [v4], [i1, i2], [p1, p2]]));
});

test("normalised opening copy ignores emoji, punctuation and links; short bodies identify nothing", () => {
  assert.equal(normalizeBody80("🔥 Solar CAMERA!!! https://x.ge/a 4G, no Wi-Fi needed"), "solar camera 4g no wi fi needed");
  assert.equal(normalizeBody80("Hi!"), null);
});

test("concept stats: launches are distinct start days, span runs to the last delivery", () => {
  const group = [
    ad({ startDate: day("2026-07-14"), stoppedAt: day("2026-08-01"), lastDeliveryDate: day("2026-08-01"), isActive: false, collationCount: 2 }),
    ad({ startDate: day("2026-09-17"), lastDeliveryDate: day("2026-09-27") }),
    ad({ startDate: day("2026-09-17"), lastDeliveryDate: day("2026-09-27") }),
  ];
  const s = conceptStats(group, NOW);
  assert.equal(s.adCount, 3);
  assert.equal(s.activeAdCount, 2);
  assert.equal(s.launches, 2);
  assert.equal(s.spanDays, 75);
  assert.equal(s.maxCollation, 2);
});

test("concept keys are stable: earliest picture for competitors, video id for our families", () => {
  const early = ad({ visualHash: "1111111111111111", startDate: day("2026-07-01") });
  const late = ad({ visualHash: "1111111111111113", startDate: day("2026-09-01") });
  assert.equal(conceptKey([late, early], "ad_library"), "1111111111111111");
  assert.equal(conceptKey([ad({})], "ad_library"), null); // a lone ad with no picture yet
  const k1 = conceptKey([ad({ videoId: "9" }), ad({ videoId: "9" })], "own");
  const k2 = conceptKey([ad({ videoId: "9" })], "own");
  assert.equal(k1, k2);
  assert.match(k1!, /^[0-9a-f]{16}$/);
});
