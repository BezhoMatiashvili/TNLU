import { prisma } from "../../src/lib/db";
import { parseRestockSettings } from "../../src/lib/purchasing/restockPlan";
import { dashboardRequest, DashboardApiError } from "./writes.js";

/**
 * The running-the-shop tools: orders, Westore delivery, catalog, offers, purchasing, bot
 * settings and competitor analysis jobs. Every write is an HTTP call to the same dashboard
 * route the browser uses, so validation, stock ledger, locks and Westore guards live in one
 * place. This file only resolves the names the owner speaks in (#151, a sku, PO #8) to ids
 * and merges partial edits onto the current record, because several routes replace the
 * whole record on update.
 */

type Json = Record<string, unknown>;

// --- Lookups ---------------------------------------------------------------------------------

export type OrderRef = { orderId?: string; orderNumber?: number };

export async function resolveOrderId(ref: OrderRef): Promise<string> {
  if (ref.orderId) return ref.orderId;
  if (ref.orderNumber === undefined) throw new Error("Pass orderNumber (e.g. 151) or orderId.");
  const row = await prisma.order.findUnique({ where: { orderNumber: ref.orderNumber }, select: { id: true } });
  if (!row) throw new Error(`There is no order #${ref.orderNumber}.`);
  return row.id;
}

export type ProductRef = { productId?: string; sku?: string };

async function resolveProduct(ref: ProductRef): Promise<{ id: string; sku: string; kind: string }> {
  if (!ref.productId && !ref.sku) throw new Error("Pass sku or productId.");
  const row = await prisma.product.findUnique({
    where: ref.productId ? { id: ref.productId } : { sku: ref.sku },
    select: { id: true, sku: true, kind: true },
  });
  if (!row) throw new Error(`No product ${ref.sku ? `with sku "${ref.sku}"` : ref.productId}. get_stock lists every sku.`);
  return row;
}

async function resolvePoId(ref: { poId?: string; poNumber?: number }): Promise<string> {
  if (ref.poId) return ref.poId;
  if (ref.poNumber === undefined) throw new Error("Pass poNumber (e.g. 8) or poId.");
  const row = await prisma.purchaseOrder.findUnique({ where: { poNumber: ref.poNumber }, select: { id: true } });
  if (!row) throw new Error(`There is no purchase order #${ref.poNumber}.`);
  return row.id;
}

function defined<T extends Json>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}

// --- Orders ----------------------------------------------------------------------------------

type OrderLine = { sku: string; quantity: number; unitPriceGel?: number };

type OrderDto = {
  id: string;
  orderNumber: number;
  conversationId: string | null;
  channel: string;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  notes: string | null;
  items: { sku: string; quantity: number; unitPriceGel: number }[];
};

async function fetchOrder(orderId: string): Promise<OrderDto> {
  const { order } = (await dashboardRequest("GET", `/api/sales/orders/${orderId}`)) as { order: OrderDto };
  return order;
}

export async function getOrderTool(ref: OrderRef) {
  const orderId = await resolveOrderId(ref);
  const order = await fetchOrder(orderId);
  return { order, westore: await westoreShipmentSummary(orderId) };
}

export type CreateOrderArgs = {
  items: OrderLine[];
  customerName?: string;
  customerPhone?: string;
  deliveryAddress?: string;
  notes?: string;
  channel?: "messenger" | "phone" | "walk-in";
  conversationId?: string;
  allowBackorder?: boolean;
};

export function createOrderTool(args: CreateOrderArgs) {
  return dashboardRequest("POST", "/api/sales/orders", { channel: "phone", ...defined(args) });
}

export type UpdateOrderArgs = OrderRef & Omit<Partial<CreateOrderArgs>, "conversationId">;

/**
 * The route's update replaces the basket and every customer field, so a field left out here
 * is copied from the current order — "change the address" must not wipe the phone number.
 * Kept lines keep their agreed price; a line passed without unitPriceGel gets the catalog price.
 */
