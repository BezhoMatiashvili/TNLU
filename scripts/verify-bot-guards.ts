import "dotenv/config";
import {
  isGeorgianReply,
  mentionsOutOfStockPrice,
  stripJunkPrefixLine,
  validateSalesReply,
} from "../src/lib/bot/reply";
import type { CatalogProduct } from "../src/lib/sales/catalog";

/**
 * The guards that stand between the model and a real customer, checked against the exact
 * strings that got past them.
 *
 * Every fixture below marked "live" was actually sent to a paying customer on 06 Sep 2026
 * — a junk token, Latin-letter nonsense, an out-of-stock camera being offered. None of
 * them were caught, because nothing in this codebase could run a guard without also
 * running the model. That is what this script is for: the predicates are pure functions,
 * so a regression is one second of work to catch, and the alternative (npm run verify:sales)
 * costs real OpenRouter calls and still cannot deterministically reach a guard.
 *
 * Usage: npm run verify:guards
 */
let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail: string) {
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${label} — ${detail}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${label} — ${detail}`);
  }
}

function product(sku: string, salePriceGel: number, stockQty: number): CatalogProduct {
  return {
    id: sku,
    sku,
    name: sku,
    nameKa: null,
    aliases: [],
    category: null,
    description: null,
    salePriceGel,
    stockQty,
  } as CatalogProduct;
}

const CATALOG: CatalogProduct[] = [
  product("wifi-indoor", 150, 0),
  product("solar-4g", 220, 0),
  product("4g-ups", 130, 3),
];

function main() {
  console.log("\nJunk prefix (the wdmGfgfdsx leak)");
  {
    // live, 06 Sep 14:41:19 — sent to a customer verbatim.
    const leaked = "wdmGfgfdsx\nვერ შევძელი შეკვეთის დადასტურება, რადგან WiFi კამერა ამჟამად არ არის მარაგში.";
    const cleaned = stripJunkPrefixLine(leaked);
    check("junk first line is removed", !cleaned.text.startsWith("wdmGfgfdsx"), JSON.stringify(cleaned.text.slice(0, 40)));
    check("the real answer survives", cleaned.text.startsWith("ვერ შევძელი"), "body kept intact");
    check("the strip is reported", Boolean(cleaned.note), cleaned.note ?? "no note");

    const kinder = stripJunkPrefixLine("kinder\n4G კამერა UPS ბატარეით, რომლის ფასი 130₾-ია.");
    check("the earlier 'kinder' leak is caught too", !kinder.text.startsWith("kinder"), kinder.text.slice(0, 30));

    for (const good of [
      "გამარჯობა! 😊\nრით შემიძლია დაგეხმაროთ?",
      "130 ₾\nეს არის საბოლოო ფასი.",
      "OK 😊\nკამერა ხელმისაწვდომია.",
      "ერთ წუთში\nგადმოგიგზავნით ფოტოს.",
    ]) {
      check("a real reply is left alone", stripJunkPrefixLine(good).text === good, JSON.stringify(good.split("\n")[0]));
    }
  }

  console.log("\nGeorgian script");
  {
    // live, 06 Sep — sent to a customer, and passed the old check on the single "წ".
    const latin =
      "yacn:gadagichartet kvelaperi rac gvaqvs sashvaleba da romelTa Sesaxebac SegiZliT informacia mogawodot. Cautadad gavicaniT katalogi, mara samწuxarod mi";
    check("Latin-letter Georgian is rejected", !isGeorgianReply(latin), "the yacn: reply");

    // live, 06 Sep 18:40:22 — discarded then, for the price rule rather than the language.
    const mixed = "me shemidzlia shemogtavazot 4G კამერა UPS ბატარეით, romelic mushaobs telefonu internetze";
    check("mixed transliteration is rejected", !isGeorgianReply(mixed), "mostly Latin with a few Georgian words");

    check("plain English is rejected", !isGeorgianReply("Sure. What kind of camera are you looking for?"), "English");
    check("emoji-only is rejected", !isGeorgianReply("😊👍"), "no letters at all");

    for (const good of [
      "გამარჯობა! 😊 რა ტიპის კამერა გაინტერესებთ?",
      "4G კამერა UPS ბატარეით, რომლის ფასი 130₾-ია.",
      "შიდა WiFi კამერა გვაქვს, PTZ ფუნქციით და 4G SIM ბარათით.",
      "დიახ, მისამართზე მიწოდება 5 ლარია.",
    ]) {
      check("real Georgian passes", isGeorgianReply(good), JSON.stringify(good.slice(0, 34)));
    }
  }

  console.log("\nOut-of-stock price quoting");
  {
    for (const quoted of ["ფასი 150 ₾", "150.00 ₾-ია", "₾150", "150 lari", "ღირს 150 ლარი", "150-₾"]) {
      check("an out-of-stock price is caught", mentionsOutOfStockPrice(quoted, CATALOG), JSON.stringify(quoted));
    }
    check(
      "an IN STOCK price is allowed",
      !mentionsOutOfStockPrice("4G კამერა UPS ბატარეით 130 ₾", CATALOG),
      "130 ₾ for 4g-ups, which has stock",
    );
    check(
      "an unrelated number is not a price",
      !mentionsOutOfStockPrice("მაქვს 150 კითხვა თქვენთვის", CATALOG),
      "150 with no currency word",
    );
    check(
      "a longer number is not a false positive",
      !mentionsOutOfStockPrice("ჩემი ნომერია 5551500 ₾", CATALOG),
      "1500 must not match 150",
    );
  }

  console.log("\nCombined sales validator");
  {
    check(
      "the out-of-stock apology in Georgian is accepted",
      validateSalesReply("სამწუხაროდ, შიდა WiFi კამერა ამჟამად მარაგში არ არის. 😔", CATALOG) === null,
      "refusing honestly is a valid reply",
    );
    check(
      "an English reply is rejected",
      validateSalesReply("I'm sorry, that camera is out of stock.", CATALOG) !== null,
      "language rule",
    );
    check(
      "quoting an out-of-stock price is rejected",
      validateSalesReply("შიდა WiFi კამერა ღირს 150 ₾.", CATALOG) !== null,
      "price rule",
    );
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
