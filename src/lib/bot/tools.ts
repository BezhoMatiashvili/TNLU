import type { BotTool } from "@/lib/bot/llm";
import { searchProducts } from "@/lib/sales/catalog";
import { getOpenOrderForConversation, recordOrder, setOrderStatus } from "@/lib/sales/orders";
import { prisma } from "@/lib/db";
import { flagShipmentAttention, lockingWestoreShipment } from "@/lib/westore/guard";
import {
  TERMS_NOT_FOUND_REASON,
  checkOwnerTerms,
  freeLineProblems,
  ownerMentionedMoneyOrGift,
  ownerNotes,
  pricesToKeep,
  type OwnerLine,
  type OwnerTermsVerdict,
} from "@/lib/sales/ownerTerms";
import { phoneSeenInWriting } from "@/lib/bot/mediaCore";

/**
 * What stands between a voice message and the order book. A transcription can get a digit wrong, and
 * a phone number that is one digit off sends a courier to nobody (and the confirmation to a stranger),
 * so a number that came only by voice is saved only after it has appeared in writing: typed by the
 * customer, or written by the Page — the bot's own read-back — before this turn.
 */
export type VoiceGate = {
  /** The number is not in anything written in this chat, while a voice message of the customer is: it must be read back first. */
  needsReadBack(phone: string | null | undefined): boolean;
  /** The customer's words, marked when only a voice message says them: a person checking the order later is told. */
  tagQuote(quote: string): string;
};

/** In front of a quote that only a voice message holds. */
export const VOICE_QUOTE_MARK = "[ხმოვანი]";

const squash = (text: string) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, " ").trim();

/**
 * The gate for one turn, from what loadVoiceContext (lib/bot/media.ts) read BEFORE the turn started:
 * the customer's voice transcripts of as far back as the model is shown the thread (reply.ts
 * VOICE_GATE_WINDOW_MS, a week), and everything written in the chat in that time. Taken once and kept,
 * never read again later — a read after the reply is stored would find the bot's own read-back of this
 * very turn, and the number would then count as confirmed before the customer has said a word.
 * Undefined when no voice message of the customer is in play: nothing to gate.
 */
export function voiceGateOf(context: { voiceTexts: readonly string[]; writtenText: string }): VoiceGate | undefined {
  if (context.voiceTexts.length === 0) return undefined;
  const spoken = context.voiceTexts.map(squash).filter(Boolean);
  const written = squash(context.writtenText);
  return {
    needsReadBack: (phone) => Boolean(phone?.trim()) && !phoneSeenInWriting(phone, context.writtenText),
    tagQuote(quote) {
      const wanted = squash(quote);
      if (!wanted || written.includes(wanted)) return quote;
      return spoken.some((text) => text.includes(wanted)) ? `${VOICE_QUOTE_MARK} ${quote}` : quote;
    },
  };
}

/**
 * The safety net's form of the same gate: true when the number may be booked (lib/sales/commitmentCheck.ts phoneGate).
 * Next to voiceGateOf so that the reply path and every test build it the one way: three copies of this one-liner could
 * drift apart without a check noticing (T2-GATE-1).
 */
export function phoneGateOf(voice: VoiceGate | undefined): ((phone: string | null) => boolean) | undefined {
  return voice ? (phone) => !voice.needsReadBack(phone) : undefined;
}

export type SalesToolContext = {
  /** Null only for channels with no persistent thread — such an order gets no dedupe. */
  conversationId?: string | null;
  channel: string;
  actor?: string;
  /**
   * What the owner typed to this customer in the last week, when the model was shown any of it
   * (lib/bot/history.ts). It is what gives record_order its `ownerTerms` and `unitPriceGel`
   * arguments, and what those are checked against (lib/sales/ownerTerms.ts). Without it the tool
   * is exactly as it was: a chat the owner never wrote in has no way to book anything but the
   * catalog price.
   */
  ownerLines?: OwnerLine[];
  /**
   * Set when the customer has sent a voice message the model can be shown (voiceGateOf: within the
   * week the thread is read for). Without it nothing about a phone number is checked: a chat with no
   * voice message is exactly as it was.
   */
  voice?: VoiceGate;
  /**
   * Called once an order has really been written, with the prices the database now holds for it: every
   * line's unit price and the total. The reply guard reads them (lib/bot/reply.ts): a reply may quote a price
   * the booking holds, and only such a price — one the tool refused (a customer's claim, a phone number's
   * digits) stays unquotable. Never throws into the booking: a failing callback is logged and ignored.
   */
  onBooked?: (booked: { unitPrices: number[]; totalGel: number }) => void;
};