export async function updateOrderTool(args: UpdateOrderArgs) {
  const orderId = await resolveOrderId(args);
  const current = await fetchOrder(orderId);
  const body = {
    action: "update",
    items:
      args.items ??
      current.items.map((item) => ({ sku: item.sku, quantity: item.quantity, unitPriceGel: item.unitPriceGel })),
    conversationId: current.conversationId,
    channel: args.channel ?? current.channel,
    customerName: args.customerName ?? current.customerName,
    customerPhone: args.customerPhone ?? current.customerPhone,
    deliveryAddress: args.deliveryAddress ?? current.deliveryAddress,
    notes: args.notes ?? current.notes,
    allowBackorder: args.allowBackorder ?? false,
  };
  return dashboardRequest("POST", `/api/sales/orders/${orderId}`, body);
}

export async function deleteOrderTool(args: OrderRef & { confirm?: boolean }) {
  const orderId = await resolveOrderId(args);
  if (!args.confirm) {
    const order = await fetchOrder(orderId);
    return {
      status: "preview",
      wouldDelete: { orderNumber: order.orderNumber, status: order.status, customerName: order.customerName },
      rule: "Only cancelled or lost orders can be deleted; cancel a pending order first (set_order_status).",
    };
  }
  return { status: "success", ...((await dashboardRequest("POST", `/api/sales/orders/${orderId}`, { action: "delete" })) as Json) };
}

export async function setOrderStatusTool(args: OrderRef & { status: "pending" | "delivered" | "cancelled" }) {
  const orderId = await resolveOrderId(args);
  return dashboardRequest("POST", `/api/sales/orders/${orderId}`, { status: args.status });
}

// --- Westore ---------------------------------------------------------------------------------

const WESTORE_NOT_DEPLOYED =
  "Sending to Westore is not deployed on this server yet (its route answered 404). Nothing was sent.";

type ShipmentDto = { state: string; westoreOrderId: string | null; [key: string]: unknown };

async function westoreRequest(method: "GET" | "POST", orderId: string, query: string, body?: unknown) {
  try {
    return (await dashboardRequest(method, `/api/sales/orders/${orderId}/westore${query}`, body)) as Json;
  } catch (err) {
    if (err instanceof DashboardApiError && err.status === 404 && !err.hasErrorBody) throw new Error(WESTORE_NOT_DEPLOYED);
    throw err;
  }
}

/** DB-only shipment state for get_order; null when the order was never handed to Westore. */
async function westoreShipmentSummary(orderId: string) {
  try {
    const shipment = await prisma.westoreShipment.findFirst({
      where: { orderId },
      orderBy: { createdAt: "desc" },
      select: {
        state: true,
        westoreOrderId: true,
        westoreStatus: true,
        westoreStatusAt: true,
        trackingNumber: true,
        attention: true,
        lastCheckedAt: true,
      },
    });
    return shipment;
  } catch {
    return "unavailable: the Westore tables are not on this database yet";
  }
}

export async function getWestoreShipmentTool(args: OrderRef & { preview?: boolean }) {
  const orderId = await resolveOrderId(args);
  return westoreRequest("GET", orderId, args.preview ? "?preview=1" : "");
}

export type SendToWestoreArgs = OrderRef & {
  cityId?: string;
  shippingType?: string;
  duplicateDecision?: string;
  confirm?: boolean;
  confirmToken?: string;
};

const POLL_EVERY_MS = 3_000;
const POLL_FOR_MS = 60_000;

/**
 * Two steps, like the order page's button. Without confirm: the route's preview (prefilled
 * form, blockers, possible duplicates, confirmToken), and nothing is sent. With confirm and
 * that token: the route claims the order and sends it in the background; this polls until the
 * order is read back from the cabinet. Only cityId and shippingType can be chosen here — the
 * route takes name, phone, address and cash on delivery from the order itself.
 */
