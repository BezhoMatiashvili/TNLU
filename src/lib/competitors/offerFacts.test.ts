import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_OWNER_TERMS, composeOfferFacts, featureClaims, notTrueFor, parseOwnerTerms, productTypeOf, showsSiblingFeature, type FactsProduct } from "./offerFacts";

const SOLAR: FactsProduct = {
  sku: "solar-4g",
  name: "Solar-panel 4G camera",
  nameKa: "მზის პანელიანი 4G კამერა",
  category: "solar",
  description: "Solar powered with a SIM card — no mains power and no wiring needed.",
  kind: "item",
  salePriceGel: 249,
  freeDelivery: false,
};

const SIBLINGS = [
  { sku: "solar-4g-ptz", name: "Solar-panel 4G PTZ camera", nameKa: "მზის პანელიანი მბრუნავი 4G კამერა", category: "solar", description: "Solar 4G camera that rotates and follows movement (360°)." },
  { sku: "4g-ups", name: "4G camera with UPS battery", nameKa: "4G კამერა UPS ბატარეით", category: "4g", description: "Works on a SIM card, keeps recording during a power cut." },
  { sku: "wifi-indoor", name: "WiFi indoor camera", nameKa: "შიდა WiFi კამერა", category: "wifi", description: "For inside the house or shop — needs WiFi, plugs into mains power." },
  { sku: "dash-cam", name: "Car dash camera / registrator", nameKa: "ავტომობილის ვიდეორეგისტრატორი", category: "car", description: "Records the road from inside the car." },
];

test("notTrue names the rotating sibling's features but never a feature the product shares (SIM)", () => {
  const lines = notTrueFor(SOLAR, SIBLINGS);
  assert.ok(lines.some((l) => l.startsWith("360° rotation") && l.includes("solar-4g-ptz")));
  assert.ok(!lines.some((l) => l.startsWith("works on a 4G SIM card")), "solar-4g works on a SIM too");
  assert.ok(!lines.some((l) => l.startsWith("a solar panel")));
  assert.ok(lines.some((l) => l.includes("dash-cam")));
});

test("for the Wi-Fi camera, solar and SIM autonomy belong to siblings", () => {
  const wifi = SIBLINGS[2]!;
  const others = [{ ...SOLAR }, ...SIBLINGS.filter((s) => s.sku !== "wifi-indoor")];
  const lines = notTrueFor(wifi, others);
  assert.ok(lines.some((l) => l.startsWith("a solar panel")));
  assert.ok(lines.some((l) => l.startsWith("works on a 4G SIM card")));
  assert.ok(!lines.some((l) => l.startsWith("connects over Wi-Fi")));
});

test("own-ad claims keep features, drop offer terms and sibling features", () => {
  const rotation = /rotat|\b360/i;
  const kept = featureClaims(
    [
      { claim: "Works without Wi-Fi", category: null },
      { claim: "Free installation for 1 week", category: null },
      { claim: "360° rotation", category: null },
      { claim: "Night vision", category: "night_vision" },
      { claim: "Delivered in 2 days", category: "service_delivery" },
      { claim: "night vision", category: null },
      { claim: "Only 250 GEL", category: null },
    ],
    [rotation],
  );
  assert.deepEqual(kept, ["Works without Wi-Fi", "Night vision"]);
});

test("unconfirmed terms are never facts, and are listed for the owner", () => {
  const facts = composeOfferFacts({
    product: SOLAR,
    offers: [{ name: "Camera + 64GB card kit", priceGel: 249, freeDelivery: true, contains: ["1× Solar-panel 4G camera", "1× 64GB memory card"] }],
    siblings: SIBLINGS,
    ownAdClaims: [{ claim: "Works without Wi-Fi", category: null }, { claim: "Rotates 360°", category: null }],
    terms: DEFAULT_OWNER_TERMS,
    priceSource: "prod_db",
  });
  assert.equal(facts.priceGel, 249);
  assert.equal(facts.payOnDelivery, "unconfirmed");
  assert.equal(facts.warrantyMonths, null);
  // COD, warranty, installation — and the thin spec sheet (one description line + one own-ad claim).
  assert.equal(facts.needsOwnerConfirmation.length, 4);
  assert.ok(facts.needsOwnerConfirmation.some((n) => n.startsWith("Camera specs")));
  assert.ok(!facts.facts.some((f) => f.source === "owner_confirmed"));
  assert.ok(facts.facts.some((f) => f.source === "offer_bundle" && f.fact.includes("64GB") && f.fact.includes("249 ₾") && f.fact.includes("free")));
  assert.ok(facts.facts.some((f) => f.fact === "Works without Wi-Fi"));
  assert.ok(!facts.facts.some((f) => /rotat/i.test(f.fact)), "a sibling feature never becomes a fact");
  assert.equal(facts.offers[0]!.priceGel, 249);
});

test("confirmed terms become owner_confirmed facts and leave the confirmation list", () => {
  const facts = composeOfferFacts({
    product: SOLAR,
    offers: [],
    siblings: SIBLINGS,
    ownAdClaims: [],
    terms: { payOnDelivery: "tbilisi_only", warrantyMonths: 6, installation: "diy_only", notes: "Delivery: Tbilisi 5 ₾ same day\nRegions 10 ₾, 2 days", updatedAt: null },
    priceSource: "local_db",
  });
  assert.deepEqual(facts.needsOwnerConfirmation, []);
  assert.equal(facts.warrantyMonths, 6);
  const owner = facts.facts.filter((f) => f.source === "owner_confirmed").map((f) => f.fact);
  assert.ok(owner.some((f) => f.includes("Tbilisi only")));
  assert.ok(owner.includes("6-month warranty."));
  assert.ok(owner.includes("Regions 10 ₾, 2 days"));
});

test("stored owner terms degrade field by field to 'unconfirmed'", () => {
  assert.deepEqual(parseOwnerTerms(null), { ...DEFAULT_OWNER_TERMS });
  const t = parseOwnerTerms({ payOnDelivery: "maybe", warrantyMonths: 12, installation: "free" });
  assert.equal(t.payOnDelivery, "unconfirmed");
  assert.equal(t.warrantyMonths, 12);
  assert.equal(t.installation, "free");
  assert.deepEqual(parseOwnerTerms("garbage"), DEFAULT_OWNER_TERMS);
});

test("our products map onto the competitor segments", () => {
  assert.equal(productTypeOf(SOLAR), "solar_4g");
  assert.equal(productTypeOf(SIBLINGS[2]!), "wifi_indoor");
  assert.equal(productTypeOf(SIBLINGS[1]!), "sim_4g");
  assert.equal(productTypeOf({ category: "wifi", name: "Outdoor WiFi camera", description: null }), "wifi_outdoor");
});

test("an own ad showing a sibling's feature (rotation, two lenses) never lends its claims to the fixed camera", () => {
  const base = { productName: "solar 4G security camera", model: null, claims: ["Equipped with night vision", "Supports two-way audio"], rotates: null, lensCount: null };
  assert.equal(showsSiblingFeature(base, SOLAR, SIBLINGS), false);
  assert.equal(showsSiblingFeature({ ...base, rotates: true }, SOLAR, SIBLINGS), true);
  assert.equal(showsSiblingFeature({ ...base, lensCount: 2 }, SOLAR, SIBLINGS), true);
  assert.equal(showsSiblingFeature({ ...base, claims: [...base.claims, "360-degree rotation"] }, SOLAR, SIBLINGS), true);
  assert.equal(showsSiblingFeature({ ...base, productName: "solar 4G PTZ camera" }, SOLAR, SIBLINGS), true);
});
