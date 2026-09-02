import "dotenv/config";
import { prisma } from "../src/lib/db";

/**
 * Seeds the catalog the bot sells from.
 *
 * Products and prices are NOT invented: both come from this business's own 2,374
 * analysed Messenger conversations (conversation_analysis), taking the five product
 * types customers actually asked for and, for each, the price that was quoted most
 * often — e.g. "4G camera w/ UPS" was quoted at 130 GEL 31 times, "Solar-panel 4G
 * camera" at 220 GEL 43 times. The modal price, not the mean: the mean of a price list
 * containing a 916 GEL outlier is a number nobody was ever quoted.
 *
 * stockQty is deliberately left at 0 on creation. Nobody has counted the shelf yet, and
 * a seeded fake count would be a number the bot then treats as real. Enter real counts
 * on the Orders page's stock panel (or via setStockCount) — until then the bot will say
 * things are out of stock, which is the safe direction to be wrong in.
 *
 * Re-running is safe: rows are upserted by sku and stockQty is never touched by an
 * update, so a re-seed after a price change cannot wipe a real inventory count.
 */
const PRODUCTS = [
  {
    sku: "4g-ups",
    name: "4G camera with UPS battery",
    nameKa: "4G კამერა UPS ბატარეით",
    category: "4g",
    description: "Works on a SIM card, keeps recording during a power cut.",
    salePriceGel: 130,
    aliases: [
      "4g kamera", "4g камера", "4G", "ups", "ups kamera", "ups-iani", "დენის გარეშე",
      "4g კამერა", "სიმბარათიანი", "sim kamera", "simbaratiani kamera", "battery camera",
    ],
  },
  {
    sku: "solar-4g",
    name: "Solar-panel 4G camera",
    nameKa: "მზის პანელიანი 4G კამერა",
    category: "solar",
    description: "Solar powered with a SIM card — no mains power and no wiring needed.",
    salePriceGel: 220,
    aliases: [
      "mzis panelian kamera", "მზის პანელიანი", "მზის კამერა", "solaruli kamera",
      "solar kamera", "solar camera", "მზე", "mzis paneli", "უსადენო", "usadeno kamera",
    ],
  },
  {
    sku: "solar-4g-ptz",
    name: "Solar-panel 4G PTZ camera",
    nameKa: "მზის პანელიანი მბრუნავი 4G კამერა",
    category: "solar",
    description: "Solar 4G camera that rotates and follows movement (360°).",
    salePriceGel: 220,
    aliases: [
      "mbrunavi kamera", "მბრუნავი", "ptz", "360", "მოძრავი კამერა", "rotating camera",
      "mzis panelian mbrunavi", "360 gradusi", "tracking camera",
    ],
  },
  {
    sku: "wifi-indoor",
    name: "WiFi indoor camera",
    nameKa: "შიდა WiFi კამერა",
    category: "wifi",
    description: "For inside the house or shop — needs WiFi, plugs into mains power.",
    salePriceGel: 150,
    aliases: [
      "shida kamera", "შიდა კამერა", "wifi kamera", "ვაიფაი", "wifi კამერა",
      "saxlis kamera", "სახლის კამერა", "indoor", "shignit", "ბავშვის კამერა",
    ],
  },
  {
    sku: "dash-cam",
    name: "Car dash camera / registrator",
    nameKa: "ავტომობილის ვიდეორეგისტრატორი",
    category: "car",
    description: "Records the road from inside the car.",
    salePriceGel: 139,
    aliases: [
      "registrator", "რეგისტრატორი", "videoregistratori", "ვიდეორეგისტრატორი",
      "manqanis kamera", "მანქანის კამერა", "dash cam", "avtomobilis kamera", "car camera",
    ],
  },
];

async function main() {
  for (const product of PRODUCTS) {
    const saved = await prisma.product.upsert({
      where: { sku: product.sku },
      create: product,
      // stockQty is absent on purpose — see the note above.
      update: {
        name: product.name,
        nameKa: product.nameKa,
        category: product.category,
        description: product.description,
        salePriceGel: product.salePriceGel,
        aliases: product.aliases,
        isActive: true,
      },
    });
    console.log(`✔ ${saved.sku.padEnd(14)} ${saved.name} — ${Number(saved.salePriceGel)} GEL — stock ${saved.stockQty}`);
  }

  const total = await prisma.product.count();
  console.log(`\ncatalog: ${total} products. Stock counts are yours to enter — nothing was guessed.`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