export async function sendOrderToWestoreTool(args: SendToWestoreArgs) {
  const orderId = await resolveOrderId(args);
  const form = defined({ cityId: args.cityId, shippingType: args.shippingType });

  if (!args.confirm) {
    const preview = await westoreRequest("POST", orderId, "", { confirm: false, form });
    return {
      applied: false,
      note:
        "PREVIEW ONLY — nothing was sent to Westore. Show the owner the form, blockers, warnings and duplicates; " +
        "once they approve, call again with confirm:true, this confirmToken and the same cityId/shippingType.",
      ...preview,
    };
  }
  if (!args.confirmToken) throw new Error("confirm:true needs the confirmToken from the preview the owner approved.");

  const reply = await westoreRequest("POST", orderId, "", {
    confirm: true,
    confirmToken: args.confirmToken,
    form,
    ...(args.duplicateDecision ? { duplicateDecision: args.duplicateDecision } : {}),
  });
  if (reply.status !== "accepted") {
    return {
      applied: false,
      note:
        reply.status === "changed"
          ? "Something changed since the preview (order edited, new duplicate or different city). Nothing was sent. Show the owner the fresh preview and confirm again with its new confirmToken."
          : "Westore sending did not start. Nothing was sent.",
      ...reply,
    };
  }

  const deadline = Date.now() + POLL_FOR_MS;
  let latest: { shipment: ShipmentDto | null; events?: unknown[] } = { shipment: null };
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
    latest = (await westoreRequest("GET", orderId, "")) as typeof latest;
    if (latest.shipment && latest.shipment.state !== "sending") break;
  }

  const state = latest.shipment?.state ?? "sending";
  if ((state === "sent" || state === "delivered") && latest.shipment?.westoreOrderId) {
    return { applied: true, note: `Westore order #${latest.shipment.westoreOrderId} was created and read back.`, ...latest };
  }
  if (state === "failed") {
    return { applied: false, note: "Not sent — it stopped before anything was posted to Westore. Fix the reason and try again.", ...latest };
  }
  if (state === "unknown") {
    return {
      applied: "unknown",
      note:
        "The order was posted but could not be read back yet. Do NOT send it again: the sync keeps checking the cabinet. " +
        "Ask the owner to look in the Westore cabinet.",
      ...latest,
    };
  }
  return {
    applied: "in_progress",
    note: "Still sending after a minute. Do not send again; check with get_westore_shipment in a minute.",
    ...latest,
  };
}

export async function listWestoreShipmentsTool(args: { state?: string; limit?: number }) {
  const rows = await prisma.westoreShipment.findMany({
    where: args.state ? { state: args.state } : undefined,
    orderBy: { updatedAt: "desc" },
    take: Math.min(args.limit ?? 30, 200),
    include: { events: { orderBy: { at: "desc" }, take: 5 } },
  });
  return rows.map((row) => ({
    orderNumber: row.orderNumber,
    orderId: row.orderId,
    state: row.state,
    westoreOrderId: row.westoreOrderId,
    westoreStatus: row.westoreStatus,
    westoreStatusAt: row.westoreStatusAt,
    returning: row.returning,
    trackingNumber: row.trackingNumber,
    deliveryTariffGel: row.deliveryTariffGel === null ? null : Number(row.deliveryTariffGel),
    codGel: Number(row.codGel),
    cityName: row.cityName,
    attention: row.attention,
    failReason: row.failReason,
    lastCheckedAt: row.lastCheckedAt,
    recentEvents: row.events.map((event) => ({
      at: event.at,
      kind: event.kind,
      from: event.fromValue,
      to: event.toValue,
      actor: event.actor,
    })),
  }));
}

export async function getWestoreFinanceTool() {
  const snapshot = await prisma.westoreSnapshot.findFirst({ where: { kind: "finance" }, orderBy: { capturedAt: "desc" } });
  if (!snapshot) return { snapshot: null, note: "No Westore finance snapshot yet — the Westore sync has not read the cabinet." };
  return { capturedAt: snapshot.capturedAt, ...(snapshot.data as Json) };
}

// --- Catalog ---------------------------------------------------------------------------------

export async function getProductTool(ref: ProductRef) {
  const product = await resolveProduct(ref);
  return dashboardRequest("GET", `/api/products/${product.id}`);
}

export type ProductFields = {
  name?: string;
  nameKa?: string | null;
  category?: string | null;
  description?: string | null;
  salePriceGel?: number;
  aliases?: string[];
  isActive?: boolean;
};

export function createProductTool(args: ProductFields & { sku: string; name: string; salePriceGel: number; initialStock?: number }) {
  return dashboardRequest("POST", "/api/products", defined(args));
}