/**
 * The commitment test, stated once and used twice — in the record_order tool
 * description and again in the system prompt (lib/bot/context.ts).
 *
 * It is deliberately the same test scripts/analyze-conversations.ts already applies to
 * this business's real Messenger history, where it was tuned against ~2,400 actual
 * conversations. Reusing the exact wording means the live bot and the offline analysis
 * agree on what a sale is, so "104 confirmed orders" keeps meaning one thing.
 *
 * The trap it exists to close: this page's bot itself writes order-shaped prompts
 * ("გსურთ შეკვეთის გაფორმება?"), and a model reading the transcript back will happily
 * treat its own question as evidence the customer said yes.
 */
export const SALE_COMMITMENT_RULE = [
  "Record a sale ONLY when BOTH are true:",
  "(1) the CUSTOMER has explicitly committed to buying — e.g. ვიყიდი / დავჯავშნი / შევუკვეთავ /",
  '    "vikidi" / "davjavshni" / "yes, I\'ll take it" / "send it". Asking about price, comparing',
  '    models, "I\'ll think about it", or going quiet is NOT a commitment;',
  "(2) you have at least TWO of: customer name, phone number, delivery address.",
  "YOU asking whether they want to order is never evidence of anything — only the customer's",
  "own words count. When in doubt, do not record; ask for what is missing instead.",
].join("\n");

/**
 * Tools that let the bot read real stock and write a real order. Same service layer the
 * dashboard and MCP server call, so a sale booked from a Messenger thread and one typed
 * by hand are the same row, moved the same way.
 */
