import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as ops from "./ops.js";
import { errorResult, textResult } from "./result.js";
import { PRODUCT_LABEL, SEGMENT_FAMILIES } from "../../src/lib/competitors/labels";

const PREVIEW_NOTE = "PREVIEW ONLY — nothing was changed. Call this tool again with confirm:true to apply it.";

/** Same rule as the ads tools: a preview must never read as done. */
function gatedResult(data: unknown) {
  const status = (data as { status?: string } | null)?.status;
  if (status === "preview") return textResult({ applied: false, note: PREVIEW_NOTE, ...(data as object) });
  if (status === "success") return textResult({ applied: true, ...(data as object) });
  return textResult(data);
}

function handler<A>(run: (args: A) => Promise<unknown>, wrap: (data: unknown) => ReturnType<typeof textResult> = textResult) {
  return async (args: A) => {
    try {
      return wrap(await run(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

const orderRef = {
  orderNumber: z.number().int().positive().optional().describe("The order number the owner uses, e.g. 151 for #151."),
  orderId: z.string().uuid().optional(),
};

const productRef = {
  sku: z.string().optional().describe("The product's sku, e.g. solar-4g (get_stock lists them)."),
  productId: z.string().uuid().optional(),
};

const orderLine = z.object({
  sku: z.string(),
  quantity: z.number().int().positive(),
  unitPriceGel: z.number().min(0).optional().describe("Agreed price per unit; omit for the catalog price."),
});

const productFields = {
  name: z.string().optional(),
  nameKa: z.string().nullable().optional().describe("Georgian name the bot uses with customers."),
  description: z
    .string()
    .nullable()
    .optional()
    .describe("What the bot knows and tells customers about the product (facts, specs, what's in the box)."),
  salePriceGel: z.number().positive().optional().describe("Price the bot quotes, in ₾."),
  aliases: z.array(z.string()).optional().describe("Other names customers use; replaces the whole list."),
  isActive: z
    .boolean()
    .optional()
    .describe("false hides it from the bot and the order form; offers that contain it keep selling — switch those off too."),
};

const newSku = z
  .string()
  .optional()
  .describe("Rename the sku. Personal prices for chats (special offers) are keyed by sku and stop applying to it.");

const offerPart = z.object({ sku: z.string().describe("An item sku (not an offer)."), quantity: z.number().int().positive() });

const newProductLine = z.object({
  newProduct: z.object({
    sku: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "lowercase letters, digits and single hyphens, e.g. solar-5g")
      .describe("New sku: lowercase letters, digits and single hyphens, e.g. solar-5g."),
    name: z.string(),
    nameKa: z.string().optional(),
    category: z.string().optional(),
    salePriceGel: z.number().positive(),
  }),
  quantity: z.number().int().positive(),
  unitCostGel: z.number().min(0),
});

const poLine = z.union([
  z.object({ sku: z.string(), quantity: z.number().int().positive(), unitCostGel: z.number().min(0) }),
  newProductLine,
]);

const poLineChange = z.union([
  z.object({
    sku: z.string(),
    quantity: z.number().int().min(0).describe("The line's new quantity; 0 removes the line."),
    unitCostGel: z.number().min(0).optional().describe("Omit to keep the line's cost; needed for a sku new on this PO."),
  }),
  newProductLine,
]);

const poFields = {
  supplierId: z.string().uuid().optional(),
  supplierName: z.string().optional().describe("Instead of supplierId: part of the supplier's name."),
  orderedAt: z.string().optional().describe("YYYY-MM-DD"),
  expectedAt: z.string().optional().describe("YYYY-MM-DD, when the goods should arrive."),
  shippingCostGel: z.number().min(0).optional(),
  customsCostGel: z.number().min(0).optional(),
  otherCostGel: z.number().min(0).optional(),
  trackingNumber: z.string().optional(),
  invoiceNumber: z.string().optional(),
  notes: z.string().optional(),
  lines: z
    .array(poLine)
    .optional()
    .describe("Each line: {sku, quantity, unitCostGel} for a product we sell, or {newProduct, quantity, unitCostGel}."),
};

/** Report segments the insights route resolves; anything else silently became "All cameras". */
const SEGMENTS = [...Object.keys(SEGMENT_FAMILIES), ...Object.keys(PRODUCT_LABEL).filter((type) => type !== "not_camera")] as [
  string,
  ...string[],
];

const pageId = z
  .string()
  .regex(/^\d+$/, "the advertiser's numeric Facebook page id")
  .describe("The advertiser's numeric Facebook page id (get_competitor_coverage lists them), not its name.");

const competitorJob = z.enum([
  "analyze_ad",
  "teardown_ad",
  "market_report",
  "scan",
  "label_customer_voice",
  "refresh_profile",
  "write_ad_ideas",
]);

/**
 * Running the shop from any Claude surface: every dashboard capability except code changes,
 * Westore credentials and Meta logins (those stay in the browser).
 */
export function registerOpsTools(server: McpServer) {
  // --- Orders ---

  server.registerTool(
    "get_order",
    {
      description:
        "One customer order with its items, customer details, notes and, if it was handed to Westore, the shipment " +
        "state (Westore order #, status, tracking).",
      inputSchema: orderRef,
    },
    handler(ops.getOrderTool),
  );

  server.registerTool(
    "create_order",
    {
      description:
        "Record a new customer order, e.g. one taken by phone, exactly like the dashboard's New order form. Stock is " +
        "reserved at once. It is refused when an item is out of stock, unless allowBackorder:true. Prices default to " +
        "the catalog. Pass conversationId to tie it to a Messenger chat. Cash on delivery: the order is pending until " +
        "it is delivered.",
      inputSchema: {
        items: z.array(orderLine).min(1),
        customerName: z.string().optional(),
        customerPhone: z.string().optional(),
        deliveryAddress: z.string().optional().describe("Include the city — Westore needs it."),
        notes: z.string().optional(),
        channel: z.enum(["messenger", "phone", "walk-in"]).optional().describe("Default phone."),
        conversationId: z.string().optional(),
        allowBackorder: z.boolean().optional(),
      },
    },
    handler(ops.createOrderTool),
  );

  server.registerTool(
    "update_order",
    {
      description:
        "Edit an order: the customer's name, phone, address, notes, or the basket. Fields you leave out keep their " +
        "current values. items, if passed, replaces the whole basket; stock moves by the difference. A line without " +
        "unitPriceGel keeps the price it was agreed at (a new line gets the catalog or the chat's personal price). " +
        "Only pending orders' baskets can change. Refused once the order is with Westore.",
      inputSchema: {
        ...orderRef,
        items: z
          .array(
            orderLine.extend({
              unitPriceGel: z.number().min(0).optional().describe("Omit to keep the line's agreed price; pass to set a new one."),
            }),
          )
          .min(1)
          .optional(),
        customerName: z.string().optional(),
        customerPhone: z.string().optional(),
        deliveryAddress: z.string().optional(),
        notes: z.string().optional(),
        channel: z.enum(["messenger", "phone", "walk-in"]).optional(),
        allowBackorder: z.boolean().optional(),
      },
    },
    handler(ops.updateOrderTool),
  );

  server.registerTool(
    "delete_order",
    {
      description:
        "Permanently delete a cancelled or lost order (a pending one must be cancelled first with set_order_status). " +
        "confirm defaults to false: preview only.",
      inputSchema: { ...orderRef, confirm: z.boolean().optional() },
    },
    handler(ops.deleteOrderTool, gatedResult),
  );

  // --- Westore delivery ---

  server.registerTool(
    "send_order_to_westore",
    {
      description:
        "Register a pending order with Westore (our courier/warehouse) as a delivery, like the order page's " +
        "'Westore-ში გაგზავნა' button. Step 1, without confirm, returns a PREVIEW and sends nothing. It shows the " +
        "prefilled form (city, shipping type, name, phone, address, cash on delivery), the items, blockers, warnings, " +
        "possible duplicates already in the cabinet, and a confirmToken. Show it to the owner. Step 2, only after the " +
        "owner approves: call with confirm:true, that confirmToken and the same cityId/shippingType. Omit both if they " +
        "kept the suggestion. If the preview listed duplicates, also pass duplicateDecision: 'link:<westoreOrderId>' " +
        "when it is the same order, or 'send_anyway'. Only city and shipping type can be chosen here. Name, phone, " +
        "address and COD come from the order, so fix those with update_order first. The result says applied:true only " +
        "when the Westore order was created and read back. applied:'unknown' means do NOT resend: check the cabinet.",
      inputSchema: {
        ...orderRef,
        cityId: z.string().optional().describe("Westore city id, from the preview's suggestion or city list."),
        shippingType: z.string().optional(),
        duplicateDecision: z.string().optional(),
        confirm: z.boolean().optional(),
        confirmToken: z.string().optional(),
      },
    },
    handler(ops.sendOrderToWestoreTool),
  );

  server.registerTool(
    "get_westore_shipment",
    {
      description:
        "Westore state of one order: whether it was sent, the Westore order #, its status (ახალი, მუშავდება, " +
        "დასრულებული…), tracking, delivery tariff and history. Statuses sync from the cabinet automatically. " +
        "preview:true also builds the send form, which reads the live cabinet, so use it sparingly.",
      inputSchema: { ...orderRef, preview: z.boolean().optional() },
    },
    handler(ops.getWestoreShipmentTool),
  );

  server.registerTool(
    "list_westore_shipments",
    {
      description:
        "Orders handed to Westore, newest activity first, with status, tracking, COD, city, anything needing the " +
        "owner's attention, and recent history. state: sending | unknown (posted, not yet read back) | sent | " +
        "delivered | closed (cancelled/returned) | failed | unlinked.",
      inputSchema: { state: z.string().optional(), limit: z.number().int().positive().optional() },
    },
    handler(ops.listWestoreShipmentsTool),
  );

  server.registerTool(
    "get_westore_finance",
    {
      description:
        "Latest money picture read from the Westore cabinet: this month's cash collected (COD), Westore's commission, " +
        "payout, delivery costs, warehouse and transport debt, and the stock Westore holds per product.",
      inputSchema: {},
    },
    handler(ops.getWestoreFinanceTool),
  );

  // --- Catalog & offers ---

  server.registerTool(
    "get_product",
    {
      description:
        "Everything about one product: price, stock, description (what the bot tells customers), aliases, photos. " +
        "For an offer (bundle): its contents and how many can be sold from the parts in stock.",
      inputSchema: productRef,
    },
    handler(ops.getProductTool),
  );

  server.registerTool(
    "update_product",
    {
      description:
        "Change a product: price, name, Georgian name, description (the facts the bot uses with customers), aliases, " +
        "category, or isActive. Only the fields you pass change. A price or description change previews first (old " +
        "and new); call again with confirm:true once the owner approves. Stock is not set here; use adjust_stock. " +
        "Changes reach the bot's next reply.",
      inputSchema: {
        ...productRef,
        ...productFields,
        confirm: z.boolean().optional(),
        category: z.string().nullable().optional(),
        newSku: newSku,
      },
    },
    handler(ops.updateProductTool, gatedResult),
  );

  server.registerTool(
    "create_product",
    {
      description: "Add a new item to the catalog (a camera, card, accessory). For a bundle of items use create_offer.",
      inputSchema: {
        sku: z.string(),
        name: z.string(),
        salePriceGel: z.number().positive(),
        nameKa: z.string().optional(),
        category: z.string().optional(),
        description: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        isActive: z.boolean().optional(),
        initialStock: z.number().int().min(0).optional(),
      },
    },
    handler(ops.createProductTool),
  );

  server.registerTool(
    "list_offers",
    {
      description: "Every offer (bundle/kit, e.g. camera + 64GB card) with its price, contents, and how many sets stock can make.",
      inputSchema: {},
    },
    handler(ops.listOffersTool),
  );

  server.registerTool(
    "create_offer",
    {
      description:
        "Create an offer: several items sold together at one price (e.g. camera + memory card kit). Its stock is " +
        "whatever its items can make.",
      inputSchema: {
        sku: z.string(),
        name: z.string(),
        salePriceGel: z.number().positive(),
        parts: z.array(offerPart).min(1),
        nameKa: z.string().optional(),
        description: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        isActive: z.boolean().optional(),
        freeDelivery: z.boolean().optional(),
      },
    },
    handler(ops.createOfferTool),
  );

  server.registerTool(
    "update_offer",
    {
      description:
        "Change an offer's price, names, description, aliases, free delivery, contents (parts replaces the list), " +
        "or switch it on/off with isActive. Only the fields you pass change. A price or description change previews " +
        "first; call again with confirm:true once the owner approves.",
      inputSchema: {
        ...productRef,
        ...productFields,
        confirm: z.boolean().optional(),
        parts: z.array(offerPart).min(1).optional(),
        freeDelivery: z.boolean().optional(),
        newSku: newSku,
      },
    },
    handler(ops.updateOfferTool, gatedResult),
  );

  server.registerTool(
    "delete_offer",
    {
      description: "Delete an offer; its items stay. confirm defaults to false: preview only.",
      inputSchema: { ...productRef, confirm: z.boolean().optional() },
    },
    handler(ops.deleteOfferTool, gatedResult),
  );

  // --- Purchasing ---

  server.registerTool(
    "create_purchase_order",
    {
      description:
        "Record goods ordered from a supplier (e.g. an Alibaba order): lines with unit cost in ₾, plus shipping, " +
        "customs and other costs. Those are spread over the lines as landed cost; money is rounded to the tetri. " +
        "It starts as a draft, which the restock plan does not count as on the way — pass status ordered once it " +
        "is paid (or shipped). Stock only moves when it is received (update_purchase_order action receive).",
      inputSchema: {
        ...poFields,
        status: z.enum(["ordered", "shipped"]).optional().describe("Start it as ordered (paid) or shipped instead of draft."),
      },
    },
    handler(ops.createPurchaseOrderTool),
  );

  server.registerTool(
    "update_purchase_order",
    {
      description:
        "Act on a purchase order (poNumber or poId). Actions:\n" +
        "- update: change fields or lines; fields you omit keep their values. lines are changes by sku: a listed " +
        "sku's line takes the new quantity (and unitCostGel if given), quantity 0 removes it, a new sku or " +
        "newProduct is added, and lines you don't list stay. Allowed while not received.\n" +
        "- update_notes: replaces the whole notes text with notes (read get_purchase_order first to add to it).\n" +
        "- set_status: status ordered or shipped; other fields passed with it (trackingNumber, expectedAt…) are saved too.\n" +
        "- receive: the goods are physically here; adds the stock. Draft, ordered or shipped POs.\n" +
        "- cancel: stock does not change.\n" +
        "- delete: drafts only; cancel any other PO instead.\n" +
        "receive, cancel and delete preview unless confirm:true, and take no other fields.",
      inputSchema: {
        poNumber: z.number().int().positive().optional(),
        poId: z.string().uuid().optional(),
        action: z.enum(["update", "update_notes", "set_status", "receive", "cancel", "delete"]),
        status: z.enum(["ordered", "shipped"]).optional(),
        confirm: z.boolean().optional(),
        ...poFields,
        lines: z
          .array(poLineChange)
          .optional()
          .describe("Changes by sku: {sku, quantity, unitCostGel?} (quantity 0 removes) or {newProduct, quantity, unitCostGel}."),
      },
    },
    handler(ops.updatePurchaseOrderTool, gatedResult),
  );

  server.registerTool(
    "save_supplier",
    {
      description:
        "Add a supplier (no supplierId) or edit one: name, contact, phone, email, WeChat, website, notes. When " +
        "editing, only the fields you pass change. active:false/true archives or restores it.",
      inputSchema: {
        supplierId: z.string().uuid().optional(),
        name: z.string().optional(),
        contactName: z.string().optional(),
        phone: z.string().optional(),
        email: z.string().optional(),
        wechat: z.string().optional(),
        website: z.string().optional(),
        notes: z.string().optional(),
        active: z.boolean().optional(),
      },
    },
    handler(ops.saveSupplierTool),
  );

  server.registerTool(
    "update_restock_settings",
    {
      description:
        "Tune the restock planner. excludeConversationIds lists chats that are not real demand, e.g. the owner " +
        "testing the bot; it replaces the list. leadTimeDays forces the China→shelf time; null means learn it from " +
        "purchase orders. Only the fields you pass change.",
      inputSchema: {
        excludeConversationIds: z.array(z.string()).optional(),
        leadTimeDays: z.number().int().min(1).max(180).nullable().optional(),
      },
    },
    handler(ops.updateRestockSettingsTool),
  );

  // --- Bot ---

  server.registerTool(
    "get_bot_settings",
    {
      description:
        "The sales bot's settings: whether it is on for everyone, its system prompt, its FAQ answers, greetings and " +
        "the public comment reply.",
      inputSchema: {},
    },
    handler(ops.getBotSettingsTool),
  );

  server.registerTool(
    "update_bot_settings",
    {
      description:
        "Change what the sales bot says. Every change previews first, showing old and new text; call again with " +
        "confirm:true once the owner approves. upsertFaqs adds or replaces FAQ answers, matched by the exact question text " +
        "(read get_bot_settings first: a question worded differently is ADDED as a new FAQ). removeFaqs deletes them " +
        "by question. faqs replaces the whole list. systemPrompt, greetings (up to 5) and commentAckReply each REPLACE " +
        "the stored value: to add a greeting or a prompt line, send the full new list/text. Untouched settings keep " +
        "their values; the result lists what was replaced, added, removed or not found, and the previous values. " +
        "enabled switches the bot on or off for ALL customers and needs confirm:true. Product facts and prices belong " +
        "in update_product, not FAQs.",
      inputSchema: {
        upsertFaqs: z.array(z.object({ q: z.string(), a: z.string() })).optional(),
        removeFaqs: z.array(z.string()).optional(),
        faqs: z.array(z.object({ q: z.string(), a: z.string() })).optional(),
        systemPrompt: z.string().optional(),
        greetings: z.array(z.string()).max(5).optional(),
        commentAckReply: z.string().optional(),
        enabled: z.boolean().optional(),
        confirm: z.boolean().optional(),
      },
    },
    handler(ops.updateBotSettingsTool, gatedResult),
  );

  server.registerTool(
    "set_conversation_bot",
    {
      description:
        "Switch the bot on or off for one Messenger chat (conversationId from list_conversations): off when the owner " +
        "takes over the conversation by hand. It only has an effect while the bot is on for everyone (get_bot_settings).",
      inputSchema: { conversationId: z.string(), enabled: z.boolean() },
    },
    handler(ops.setConversationBotTool),
  );

  // --- Competitor analysis jobs ---

  server.registerTool(
    "start_competitor_job",
    {
      description:
        "Start a competitor analysis from the /competitors pages. Most jobs call AI models paid from the OpenRouter " +
        "credit the bot's safety net also uses, so start them only when the owner asks.\n" +
        "- analyze_ad (adId): re-watch and analyse one competitor ad; 30-120 s; poll with competitor_job_status.\n" +
        "- teardown_ad (adId): deep 'why it wins' teardown, 1-3 min; poll.\n" +
        "- market_report (segment optional, default all cameras): winners-vs-others report, 30-90 s; returns an id. " +
        "Poll competitor_job_status {job: market_report, reportId: id}; when done it returns the report itself.\n" +
        "- scan: walk Meta's Ad Library for new competitor ads; several minutes; poll.\n" +
        "- label_customer_voice: label up to 200 more customer chats; ~15 s.\n" +
        "- refresh_profile (pageId, or allDueProfiles:true): rewrite advertiser profiles; poll.\n" +
        "- write_ad_ideas (productSku, sourceAdId and instructions optional): 3 ad drafts scored against our facts; " +
        "1-3 min; returns the drafts, or status running with how to fetch them.\n" +
        "Paid jobs are refused while the OpenRouter credit is under the floor kept for the bot; the error says so.",
      inputSchema: {
        job: competitorJob,
        adId: z.string().uuid().optional(),
        pageId: pageId.optional(),
        allDueProfiles: z.boolean().optional(),
        segment: z
          .enum(SEGMENTS)
          .optional()
          .describe("A product type (e.g. solar_4g) or family (autonomous_outdoor, wifi, car, kits, all)."),
        productSku: z.string().optional(),
        sourceAdId: z.string().uuid().optional(),
        instructions: z.string().max(1_000).optional(),
      },
    },
    handler(ops.startCompetitorJobTool),
  );

  server.registerTool(
    "competitor_job_status",
    {
      description:
        "Progress of a job started with start_competitor_job: analyze_ad / teardown_ad (adId), market_report " +
        "(reportId; the finished report comes with status done), scan, refresh_profile (pageId; without it, which " +
        "profiles are due), write_ad_ideas (productSku: the newest drafts for it, with createdAt). " +
        "label_customer_voice finishes inside the start call.",
      inputSchema: {
        job: competitorJob,
        adId: z.string().uuid().optional(),
        pageId: pageId.optional(),
        reportId: z.string().uuid().optional(),
        productSku: z.string().optional(),
      },
    },
    handler(ops.competitorJobStatusTool),
  );

  server.registerTool(
    "manage_competitors",
    {
      description:
        "Steer the competitor collector. Keyword actions: add_keyword (term) adds an Ad Library search term, which " +
        "runs first in the next scan; enable_keyword, disable_keyword and delete_keyword take the term or keywordId " +
        "(delete previews unless confirm:true; disable keeps the term's history). Advertiser actions take pageId: " +
        "mark_competitor counts an advertiser as a competitor, ignore_advertiser drops it. The owner's choice sticks " +
        "across scans.",
      inputSchema: {
        action: z.enum(["add_keyword", "enable_keyword", "disable_keyword", "delete_keyword", "mark_competitor", "ignore_advertiser"]),
        term: z.string().optional(),
        keywordId: z.string().uuid().optional(),
        pageId: pageId.optional(),
        confirm: z.boolean().optional(),
      },
    },
    handler(ops.manageCompetitorsTool, gatedResult),
  );
}