export async function updateProductTool(args: ProductRef & ProductFields & { newSku?: string }) {
  const { productId, sku, newSku, ...fields } = args;
  const product = await resolveProduct({ productId, sku });
  return dashboardRequest("POST", `/api/products/${product.id}`, {
    action: "update",
    ...defined({ ...fields, sku: newSku }),
  });
}

type OfferPart = { sku: string; quantity: number };

async function partsToIds(parts: OfferPart[] | undefined) {
  if (!parts) return undefined;
  return Promise.all(
    parts.map(async (part) => ({ productId: (await resolveProduct({ sku: part.sku })).id, quantity: part.quantity })),
  );
}

export function listOffersTool() {
  return dashboardRequest("GET", "/api/offers");
}

export type OfferFields = Omit<ProductFields, "category"> & { freeDelivery?: boolean; parts?: OfferPart[] };

export async function createOfferTool(args: OfferFields & { sku: string; name: string; salePriceGel: number }) {
  return dashboardRequest("POST", "/api/offers", defined({ ...args, parts: await partsToIds(args.parts) }));
}

export async function updateOfferTool(args: ProductRef & OfferFields & { newSku?: string }) {
  const { productId, sku, newSku, parts, ...fields } = args;
  const offer = await resolveProduct({ productId, sku });
  return dashboardRequest("POST", `/api/offers/${offer.id}`, {
    action: "update",
    ...defined({ ...fields, sku: newSku, parts: await partsToIds(parts) }),
  });
}

export async function deleteOfferTool(args: ProductRef & { confirm?: boolean }) {
  const offer = await resolveProduct(args);
  if (!args.confirm) return { status: "preview", wouldDelete: { sku: offer.sku, kind: offer.kind } };
  return { status: "success", ...((await dashboardRequest("POST", `/api/offers/${offer.id}`, { action: "delete" })) as Json) };
}

// --- Purchasing ------------------------------------------------------------------------------

type PoLine =
  | { sku: string; quantity: number; unitCostGel: number }
  | {
      newProduct: { sku: string; name: string; nameKa?: string; category?: string; salePriceGel: number };
      quantity: number;
      unitCostGel: number;
    };

async function poLinesToInput(lines: PoLine[]) {
  return Promise.all(
    lines.map(async (line) =>
      "newProduct" in line
        ? { kind: "new", newProduct: line.newProduct, quantity: line.quantity, unitCostGel: line.unitCostGel }
        : {
            kind: "existing",
            productId: (await resolveProduct({ sku: line.sku })).id,
            quantity: line.quantity,
            unitCostGel: line.unitCostGel,
          },
    ),
  );
}

async function resolveSupplierId(ref: { supplierId?: string; supplierName?: string }) {
  if (ref.supplierId || !ref.supplierName) return ref.supplierId;
  const matches = await prisma.supplier.findMany({
    where: { name: { contains: ref.supplierName, mode: "insensitive" } },
    select: { id: true, name: true },
  });
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `No supplier named like "${ref.supplierName}". list_suppliers shows them; save_supplier adds one.`
        : `"${ref.supplierName}" matches ${matches.map((m) => m.name).join(", ")} — pass supplierId.`,
    );
  }
  return matches[0].id;
}

export type PoFields = {
  supplierId?: string;
  supplierName?: string;
  orderedAt?: string;
  expectedAt?: string;
  shippingCostGel?: number;
  customsCostGel?: number;
  otherCostGel?: number;
  trackingNumber?: string;
  invoiceNumber?: string;
  notes?: string;
  lines?: PoLine[];
};

export async function createPurchaseOrderTool(args: PoFields) {
  const { supplierName, lines, ...fields } = args;
  return dashboardRequest("POST", "/api/purchasing/orders", {
    ...defined(fields),
    supplierId: (await resolveSupplierId(args)) ?? null,
    lines: await poLinesToInput(lines ?? []),
  });
}

type PoDto = {
  status: string;
  supplierId: string | null;
  orderedAt: string | null;
  expectedAt: string | null;
  shippingCostGel: number;
  customsCostGel: number;
  otherCostGel: number;
  trackingNumber: string | null;
  invoiceNumber: string | null;
  notes: string | null;
  items: { productId: string; quantity: number; unitCostGel: number }[];
};

