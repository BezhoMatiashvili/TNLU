import "dotenv/config";
import {
  isGeorgianReply,
  isGreetingOnly,
  mentionsOutOfStockPrice,
  stripJunkPrefixLine,
  validateSalesReply,
} from "../src/lib/bot/reply";
import {
  ATTACHMENT_MARKER,
  rowsToChatTurns,
  type HistoryRow,
} from "../src/lib/bot/history";
import {
  MAX_WAIT_MS,
  QUIET_WINDOW_MS,
  combineBurstText,
  isBurstReady,
  nextWakeAt,
  selectBurst,
  type BurstRow,
} from "../src/lib/bot/replyQueue";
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

function product(sku: string, salePriceGel: number, stockQty: number, isActive = true): CatalogProduct {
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
    isActive,
  } as CatalogProduct;
}

const CATALOG: CatalogProduct[] = [
  product("wifi-indoor", 150, 0),
  product("solar-4g", 220, 0),
  product("4g-ups", 130, 3),
  // live, 07 Sep — deactivated with stock still on the shelf. The bug this fixture
  // guards: mentionsOutOfStockPrice used to be handed listActiveProducts(), a list that
  // had already excluded this row, so it could never be checked against at all.
  product("solar-4g-ptz", 220, 5, false),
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
    check(
      "a deactivated product's price is caught even though it still has stock",
      mentionsOutOfStockPrice("მზის პანელიანი მბრუნავი კამერა 220 ₾", CATALOG),
      "solar-4g-ptz has stockQty=5 but isActive=false",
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

  console.log("\nGreeting-only detection");
  {
    for (const greeting of [
      "გამარჯობა",
      "Gamarjoba!",
      "gamarjobaaaa 😊",
      "  SALAMI  ",
      "Hi",
      "hello!",
      "HEY THERE",
      "Good morning :)",
    ]) {
      check("a pure greeting is detected", isGreetingOnly(greeting), JSON.stringify(greeting));
    }

    for (const notJustAGreeting of [
      "გამარჯობა, ra fasi aqvs kamera?",
      "hi, do you have the wifi camera in stock",
      "gamarjoba\nromel kamerebi gakvt",
      "წავიდეთ",
      "",
      "😊👍",
      "hi there is my order ready",
    ]) {
      check(
        "a real question is never mistaken for small talk",
        !isGreetingOnly(notJustAGreeting),
        JSON.stringify(notJustAGreeting),
      );
    }
  }

  console.log("\nConversation history");
  {
    const at = (seconds: number) => new Date(Date.UTC(2026, 8, 6, 12, 0, seconds));
    const row = (
      messageId: string,
      senderType: string,
      messageText: string | null,
      seconds: number,
      rawJson: unknown = {},
    ): HistoryRow => ({ messageId, senderType, messageText, createdTime: at(seconds), rawJson });

    // The take-before-filter defect: 10 rows fetched, then filtered, silently yielded fewer
    // than 10 turns. Over-fetching first means dropped rows are replaced, not lost.
    const many = Array.from({ length: 30 }, (_, i) =>
      row(`m${String(i).padStart(2, "0")}`, i % 2 === 0 ? "customer" : "page_bot", `msg ${i}`, i),
    );
    check(
      "a long thread is not silently truncated to ~10 turns",
      rowsToChatTurns(many).length === 30,
      `30 rows in, ${rowsToChatTurns(many).length} turns out`,
    );

    check(
      "consecutive customer messages merge into one turn",
      JSON.stringify(
        rowsToChatTurns([
          row("a", "customer", "და", 1),
          row("b", "customer", "როდის", 2),
          row("c", "customer", "მომიტანენ", 3),
        ]),
      ) === JSON.stringify([{ role: "user", content: "და\nროდის\nმომიტანენ" }]),
      "the live word-by-word burst reads as one thought",
    );

    check(
      "a same-second customer/page tie puts the customer first",
      rowsToChatTurns([row("zz", "page_bot", "პასუხი", 5), row("aa", "customer", "კითხვა", 5)])[0].role === "user",
      "a page message sharing a second is a reply to the customer, never the prompt",
    );

    check(
      "an attachment-only customer message becomes a marker, not a gap",
      rowsToChatTurns([row("a", "customer", "  ", 1)])[0].content === ATTACHMENT_MARKER,
      "1,074 blank customer rows exist in production",
    );

    check(
      "a fallback apology is kept out of history",
      rowsToChatTurns([row("a", "customer", "გამარჯობა", 1), row("b", "page_bot", "ბოდიში…", 2, { fallback: true })])
        .length === 1,
      "the bot never chose to say it",
    );

    check(
      "a human colleague's reply is presented as an assistant turn",
      rowsToChatTurns([row("a", "page_human", "დღესვე მოგიტანთ", 1)])[0].role === "assistant",
      "page_human is 60% of all messages — no inline marker",
    );

    check(
      "the char cap trims the oldest turns, keeping the newest",
      (() => {
        const turns = rowsToChatTurns(
          [row("a", "customer", "x".repeat(60), 1), row("b", "page_bot", "y", 2), row("c", "customer", "z", 3)],
          { maxChars: 10 },
        );
        return turns[turns.length - 1].content === "z" && turns.every((t) => !t.content.includes("x"));
      })(),
      "recency survives, the front is dropped",
    );
  }

  console.log("\nBurst coalescing");
  {
    const now = new Date(Date.UTC(2026, 8, 6, 12, 0, 60));
    const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    const brow = (messageId: string, senderType: string, messageText: string | null, secondsAgo: number): BurstRow => ({
      messageId,
      senderType,
      messageText,
      createdTime: ago(secondsAgo),
    });

    // Newest first, as the query returns them.
    const burst = selectBurst(
      [brow("c", "customer", "მომიტანენ", 1), brow("b", "customer", "როდის", 2), brow("a", "customer", "და", 3)],
      new Set(),
    );
    check(
      "the burst is the whole unanswered tail, oldest first",
      burst.map((r) => r.messageId).join(",") === "a,b,c",
      "three rapid messages are one unit of work",
    );
    check(
      "a burst joins with newlines, never spaces",
      combineBurstText(burst) === "და\nროდის\nმომიტანენ",
      "bursts are often name / phone / address on separate lines",
    );

    check(
      "a page reply ends the burst",
      selectBurst(
        [brow("c", "customer", "ახალი", 1), brow("b", "page_human", "დღესვე", 2), brow("a", "customer", "ძველი", 3)],
        new Set(),
      ).map((r) => r.messageId).join(",") === "c",
      "a colleague already answered everything older",
    );

    check(
      "an already-claimed message ends the burst",
      selectBurst([brow("b", "customer", "ახალი", 1), brow("a", "customer", "ძველი", 2)], new Set(["a"]))
        .map((r) => r.messageId).join(",") === "b",
      "a coalesced fragment can never be answered twice",
    );

    check(
      "a blank message is skipped without ending the burst",
      selectBurst([brow("c", "customer", "", 1), brow("b", "customer", "ტექსტი", 2)], new Set())
        .map((r) => r.messageId).join(",") === "b",
      "an attachment must not become the burst's first message",
    );

    check(
      "a still-typing customer is not answered yet",
      !isBurstReady({ firstAt: ago(3), lastAt: ago(1), now }),
      `quiet window is ${QUIET_WINDOW_MS}ms`,
    );
    check(
      "a customer who stopped typing is answered",
      isBurstReady({ firstAt: ago(30), lastAt: ago(QUIET_WINDOW_MS / 1000 + 1), now }),
      "quiet long enough",
    );
    check(
      "a customer who never stops typing still gets answered",
      isBurstReady({ firstAt: ago(MAX_WAIT_MS / 1000 + 1), lastAt: ago(0), now }),
      `hard cap is ${MAX_WAIT_MS}ms from the first message`,
    );
    check(
      "the wake-up is the earlier of the two deadlines",
      nextWakeAt({ firstAt: ago(3), lastAt: ago(1) }).getTime() === ago(1).getTime() + QUIET_WINDOW_MS,
      "quiet window fires before the hard cap here",
    );
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