export function salesTools(ctx: SalesToolContext): BotTool[] {
  const actor = ctx.actor ?? "bot";
  const conversationId = ctx.conversationId ?? null;
  const ownerLines = ctx.ownerLines ?? [];
  const ownerTermsOn = ownerLines.length > 0;

  return [
    {
      name: "check_stock",
      description:
        "Look up products in the real catalog with their current availability and price in GEL. " +
        "Call this before promising availability, quoting a price, or recording an order — never " +
        "answer those from memory. The query can be in Georgian, in Georgian written with Latin " +
        "letters, or in English, in the customer's own words. The moment the customer states how " +
        "many units they want, call this again with quantity set to that number — this is the ONLY " +
        "way to learn whether that many can actually be fulfilled; it never reveals the real count.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "What the customer is asking for, in their own words (e.g. 'მზის პანელით კამერა', " +
              "'4g kamera', 'indoor wifi camera').",
          },
          quantity: {
            type: "integer",
            description:
              "How many units the customer said they want, if a number has been mentioned. Omit this " +
              "when no quantity has come up yet.",
          },
        },
        required: ["query"],
      },
      readOnly: true,
      execute: async (args) => {
        const query = typeof args.query === "string" ? args.query : "";
        const rawQuantity = Number(args.quantity);
        const quantity = Number.isInteger(rawQuantity) && rawQuantity > 0 ? rawQuantity : null;
        // As THIS conversation sees the shelf: units its own pending order holds count as available
        // to it (lib/sales/catalog.ts CatalogOptions) — the same rule recordOrder applies.
        const matches = await searchProducts(query, 5, { conversationId });
        return {
          content: {
            // priceGel is only present when available=true — never handed to the model
            // for an out-of-stock match at all, so there is no number left for it to
            // quote regardless of whether it respects the "available" flag. The same
            // structural fix as the baked-in catalog in lib/sales/catalog.ts: observed
            // live, the model quoted an out-of-stock item's price anyway when the price
            // was present alongside an available=false flag it was merely told to check.
            //
            // sufficientForQuantity answers "can THIS MANY be fulfilled", never the count
            // itself — the model has no other way to learn that a requested quantity is
            // too high, since the actual stockQty never reaches it. Observed live 07 Sep:
            // asked for 4 of a camera with 3 on the shelf, the bot had nothing to check
            // that against, so it asked for the customer's name/phone/address for 4 units
            // and only would have found out it could not deliver them after record_order
            // — or worse, after the safety net silently filed it as a lost sale instead.
            //
            // An offer (kind "offer") says what it includes and whether delivery is free,
            // and gets the same treatment otherwise: its availability is how many complete
            // sets the shelf can make (lib/sales/bundles.ts), so a kit whose card ran out is
            // unavailable even while the camera alone is not.
            matches: matches.map((p) => {
              const available = p.stockQty > 0;
              const offer = p.kind === "bundle";
              return {
                sku: p.sku,
                name: p.name,
                nameKa: p.nameKa,
                ...(offer
                  ? {
                      kind: "offer",
                      includes: p.contents.map((part) => `${part.quantity} × ${part.nameKa ?? part.name}`),
                      freeDelivery: p.freeDelivery,
                    }
                  : {}),
                ...(available ? { priceGel: p.salePriceGel } : {}),
                available,
                ...(quantity !== null ? { sufficientForQuantity: p.stockQty >= quantity } : {}),
                ...(p.reservedQty ? { inThisCustomersOrder: p.reservedQty } : {}),
              };
            }),
            ...(matches.some((p) => p.reservedQty)
              ? {
                  reserved:
                    "inThisCustomersOrder = units already booked for THIS customer in their own order. They are " +
                    "held for them and already counted in available / sufficientForQuantity, which mean the TOTAL " +
                    "this customer can have — so pass quantity as the total they will have, including what is " +
                    "already in their order. Never tell this customer their own order is unavailable.",
                }
              : {}),
            note:
              matches.length === 0
                ? "Nothing in the catalog matches. Do not invent a product — say it is not available and offer what is."
                : quantity !== null
                  ? "Only offer items with available=true — those are the only ones with a priceGel at all. " +
                    "sufficientForQuantity says whether the requested quantity can be fulfilled RIGHT NOW — " +
                    "never the real stock count, and never say it. When it is false, do NOT ask for the " +
                    "customer's name, phone, or address for that quantity: tell them honestly (without ever " +
                    "stating how many you actually have) that you can't provide that many right now, and " +
                    "either offer to sell what you can or offer to take a phone number for when more arrives."
                  : "Only offer items with available=true — those are the only ones with a priceGel at all. " +
                    "An item with no priceGel is out of stock: never invent a price for it, just say it's " +
                    "unavailable and suggest an available alternative.",
            ...(matches.some((p) => p.kind === "bundle" && p.stockQty > 0)
              ? {
                  offers:
                    "A match with kind=offer is a set sold as ONE item at its own priceGel, booked under its " +
                    "own sku. When an available offer includes what the customer wants, lead with the offer " +
                    "and say what comes with it (and free delivery when freeDelivery is true).",
                }
              : {}),
          },
        };
      },
    },

    {
      name: "record_order",
      description:
        "Save a confirmed sale to the business database and take its units out of stock. " +
        `\n\n${SALE_COMMITMENT_RULE}\n\n` +
        "Pass the COMPLETE basket every time. Calling this again for the same conversation " +
        "updates that same order and adjusts stock by the difference — it does NOT create a " +
        "second order — so use it again whenever the customer adds an item, changes a quantity, " +
        "or finally gives the detail that was missing. Never call it twice to mean 'two of these'; " +
        "set quantity instead. An offer (a set such as camera + memory card) is ONE item: book it " +
        "under the offer's own sku, never as its separate parts." +
        (ownerTermsOn
          ? " If the OWNER promised this customer a price, a discount or a gift inside an <owner> block, " +
            "pass the owner's words as ownerTerms and that price as unitPriceGel on the item it applies to. " +
            "The check only looks for the number in something the owner typed: it cannot tell a promise from a " +
            "refusal, an offer that has ended, another product's price or a deposit, so read the owner's words " +
            "yourself. The result says what was really booked."
          : ""),
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            description: "Every product or offer in this order. Use sku values returned by check_stock.",
            items: {
              type: "object",
              properties: {
                sku: { type: "string", description: "Product or offer sku from the catalog." },
                quantity: { type: "integer", description: "How many units, 1 or more." },
                ...(ownerTermsOn
                  ? {
                      unitPriceGel: {
                        type: "number",
                        description:
                          "ONLY when the owner promised this customer a different price for this item inside an " +
                          "<owner> block: that price per unit in GEL, or 0 for something the owner promised as a " +
                          "gift. Only while that promise still stands: an offer the owner limited to a day or a " +
                          "date (\"only today\", \"until Sunday\") is over once it has passed (the block's `when` " +
                          "says how long ago it was written); then leave the price out. Leave it out in every other " +
                          "case — never pass the catalog price, and never a price the customer asked for or says " +
                          "they were promised.",
                      },
                    }
                  : {}),
              },
              required: ["sku", "quantity"],
            },
          },
          customerName: { type: "string", description: "Customer's name, if given." },
          customerPhone: { type: "string", description: "Phone number, if given." },
          deliveryAddress: { type: "string", description: "Delivery address (city/street), if given." },
          customerQuote: {
            type: "string",
            description:
              "The customer's own words committing to the purchase, copied verbatim. This is the " +
              "evidence a human will check later — do not paraphrase it and never quote yourself.",
          },
          deliveryNote: {
            type: "string",
            description:
              "Only what the CUSTOMER asked for that a person must act on and that has no field above: a " +
              "preferred delivery day, a second phone number, an entrance/floor/landmark, a call-before-" +
              "delivery request. Save it here and tell the customer it has been passed on to the team — " +
              "never confirm it will happen: no delivery day, time or call is guaranteed.",
          },
          ...(ownerTermsOn
            ? {
                ownerTerms: {
                  type: "string",
                  description:
                    "What the OWNER arranged with this customer for this order, copied word for word from an " +
                    "<owner> block: a price, a gift, a bank transfer, a delivery day. It is saved on the order " +
                    "for the team. Never put the customer's words or your own here.",
                },
              }
            : {}),
        },
        required: ["items"],
      },
      execute: async (args) => {
        const rawItems = Array.isArray(args.items) ? args.items : [];
        const requested = rawItems.map((item) => {
          const record = (item ?? {}) as Record<string, unknown>;
          return {
            sku: String(record.sku ?? ""),
            quantity: Number(record.quantity ?? 0),
            unitPriceGel: typeof record.unitPriceGel === "number" ? record.unitPriceGel : null,
          };
        });
        const ownerTermsArg = typeof args.ownerTerms === "string" ? args.ownerTerms.trim() : "";

        // A price or gift the owner promised is booked as promised, but only what code finds in the
        // owner's own stored lines (lib/sales/ownerTerms.ts). Everything else books at the catalog
        // price exactly as before, and the result below tells the model so. A failure here must not
        // cost the order: it is booked without the owner's terms.
        let owner: OwnerTermsVerdict | null = null;
        if (ownerTermsOn && (ownerTermsArg || requested.some((item) => item.unitPriceGel !== null))) {
          try {
            const skus = [...new Set(requested.map((item) => item.sku.trim().toLowerCase()).filter(Boolean))];
            const catalog = await prisma.product.findMany({
              where: { sku: { in: skus, mode: "insensitive" } },
              select: { sku: true, salePriceGel: true },
            });
            const priceBySku = new Map(catalog.map((product) => [product.sku.toLowerCase(), Number(product.salePriceGel)]));
            owner = checkOwnerTerms({
              items: requested.map((item) => ({
                ...item,
                catalogPriceGel: priceBySku.get(item.sku.trim().toLowerCase()) ?? null,
              })),
              ownerTerms: ownerTermsArg,
              ownerLines,
            });
          } catch (err) {
            console.error("[bot] checking the owner's terms failed; booking at the catalog price:", err instanceof Error ? err.message : String(err));
          }
        }
        const open = conversationId ? await getOpenOrderForConversation(conversationId) : null;
        // An order that carries what the owner arranged keeps its prices. recordOrder puts an active
        // special offer's price ahead of the price a line already has, so a later call that only adds
        // a detail would replace the owner's price with the offer's; a price passed explicitly is the
        // one thing that beats the offer, so each line's stored price is passed (a price verified in
        // this very call comes first).
        let kept: Map<string, number>;
        try {
          kept = pricesToKeep({
            requested,
            verified: owner?.prices ?? new Map(),
            openNotes: open?.notes,
            openLines: (open?.items ?? []).map((line) => ({ sku: line.product.sku, unitPriceGel: Number(line.unitPriceGel) })),
          });
        } catch (err) {
          // Optional: without it the order is booked as it was before this existed, not refused.
          console.error("[bot] keeping the arranged prices failed; booking without it:", err instanceof Error ? err.message : String(err));
          kept = new Map(owner?.prices ?? []);
        }
        const items = requested.map((item) => {
          const price = kept.get(item.sku.trim().toLowerCase());
          return { sku: item.sku, quantity: item.quantity, ...(price !== undefined ? { unitPriceGel: price } : {}) };
        });

        // Already with the courier: the parcel's contents and cash amount are fixed at Westore, so
        // the bot must not rebook — the owner gets the request instead (To-do + order card).
        const shipment = open ? await lockingWestoreShipment(prisma, open.id) : null;
        if (open && shipment) {
          // The new details ride along with the change request: the prompt now routes every
          // post-booking detail (a fuller address, a second phone, a delivery wish) through
          // record_order, and without them the owner would see a request naming the same items.
          const given = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
          await flagShipmentAttention(prisma, shipment.id, "customer_change_request", actor, {
            requestedItems: items,
            customerQuote: typeof args.customerQuote === "string" ? args.customerQuote : null,
            ...(given(args.customerName) ? { customerName: given(args.customerName) } : {}),
            ...(given(args.customerPhone) ? { customerPhone: given(args.customerPhone) } : {}),
            ...(given(args.deliveryAddress) ? { deliveryAddress: given(args.deliveryAddress) } : {}),
            ...(given(args.deliveryNote) ? { deliveryNote: given(args.deliveryNote) } : {}),
          });
          return {
            content: {
              ok: false,
              withCourier: true,
              orderNumber: open.orderNumber,
              instruction:
                `Order #${open.orderNumber} is already with the courier company, so it cannot be changed here. ` +
                "Do not record another order. Tell the customer that a colleague will contact them shortly about the change.",
            },
          };
        }

        // A gift line that is already on the order keeps its price whatever its quantity (recordOrder carries a
        // line's price forward), so the cap checkOwnerTerms applies when a gift is created is applied again here,
        // before anything is written: a restated basket of five free cards next to one camera was booked as given
        // and took five cards off the shelf (GIFT-3). Nothing is saved, and the result says how many are allowed.
        const giftProblems = freeLineProblems({
          requested,
          verified: owner?.prices ?? new Map(),
          prices: kept,
          openNotes: open?.notes,
          openLines: (open?.items ?? []).map((line) => ({ sku: line.product.sku, quantity: line.quantity, unitPriceGel: Number(line.unitPriceGel) })),
        });
        if (giftProblems.length > 0) {
          return {
            content: {
              ok: false,
              giftLimit: true,
              instruction:
                "Nothing was saved. " +
                giftProblems
                  .map((problem) => `${problem.sku} is on this order as a gift the owner arranged (${problem.storedQuantity} free), a gift is one per paid unit, and you asked for ${problem.requestedQuantity}`)
                  .join("; ") +
                ". Do not book more of it free and do not promise it. Call record_order again with at most " +
                giftProblems.map((problem) => `${problem.allowedQuantity} of ${problem.sku}`).join(", ") +
                " (or without it), and tell the customer that the gift covers only that many. A larger gift is booked only " +
                "when you pass unitPriceGel 0 for it together with the owner's words as ownerTerms: the tool checks that " +
                "against the owner's own messages.",
            },
          };
        }

        // A delivery wish is appended to the order's notes, never written over them: the notes may
        // already hold an earlier wish or the safety net's provenance line. Observed live (#155,
        // #159): the bot told customers "we'll deliver on the 5th" / "same-day +10 ₾" and saved it
        // nowhere, so the owner had no way to know.
        //
        // On ONE line: the customer's words reach this argument, and a line break in it would start a new line
        // of the notes, where "Owner arranged: «…»" or "CHECK OWNER PRICE …" typed by a customer reads as the
        // stamp or the flag that the price pin and the order page look for (R2-STAMP-FLAGS-1). All four breaks
        // a multiline regexp treats as the start of a line.
        const deliveryNote = typeof args.deliveryNote === "string" ? args.deliveryNote.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim() : "";
        const withWish = deliveryNote
          ? open?.notes?.includes(deliveryNote)
            ? open.notes
            : [open?.notes, `Customer: ${deliveryNote}`].filter(Boolean).join("\n")
          : undefined;
        // What the owner arranged goes on the order in the owner's own words, so whoever packs it
        // sees the promise and not only a number that differs from the catalog. Appended once, like
        // the customer's wish, and kept apart from it: "Customer:" is a wish, this is a commitment. The
        // stamp is written whenever the STAMP is missing, not whenever the bare words are: after an
        // owner-first booking they already sit inside "Owner answered in the chat: «…»", and an order
        // without the stamp is one pricesToKeep cannot see (OFFER-7). Beside it, a CHECK OWNER PRICE line for
        // anything booked below the catalog price on the owner's word: the check behind it is lexical and
        // cannot tell a promise from a refusal, so a person is told what was booked and on which words
        // (MONEY-1), and for a price that was asked for and refused while the owner's words were saved, that
        // the arrangement is on the order but not in its total (ARR-6). And when the owner named an amount or a gift
        // anywhere in what the model was shown and no price he arranged ends up on the order (the model passed none,
        // or only his words, or the price was refused), CHECK PRICE: the safety net marks such an order, and a live
        // booking at the catalog price after an earlier owner price used to leave nothing anywhere (R2-STAMP-FLAGS-1).
        const ownerQuote = owner?.quote ?? null;
        const notesSoFar = withWish ?? open?.notes ?? null;
        const refusedAskedFor = (owner?.lines ?? []).some(
          (line) => line.status === "refused" && kept.get(line.sku.trim().toLowerCase()) !== line.requestedUnitPriceGel,
        );
        const notes = ownerNotes({
          notesSoFar,
          withWish,
          quote: ownerQuote,
          quoteAt: owner?.quoteAt ?? null,
          lowered: owner?.lowered ?? [],
          unbookable: (owner?.prices.size ?? 0) === 0 && refusedAskedFor,
          checkPrice: ownerTermsOn && ownerMentionedMoneyOrGift(ownerLines),
        });

        // A number that came only by voice is not saved yet. Here, at the last moment before the order
        // is written, so nothing about the call has changed anything by the time it is refused. A number
        // the open order already holds is not asked about again: whatever put it there was already
        // past this check, or past it by the customer's own typing.
        const phone = typeof args.customerPhone === "string" ? args.customerPhone : null;
        if (ctx.voice && phone && ctx.voice.needsReadBack(phone) && !(open?.customerPhone && phoneSeenInWriting(phone, open.customerPhone))) {
          return {
            content: {
              ok: false,
              needsConfirmation: true,
              instruction:
                `Nothing was saved. The phone number ${phone.trim()} reached you only through a voice message, and a ` +
                "transcription can get a digit wrong, which would send the courier to nobody. In your reply write the " +
                "number back to the customer, every digit, and ask whether it is right — and read back, with it, any " +
                "name or address that also came by voice. Once the customer has confirmed it (or typed it " +
                "themselves), call record_order again with the same items and details.",
            },
          };
        }

        const result = await recordOrder({
          items,
          conversationId,
          channel: ctx.channel,
          source: "bot",
          actor,
          customerName: typeof args.customerName === "string" ? args.customerName : null,
          customerPhone: phone,
          deliveryAddress: typeof args.deliveryAddress === "string" ? args.deliveryAddress : null,
          // What the customer said by voice is marked as such, for whoever checks the order later.
          evidenceQuote: typeof args.customerQuote === "string" ? (ctx.voice ? ctx.voice.tagQuote(args.customerQuote) : args.customerQuote) : null,
          ...(notes !== undefined ? { notes } : {}),
          rawToolCall: args,
        });
        try {
          ctx.onBooked?.({ unitPrices: result.lines.map((line) => line.unitPriceGel), totalGel: result.totalGel });
        } catch (err) {
          console.error("[bot] reading the booked prices failed; the order stands:", err instanceof Error ? err.message : String(err));
        }

        const backordered = result.lines.filter((line) => line.backordered);
        // A re-call that only added a detail (address, phone, delivery wish) to an unchanged basket.
        // Telling the bot to "confirm the total" here made it restate the price after every detail,
        // which the owner does not want (27 Oct).
        const detailOnly =
          Boolean(open) &&
          result.updatedExisting &&
          open!.items.length === result.lines.length &&
          result.lines.every((line) =>
            open!.items.some(
              (item) =>
                item.product.sku === line.sku &&
                item.quantity === line.quantity &&
                // A price the owner arranged after the booking changes the total: that is not a detail.
                (!owner || Number(item.unitPriceGel) === line.unitPriceGel),
            ),
          );

        // What became of the owner's terms, said in the result because the result is all the model
        // goes by: a price it asked for and did not get must never be the one it then confirms.
        const bookedPrice = (sku: string) => result.lines.find((line) => line.sku.toLowerCase() === sku.trim().toLowerCase())?.unitPriceGel;
        const applied = (owner?.lines ?? []).filter((line) => line.status === "applied");
        const refused = (owner?.lines ?? []).flatMap((line) =>
          line.status === "refused" && bookedPrice(line.sku) !== line.requestedUnitPriceGel ? [line] : [],
        );
        const ownerNoted = Boolean(ownerQuote);
        // The owner's words were saved but the price the model asked for was refused: nothing was booked as
        // arranged ("30 ლარს დაგიკლებთ", a percentage, a surcharge — the booking cannot express them). The result
        // used to say three things at once ("confirm the total", "tell the customer only the total below", "do not
        // state a total that contradicts what the owner arranged"), and whatever the model wrote broke one of them.
        // It says one thing the model can follow, and promises nothing nobody keeps: no "a colleague will confirm".
        const unbookable = ownerNoted && applied.length === 0 && refused.length > 0;
        // A price refused only because the words passed as ownerTerms are in no owner line is one the model can fix.
        const fixable = refused.some((line) => line.reason === TERMS_NOT_FOUND_REASON);
        const ownerInstruction = unbookable
          ? [
              `The order stands at the regular total (${result.totalGel} GEL). The owner arranged something with this customer that could ` +
                "not be booked automatically: state no total, and tell the customer that what the owner arranged with them is noted on the order.",
            ]
          : [
              applied.length > 0
                ? `Booked at the price the owner arranged: ${applied.map((line) => `${line.sku} at ${line.unitPriceGel} GEL`).join(", ")}.`
                : null,
              refused.length > 0
                ? `NOT booked at the price you passed: ${refused
                    .map((line) => `${line.sku} (${line.requestedUnitPriceGel} GEL — ${line.reason}; booked at ${bookedPrice(line.sku)} GEL)`)
                    .join("; ")}. ` +
                  (fixable
                    ? "If the owner really promised that price, call record_order again now with ownerTerms copied word for word from the <owner> block " +
                      "that says so; otherwise tell the customer only the total below, and never promise the other price."
                    : "Tell the customer only the total below, and never promise the other price.")
                : null,
              ownerNoted
                ? "What the owner arranged is saved on the order for the team. Do not state a total, a way to pay " +
                  "or a delivery time that contradicts it."
                : ownerTermsArg
                  ? "The words you passed as ownerTerms are not in any message the owner typed in this chat, so " +
                    "nothing was saved from them. Do not present them to the customer as agreed."
                  : null,
            ].filter(Boolean);

        return {
          content: {
            ok: true,
            orderNumber: result.orderNumber,
            updatedExistingOrder: result.updatedExisting,
            totalGel: result.totalGel,
            items: result.lines.map((line) => ({
              sku: line.sku,
              name: line.name,
              quantity: line.quantity,
              unitPriceGel: line.unitPriceGel,
            })),
            missingDetails: result.missingDetails,
            // The tool result is the model's only feedback channel, so it says what to
            // do next rather than just what happened.
            instruction:
              (result.missingDetails.length > 0
                ? `Order #${result.orderNumber} is saved. Still missing: ${result.missingDetails.join(", ")}. ` +
                  "Confirm the order to the customer, then ask for exactly what is missing, and call " +
                  "record_order again with the same items once you have it."
                : unbookable
                  ? `Order #${result.orderNumber} is saved.`
                  : detailOnly
                    ? `Order #${result.orderNumber} is updated with the new detail. Tell the customer briefly that ` +
                      "it is noted — do not restate the total or the price."
                    : ownerNoted
                      ? // Not "and the cash-on-delivery arrangement": the owner may have arranged a transfer,
                        // and this sentence would have the bot tell the customer otherwise.
                        `Order #${result.orderNumber} is saved with everything needed. Confirm the total ` +
                        `(${result.totalGel} GEL) to the customer.`
                      : `Order #${result.orderNumber} is saved with everything needed. Confirm the total ` +
                        `(${result.totalGel} GEL) and the cash-on-delivery arrangement to the customer.`) +
              (ownerInstruction.length > 0 ? ` ${ownerInstruction.join(" ")}` : ""),
            ...(owner
              ? {
                  ownerTerms: {
                    applied: applied.map((line) => ({ sku: line.sku, unitPriceGel: line.unitPriceGel })),
                    notApplied: refused.map((line) => ({
                      sku: line.sku,
                      requestedUnitPriceGel: line.requestedUnitPriceGel,
                      reason: line.reason,
                    })),
                    savedOnOrder: ownerNoted,
                  },
                }
              : {}),
            ...(backordered.length > 0
              ? {
                  warning:
                    `These are now oversold: ${backordered.map((l) => l.sku).join(", ")}. The order is ` +
                    "recorded, but do NOT promise a delivery date — say a colleague will confirm timing.",
                }
              : {}),
          },
        };
      },
    },

    {
      name: "cancel_order",
      description:
        "Cancel the order already recorded in this conversation and put its units back in stock. " +
        "Use ONLY when the customer explicitly withdraws (e.g. 'გავაუქმებ', 'I changed my mind', " +
        "'cancel it'). Do not use it for hesitation or questions.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "The customer's stated reason, if any." },
        },
        required: [],
      },
      execute: async (args) => {
        if (!conversationId) {
          return { content: { error: "There is no conversation context, so no order can be cancelled here." } };
        }
        const open = await getOpenOrderForConversation(conversationId);
        if (!open) {
          return {
            content: { error: "No open order exists in this conversation — there is nothing to cancel." },
          };
        }
        const shipment = await lockingWestoreShipment(prisma, open.id);
        if (shipment) {
          await flagShipmentAttention(prisma, shipment.id, "customer_cancel_request", actor, {
            reason: typeof args.reason === "string" ? args.reason : null,
          });
          return {
            content: {
              ok: false,
              withCourier: true,
              orderNumber: open.orderNumber,
              instruction:
                `Order #${open.orderNumber} is already with the courier company, so it cannot be cancelled here. ` +
                "Tell the customer that a colleague will contact them shortly to arrange the cancellation.",
            },
          };
        }
        const result = await setOrderStatus(open.id, "cancelled", actor);
        return {
          content: {
            ok: true,
            orderNumber: result.orderNumber,
            stockRestored: result.stockRestored,
            reason: typeof args.reason === "string" ? args.reason : null,
            instruction:
              `Order #${result.orderNumber} is cancelled and its stock is back. Acknowledge this ` +
              "politely and leave the door open for a future purchase.",
          },
        };
      },
    },
  ];
}