const dateOnly = (iso: string | null) => (iso ? iso.slice(0, 10) : null);

/**
 * One tool for the PO page's buttons. "update" replaces the whole PO in the route (an omitted
 * lines list would empty it), so fields left out are copied from the current PO here.
 * receive moves stock into the shelf and is confirm-gated, like cancel and delete.
 */
export async function updatePurchaseOrderTool(
  args: { poId?: string; poNumber?: number; action: string; status?: "ordered" | "shipped"; confirm?: boolean } & PoFields,
) {
  const poId = await resolvePoId(args);
  const path = `/api/purchasing/orders/${poId}`;

  if (["receive", "cancel", "delete"].includes(args.action) && !args.confirm) {
    const { order } = (await dashboardRequest("GET", path)) as { order: PoDto & { poNumber: number } };
    return {
      status: "preview",
      action: args.action,
      purchaseOrder: { poNumber: order.poNumber, status: order.status, items: order.items },
      effect:
        args.action === "receive"
          ? "Adds every line's quantity to stock now (the bot starts offering it). Only receive goods that are physically here."
          : args.action === "cancel"
            ? "Marks the PO cancelled; stock does not change."
            : "Deletes the PO record.",
    };
  }

  switch (args.action) {
    case "set_status":
      return dashboardRequest("POST", path, { action: "set_status", status: args.status });
    case "update_notes":
      return dashboardRequest("POST", path, { action: "update_notes", notes: args.notes ?? null });
    case "receive":
    case "cancel":
    case "delete":
      return { status: "success", ...((await dashboardRequest("POST", path, { action: args.action })) as Json) };
    case "update": {
      const { order } = (await dashboardRequest("GET", path)) as { order: PoDto };
      const supplierId = await resolveSupplierId(args);
      return dashboardRequest("POST", path, {
        action: "update",
        supplierId: supplierId ?? order.supplierId,
        orderedAt: args.orderedAt ?? dateOnly(order.orderedAt),
        expectedAt: args.expectedAt ?? dateOnly(order.expectedAt),
        shippingCostGel: args.shippingCostGel ?? order.shippingCostGel,
        customsCostGel: args.customsCostGel ?? order.customsCostGel,
        otherCostGel: args.otherCostGel ?? order.otherCostGel,
        trackingNumber: args.trackingNumber ?? order.trackingNumber,
        invoiceNumber: args.invoiceNumber ?? order.invoiceNumber,
        notes: args.notes ?? order.notes,
        lines: args.lines
          ? await poLinesToInput(args.lines)
          : order.items.map((item) => ({
              kind: "existing",
              productId: item.productId,
              quantity: item.quantity,
              unitCostGel: item.unitCostGel,
            })),
      });
    }
    default:
      throw new Error("action must be one of: update, update_notes, set_status, receive, cancel, delete.");
  }
}

export type SupplierFields = {
  name?: string;
  contactName?: string;
  phone?: string;
  email?: string;
  wechat?: string;
  website?: string;
  notes?: string;
};

/** Creates a supplier, or edits one (supplierId) by merging onto it — the route replaces every field. */
export async function saveSupplierTool(args: SupplierFields & { supplierId?: string; active?: boolean }) {
  const { supplierId, active, ...fields } = args;
  if (!supplierId) {
    if (!fields.name) throw new Error("A new supplier needs a name.");
    return dashboardRequest("POST", "/api/purchasing/suppliers", defined(fields));
  }
  const path = `/api/purchasing/suppliers/${supplierId}`;
  const results: Json = {};
  if (Object.values(fields).some((value) => value !== undefined)) {
    const current = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!current) throw new Error(`No supplier ${supplierId}.`);
    results.updated = await dashboardRequest("POST", path, {
      action: "update",
      name: fields.name ?? current.name,
      contactName: fields.contactName ?? current.contactName,
      phone: fields.phone ?? current.phone,
      email: fields.email ?? current.email,
      wechat: fields.wechat ?? current.wechat,
      website: fields.website ?? current.website,
      notes: fields.notes ?? current.notes,
    });
  }
  if (active !== undefined) {
    results.active = await dashboardRequest("POST", path, { action: active ? "activate" : "deactivate" });
  }
  return results;
}

