import type { BotTool } from "@/lib/bot/llm";
import { searchProducts } from "@/lib/sales/catalog";
import { getOpenOrderForConversation, recordOrder, setOrderStatus } from "@/lib/sales/orders";
import { prisma } from "@/lib/db";
import { flagShipmentAttention, lockingWestoreShipment } from "@/lib/westore/guard";

export type SalesToolContext = {
  /** Null only for channels with no persistent thread — such an order gets no dedupe. */
  conversationId?: string | null;
  channel: string;
  actor?: string;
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
        const matches = await searchProducts(query);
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
              };
            }),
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
        "under the offer's own sku, never as its separate parts.",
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
        },
        required: ["items"],
      },
      execute: async (args) => {
        const rawItems = Array.isArray(args.items) ? args.items : [];
        const items = rawItems.map((item) => {
          const record = (item ?? {}) as Record<string, unknown>;
          return { sku: String(record.sku ?? ""), quantity: Number(record.quantity ?? 0) };
        });

        // Already with the courier: the parcel's contents and cash amount are fixed at Westore, so
        // the bot must not rebook — the owner gets the request instead (To-do + order card).
        const open = conversationId ? await getOpenOrderForConversation(conversationId) : null;
        const shipment = open ? await lockingWestoreShipment(prisma, open.id) : null;
        if (open && shipment) {
          await flagShipmentAttention(prisma, shipment.id, "customer_change_request", actor, {
            requestedItems: items,
            customerQuote: typeof args.customerQuote === "string" ? args.customerQuote : null,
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

        const result = await recordOrder({
          items,
          conversationId,
          channel: ctx.channel,
          source: "bot",
          actor,
          customerName: typeof args.customerName === "string" ? args.customerName : null,
          customerPhone: typeof args.customerPhone === "string" ? args.customerPhone : null,
          deliveryAddress: typeof args.deliveryAddress === "string" ? args.deliveryAddress : null,
          evidenceQuote: typeof args.customerQuote === "string" ? args.customerQuote : null,
          rawToolCall: args,
        });

        const backordered = result.lines.filter((line) => line.backordered);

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
              result.missingDetails.length > 0
                ? `Order #${result.orderNumber} is saved. Still missing: ${result.missingDetails.join(", ")}. ` +
                  "Confirm the order to the customer, then ask for exactly what is missing, and call " +
                  "record_order again with the same items once you have it."
                : `Order #${result.orderNumber} is saved with everything needed. Confirm the total ` +
                  `(${result.totalGel} GEL) and the cash-on-delivery arrangement to the customer.`,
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