export async function updateRestockSettingsTool(args: { excludeConversationIds?: string[]; leadTimeDays?: number | null }) {
  const row = await prisma.appSetting.findUnique({ where: { key: "restock_settings" } });
  const current = parseRestockSettings(row?.value);
  const saved = {
    excludeConversationIds: args.excludeConversationIds ?? current.excludeConversationIds,
    leadTimeDays: args.leadTimeDays !== undefined ? args.leadTimeDays : current.leadTimeDays,
  };
  // The route answers with the whole recomputed plan; get_restock_plan is the way to read it.
  await dashboardRequest("PUT", "/api/purchasing/restock", saved);
  return { status: "success", saved, note: "Saved. get_restock_plan now plans with these settings." };
}

// --- Bot -------------------------------------------------------------------------------------

type BotSettings = {
  enabled: boolean;
  systemPrompt: string;
  faqs: { q: string; a: string }[];
  commentAckReply: string;
  greetings: string[];
};

export function getBotSettingsTool() {
  return dashboardRequest("GET", "/api/settings/bot");
}

export type UpdateBotArgs = {
  systemPrompt?: string;
  faqs?: { q: string; a: string }[];
  upsertFaqs?: { q: string; a: string }[];
  removeFaqs?: string[];
  commentAckReply?: string;
  greetings?: string[];
  enabled?: boolean;
  confirm?: boolean;
};

/**
 * The route saves all five settings at once, so this reads them first and changes only what
 * was passed. Switching the whole bot on or off needs confirm:true: on, it starts answering
 * every real customer chat by itself.
 */
export async function updateBotSettingsTool(args: UpdateBotArgs) {
  const current = (await dashboardRequest("GET", "/api/settings/bot")) as BotSettings;

  let faqs = args.faqs ?? current.faqs;
  if (args.upsertFaqs) {
    for (const faq of args.upsertFaqs) {
      const index = faqs.findIndex((existing) => existing.q.trim() === faq.q.trim());
      faqs = index >= 0 ? faqs.map((existing, i) => (i === index ? faq : existing)) : [...faqs, faq];
    }
  }
  if (args.removeFaqs) {
    const remove = new Set(args.removeFaqs.map((q) => q.trim()));
    faqs = faqs.filter((faq) => !remove.has(faq.q.trim()));
  }

  const next: BotSettings = {
    enabled: args.enabled ?? current.enabled,
    systemPrompt: args.systemPrompt ?? current.systemPrompt,
    faqs,
    commentAckReply: args.commentAckReply ?? current.commentAckReply,
    greetings: args.greetings ?? current.greetings,
  };

  if (next.enabled !== current.enabled && !args.confirm) {
    return {
      status: "preview",
      change: `bot_enabled_global ${current.enabled} → ${next.enabled}`,
      effect: next.enabled
        ? "The bot would start replying to every real Messenger/comment customer on its own."
        : "The bot would stop replying to every customer; the owner answers by hand.",
    };
  }

  const saved = (await dashboardRequest("POST", "/api/settings/bot", next)) as Json;
  return {
    status: "success",
    changed: Object.keys(next).filter(
      (key) => JSON.stringify(next[key as keyof BotSettings]) !== JSON.stringify(current[key as keyof BotSettings]),
    ),
    faqCount: faqs.length,
    enabled: saved.enabled,
  };
}

export async function setConversationBotTool(args: { conversationId: string; enabled: boolean }) {
  // The route's update throws a bare 500 for an unknown id; say what went wrong instead.
  const conversation = await prisma.conversation.findUnique({
    where: { conversationId: args.conversationId },
    select: { conversationId: true },
  });
  if (!conversation) throw new Error(`No conversation ${args.conversationId}. list_conversations shows the ids.`);
  return dashboardRequest("POST", `/api/conversations/${encodeURIComponent(args.conversationId)}/bot-toggle`, {
    enabled: args.enabled,
  });
}

// --- Competitor analysis jobs ----------------------------------------------------------------

export type CompetitorJob =
  | "analyze_ad"
  | "teardown_ad"
  | "market_report"
  | "scan"
  | "label_customer_voice"
  | "refresh_profile"
  | "write_ad_ideas";

export type CompetitorJobArgs = {
  job: CompetitorJob;
  adId?: string;
  pageId?: string;
  allDueProfiles?: boolean;
  segment?: string;
  productSku?: string;
  sourceAdId?: string;
  instructions?: string;
};

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === "") throw new Error(`This job needs ${what}.`);
  return value;
}

export async function startCompetitorJobTool(args: CompetitorJobArgs) {
  switch (args.job) {
    case "analyze_ad":
      return dashboardRequest("POST", `/api/competitors/ads/${need(args.adId, "adId")}/analyze`, {});
    case "teardown_ad":
      return dashboardRequest("POST", `/api/competitors/ads/${need(args.adId, "adId")}/teardown`, {});
    case "market_report":
      return dashboardRequest("POST", "/api/competitors/insights", { segment: args.segment ?? null });
    case "scan":
      return dashboardRequest("POST", "/api/competitors/scan", {});
    case "label_customer_voice":
      return dashboardRequest("POST", "/api/competitors/voice", {});
    case "refresh_profile":
      return dashboardRequest(
        "POST",
        "/api/competitors/profiles",
        args.allDueProfiles ? { all: true } : { pageId: need(args.pageId, "pageId (or allDueProfiles:true)") },
      );
    case "write_ad_ideas": {
      const reply = (await dashboardRequest("POST", "/api/competitors/ideas", {
        productSku: need(args.productSku, "productSku"),
        sourceAdId: args.sourceAdId ?? null,
        instructions: args.instructions ?? null,
      })) as { id?: string };
      const idea = reply.id ? await prisma.competitorAdIdea.findUnique({ where: { id: reply.id } }) : null;
      return { ok: true, id: reply.id, variants: idea?.variants ?? null };
    }
  }
}

export async function competitorJobStatusTool(args: { job: CompetitorJob; adId?: string; pageId?: string; reportId?: string }) {
  switch (args.job) {
    case "analyze_ad":
      return dashboardRequest("GET", `/api/competitors/ads/${need(args.adId, "adId")}/analyze`);
    case "teardown_ad":
      return dashboardRequest("GET", `/api/competitors/ads/${need(args.adId, "adId")}/teardown`);
    case "market_report":
      return dashboardRequest("GET", `/api/competitors/insights?id=${encodeURIComponent(need(args.reportId, "reportId"))}`);
    case "scan":
      return dashboardRequest("GET", "/api/competitors/scan");
    case "refresh_profile":
      return dashboardRequest(
        "GET",
        `/api/competitors/profiles${args.pageId ? `?pageId=${encodeURIComponent(args.pageId)}` : ""}`,
      );
    default:
      throw new Error(`${args.job} runs inside the start call and has no status to poll.`);
  }
}

export async function manageCompetitorsTool(args: {
  action: "add_keyword" | "enable_keyword" | "disable_keyword" | "delete_keyword" | "mark_competitor" | "ignore_advertiser";
  term?: string;
  keywordId?: string;
  pageId?: string;
}) {
  const keywordId = async () => {
    if (args.keywordId) return args.keywordId;
    const row = await prisma.competitorKeyword.findUnique({ where: { term: need(args.term, "term or keywordId") } });
    if (!row) throw new Error(`"${args.term}" is not on the search-term list.`);
    return row.id;
  };
  switch (args.action) {
    case "add_keyword":
      return dashboardRequest("POST", "/api/competitors/keywords", { term: need(args.term, "term") });
    case "enable_keyword":
    case "disable_keyword":
      return dashboardRequest("PATCH", `/api/competitors/keywords/${await keywordId()}`, {
        enabled: args.action === "enable_keyword",
      });
    case "delete_keyword":
      return dashboardRequest("DELETE", `/api/competitors/keywords/${await keywordId()}`);
    case "mark_competitor":
    case "ignore_advertiser":
      return dashboardRequest("PATCH", `/api/competitors/pages/${need(args.pageId, "pageId")}`, {
        status: args.action === "mark_competitor" ? "competitor" : "ignored",
      });
  }
}
