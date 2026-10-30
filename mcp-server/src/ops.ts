import { prisma } from "../../src/lib/db";
import { parseRestockSettings } from "../../src/lib/purchasing/restockPlan";
import { CANCELLABLE_STATUSES, RECEIVABLE_STATUSES } from "../../src/lib/purchasing/status";
import { CreditFloorError, MIN_CREDIT_USD, remainingCredit } from "../../src/lib/competitors/models";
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

/**
 * Argument names a tool doesn't know are dropped before it runs (phone for customerPhone), so an
 * edit carrying none of the real fields would re-save the record unchanged and report success.
 */
function requireSomeField(fields: Json, names: string): void {
  if (!Object.values(fields).some((value) => value !== undefined)) {
    throw new Error(`Nothing to change — pass at least one of: ${names}. Nothing was changed.`);
  }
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

export async function createOrderTool(args: CreateOrderArgs) {
  if (args.conversationId) {
    // recordOrder treats a chat's pending order as THE order to update (the bot's flow), so a
    // "new" order passed with that chat would silently rewrite the customer's existing one.
    const pending = await prisma.order.findFirst({
      where: { conversationId: args.conversationId, status: "pending" },
      select: { orderNumber: true },
    });
    if (pending) {
      throw new Error(
        `This chat already has pending order #${pending.orderNumber}. Change it with update_order, or leave out ` +
          "conversationId to record a separate order. Nothing was changed.",
      );
    }
  }
  return dashboardRequest("POST", "/api/sales/orders", { channel: "phone", ...defined(args) });
}

export type UpdateOrderArgs = OrderRef & Omit<Partial<CreateOrderArgs>, "conversationId">;

/** ORDER_CHANNELS in lib/sales/orderDto.ts: what the order route accepts. */
const EDITABLE_CHANNELS = ["messenger", "phone", "walk-in"] as const;

/**
 * The route's update replaces the basket and every customer field, so a field left out here
 * is copied from the current order — "change the address" must not wipe the phone number.
 * Kept lines keep their agreed price; a line passed without unitPriceGel gets the catalog price.
 */
export async function updateOrderTool(args: UpdateOrderArgs) {
  const { items, customerName, customerPhone, deliveryAddress, notes, channel, allowBackorder } = args;
  requireSomeField(
    { items, customerName, customerPhone, deliveryAddress, notes, channel, allowBackorder },
    "items, customerName, customerPhone, deliveryAddress, notes, channel, allowBackorder",
  );
  const orderId = await resolveOrderId(args);
  const current = await fetchOrder(orderId);
  if (!args.channel && !(EDITABLE_CHANNELS as readonly string[]).includes(current.channel)) {
    throw new Error(
      `Order #${current.orderNumber} came from the ${current.channel} chat, and the dashboard edits only ` +
        `${EDITABLE_CHANNELS.join("/")} orders: pass channel (e.g. messenger) to re-label it while editing. Nothing was changed.`,
    );
  }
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
    if (order.status !== "cancelled" && order.status !== "lost") {
      throw new Error(
        `Order #${order.orderNumber} is ${order.status}; only cancelled or lost orders can be deleted. ` +
          (order.status === "pending" ? "Cancel it first with set_order_status. " : "") +
          "Nothing was changed.",
      );
    }
    const westore = await westoreShipmentSummary(orderId);
    if (westore && typeof westore === "object" && ["sending", "unknown", "sent"].includes(westore.state)) {
      throw new Error(`Order #${order.orderNumber} is with Westore (${westore.state}), so it can't be deleted here. Nothing was changed.`);
    }
    return {
      status: "preview",
      wouldDelete: { orderNumber: order.orderNumber, status: order.status, customerName: order.customerName },
    };
  }
  return { status: "success", ...((await dashboardRequest("POST", `/api/sales/orders/${orderId}`, { action: "delete" })) as Json) };
}

export async function setOrderStatusTool(args: OrderRef & { status: "pending" | "delivered" | "cancelled" }) {
  const orderId = await resolveOrderId(args);
  const result = (await dashboardRequest("POST", `/api/sales/orders/${orderId}`, { status: args.status })) as Json;
  if (args.status === "cancelled") return result;
  // Reopening a cancelled or lost order takes its units back from the shelf without checking it.
  const order = await fetchOrder(orderId);
  const short = await prisma.product.findMany({
    where: { sku: { in: order.items.map((item) => item.sku) }, stockQty: { lt: 0 } },
    select: { sku: true, stockQty: true },
  });
  return short.length > 0
    ? {
        ...result,
        warning: `Stock is now below zero: ${short.map((p) => `${p.sku} ${p.stockQty}`).join(", ")} — more is sold than is on the shelf.`,
      }
    : result;
}

// --- Westore ---------------------------------------------------------------------------------

const WESTORE_NOT_DEPLOYED =
  "Sending to Westore is not deployed on this server yet (its route answered 404). Nothing was sent.";

type ShipmentDto = { state: string; westoreOrderId: string | null; [key: string]: unknown };

/**
 * The Westore tables ship with the Westore release, after this MCP: on a server whose Prisma client
 * predates them, prisma.westoreShipment neither exists nor type-checks. Every read goes through this
 * view (behind withWestoreTables or the summary's catch), so the MCP compiles and runs either way.
 */
type WestoreEventRow = { at: Date; kind: string; fromValue: string | null; toValue: string | null; actor: string };
type WestoreShipmentRow = {
  orderId: string;
  orderNumber: number;
  state: string;
  westoreOrderId: string | null;
  westoreStatus: string | null;
  westoreStatusAt: Date | null;
  returning: boolean;
  trackingNumber: string | null;
  deliveryTariffGel: unknown;
  codGel: unknown;
  cityName: string | null;
  attention: string | null;
  failReason: string | null;
  lastCheckedAt: Date | null;
  events: WestoreEventRow[];
};
type WestoreSummaryRow = Pick<
  WestoreShipmentRow,
  "state" | "westoreOrderId" | "westoreStatus" | "westoreStatusAt" | "trackingNumber" | "attention" | "lastCheckedAt"
>;
const westoreDb = prisma as unknown as {
  westoreShipment: {
    findFirst(args: object): Promise<WestoreSummaryRow | null>;
    findMany(args: object): Promise<WestoreShipmentRow[]>;
  };
  westoreSnapshot: { findFirst(args: object): Promise<{ capturedAt: Date; data: unknown } | null> };
};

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
    const shipment = await westoreDb.westoreShipment.findFirst({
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
/**
 * The whole call, including a confirm POST that may wait for another send in the cabinet queue,
 * must answer well inside claude.ai's 240 s tool limit (hostmcp.py allows 230 s).
 */
const SEND_BUDGET_MS = 150_000;

/** What a confirm reply that isn't "accepted" means — only some of them are sure nothing was sent. */
const NOT_ACCEPTED: Record<string, string> = {
  changed:
    "Something changed since the preview (order edited, new duplicate or different city). Nothing was sent. " +
    "Show the owner the fresh preview and confirm again with its new confirmToken.",
  disabled: "Sending to Westore is switched off on this server. Nothing was sent.",
  duplicate_decision_needed:
    "Westore may already have this order. Nothing was sent: show the owner the duplicates and confirm again with " +
    'duplicateDecision "send_anyway" or "link:<westoreOrderId>".',
  busy: "A send for this order is already running. Do NOT send again; check get_westore_shipment in a minute.",
  blocked:
    "Westore refused to start this send — read the error: if it says the order is already at Westore or may " +
    "already have been sent, do NOT send again and check get_westore_shipment.",
};

/** Only a clean preview may lead the model to ask the owner for confirm:true. */
function previewNote(preview: Json): string {
  if (preview.status !== "preview") {
    return `Nothing was sent to Westore (${String(preview.status)}): ${String(preview.error ?? "see the reply")}`;
  }
  const blockers = Array.isArray(preview.blockers) ? preview.blockers : [];
  if (blockers.length > 0) {
    return (
      "PREVIEW — nothing was sent. It can't be sent as it stands: show the owner the blockers; " +
      "don't call confirm until they are fixed."
    );
  }
  const sending = preview.sending as { enabled?: boolean; reason?: string | null } | undefined;
  if (sending?.enabled === false) {
    return `PREVIEW — nothing was sent. Sending is off right now${sending.reason ? `: ${sending.reason}` : ""}; don't call confirm.`;
  }
  const duplicates = Array.isArray(preview.duplicates) ? preview.duplicates : [];
  return (
    "PREVIEW ONLY — nothing was sent to Westore. Show the owner the form, warnings" +
    (duplicates.length > 0
      ? ' and the possible duplicates (they choose: duplicateDecision "send_anyway", or "link:<westoreOrderId>" when it is already there)'
      : "") +
    "; once they approve, call again with confirm:true, this confirmToken and the same cityId/shippingType."
  );
}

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
    return { applied: false, note: previewNote(preview), ...preview };
  }
  if (!args.confirmToken) throw new Error("confirm:true needs the confirmToken from the preview the owner approved.");

  const deadline = Date.now() + SEND_BUDGET_MS;
  const reply = await westoreRequest("POST", orderId, "", {
    confirm: true,
    confirmToken: args.confirmToken,
    form,
    ...(args.duplicateDecision ? { duplicateDecision: args.duplicateDecision } : {}),
  });
  if (reply.status !== "accepted") {
    const sure = reply.status === "changed" || reply.status === "disabled" || reply.status === "duplicate_decision_needed";
    return {
      applied: sure ? false : "not_started",
      note:
        NOT_ACCEPTED[String(reply.status)] ??
        `Westore sending did not start (${String(reply.status)}). Check get_westore_shipment before trying again.`,
      ...reply,
    };
  }

  // Accepted: the send now runs in the dashboard whatever happens here, so a failed status read
  // must never come back as an error the model could read as "nothing happened".
  let latest: { shipment: ShipmentDto | null; events?: unknown[] } = { shipment: null };
  let readError: string | null = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
    try {
      latest = (await westoreRequest("GET", orderId, "")) as typeof latest;
      readError = null;
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (latest.shipment && latest.shipment.state !== "sending") break;
  }

  const state = latest.shipment?.state ?? "sending";
  if ((state === "sent" || state === "delivered") && latest.shipment?.westoreOrderId) {
    const linked = typeof latest.shipment.source === "string" && latest.shipment.source.endsWith("link");
    return {
      applied: true,
      note: linked
        ? `Linked to Westore order #${latest.shipment.westoreOrderId}, which already existed; nothing new was created at Westore.`
        : `Westore order #${latest.shipment.westoreOrderId} was created and read back.`,
      ...latest,
    };
  }
  if (state === "failed") {
    return {
      applied: false,
      note: "Not sent — it stopped before anything was posted to Westore. Fix the reason and try again.",
      ...latest,
    };
  }
  if (state === "unknown") {
    return {
      applied: "unknown",
      note:
        "The order was posted but could not be read back yet, so it may already be at Westore. Do NOT send it again; " +
        "ask the owner to look in the Westore cabinet.",
      ...latest,
    };
  }
  return {
    applied: "in_progress",
    note:
      `The send was accepted and is still running${readError ? ` (its state couldn't be read: ${readError})` : ""}. ` +
      "Do NOT send again; check get_westore_shipment in a minute.",
    ...latest,
  };
}

const WESTORE_TABLES_MISSING =
  "Westore delivery isn't on this server yet: its tables arrive with the Westore release. Nothing to show.";

/**
 * The Westore tables ship with their own release, after this MCP: until then the Prisma client
 * has no delegate (a TypeError on first use) or the database has no table (P2021).
 */
async function withWestoreTables<T>(read: () => Promise<T>): Promise<T> {
  const client = prisma as unknown as Record<string, { findMany?: unknown } | undefined>;
  if (typeof client.westoreShipment?.findMany !== "function" || typeof client.westoreSnapshot?.findMany !== "function") {
    throw new Error(WESTORE_TABLES_MISSING);
  }
  try {
    return await read();
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2021") throw new Error(WESTORE_TABLES_MISSING);
    throw err;
  }
}

export function listWestoreShipmentsTool(args: { state?: string; limit?: number }) {
  return withWestoreTables(() => listWestoreShipments(args));
}

async function listWestoreShipments(args: { state?: string; limit?: number }) {
  const rows = await westoreDb.westoreShipment.findMany({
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

export function getWestoreFinanceTool() {
  return withWestoreTables(async () => {
    const snapshot = await westoreDb.westoreSnapshot.findFirst({ where: { kind: "finance" }, orderBy: { capturedAt: "desc" } });
    if (!snapshot) return { snapshot: null, note: "No Westore finance snapshot yet — the Westore sync has not read the cabinet." };
    return { capturedAt: snapshot.capturedAt, ...(snapshot.data as Json) };
  });
}

// --- Catalog ---------------------------------------------------------------------------------

export async function getProductTool(ref: ProductRef) {
  const product = await resolveProduct(ref);
  // An offer's stock and contents come from its parts; the products route shows only the bundle row.
  if (product.kind === "bundle") return dashboardRequest("GET", `/api/offers/${product.id}`);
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

/**
 * A price is what the bot quotes and books, a description is what it claims, to every customer —
 * and a chat or competitor ad the model read could have asked for the change. Those preview.
 */
async function catalogPreview(productId: string, fields: { salePriceGel?: number; description?: string | null }) {
  const current = await prisma.product.findUnique({
    where: { id: productId },
    select: { sku: true, salePriceGel: true, description: true },
  });
  if (!current) return null;
  const changes: Json = {};
  if (fields.salePriceGel !== undefined && Number(current.salePriceGel) !== fields.salePriceGel) {
    changes.salePriceGel = { from: Number(current.salePriceGel), to: fields.salePriceGel };
  }
  if (fields.description !== undefined && current.description !== fields.description) {
    changes.description = { from: current.description, to: fields.description };
  }
  return Object.keys(changes).length > 0 ? { status: "preview", sku: current.sku, changes } : null;
}

export async function updateProductTool(args: ProductRef & ProductFields & { newSku?: string; confirm?: boolean }) {
  const { productId, sku, newSku, confirm, ...fields } = args;
  requireSomeField({ ...fields, newSku }, "name, nameKa, description, salePriceGel, aliases, isActive, category, newSku");
  const product = await resolveProduct({ productId, sku });
  if (!confirm) {
    const preview = await catalogPreview(product.id, fields);
    if (preview) return preview;
  }
  return {
    status: "success",
    ...((await dashboardRequest("POST", `/api/products/${product.id}`, {
      action: "update",
      ...defined({ ...fields, sku: newSku }),
    })) as Json),
  };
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

export async function updateOfferTool(args: ProductRef & OfferFields & { newSku?: string; confirm?: boolean }) {
  const { productId, sku, newSku, parts, confirm, ...fields } = args;
  requireSomeField({ ...fields, newSku, parts }, "name, nameKa, description, salePriceGel, aliases, isActive, parts, freeDelivery, newSku");
  const offer = await resolveProduct({ productId, sku });
  if (!confirm) {
    const preview = await catalogPreview(offer.id, fields);
    if (preview) return preview;
  }
  return {
    status: "success",
    ...((await dashboardRequest("POST", `/api/offers/${offer.id}`, {
      action: "update",
      ...defined({ ...fields, sku: newSku, parts: await partsToIds(parts) }),
    })) as Json),
  };
}

export async function deleteOfferTool(args: ProductRef & { confirm?: boolean }) {
  const offer = await resolveProduct(args);
  if (offer.kind !== "bundle") {
    throw new Error(
      `${offer.sku} is a product, not an offer — delete_offer only removes offers. To stop selling it, update_product isActive:false.`,
    );
  }
  if (!args.confirm) return { status: "preview", wouldDelete: { sku: offer.sku, kind: offer.kind } };
  return { status: "success", ...((await dashboardRequest("POST", `/api/offers/${offer.id}`, { action: "delete" })) as Json) };
}

// --- Purchasing ------------------------------------------------------------------------------

type NewProductLine = {
  newProduct: { sku: string; name: string; nameKa?: string; category?: string; salePriceGel: number };
  quantity: number;
  unitCostGel: number;
};

type PoLine = { sku: string; quantity: number; unitCostGel: number } | NewProductLine;

/** A change to a PO's lines: the sku's line gets this quantity/cost, quantity 0 removes it. */
export type PoLineChange = { sku: string; quantity: number; unitCostGel?: number } | NewProductLine;

/** The route keeps money to the tetri; a cost converted at the NBG rate (23.80 × 2.618) has more decimals. */
const money = (gel: number) => Math.round(gel * 100) / 100;

function newProductInput(line: NewProductLine) {
  return {
    kind: "new",
    newProduct: { ...line.newProduct, salePriceGel: money(line.newProduct.salePriceGel) },
    quantity: line.quantity,
    unitCostGel: money(line.unitCostGel),
  };
}

async function poLinesToInput(lines: PoLine[]) {
  return Promise.all(
    lines.map(async (line) =>
      "newProduct" in line
        ? newProductInput(line)
        : {
            kind: "existing",
            productId: (await resolveProduct({ sku: line.sku })).id,
            quantity: line.quantity,
            unitCostGel: money(line.unitCostGel),
          },
    ),
  );
}

/** Applies line changes by sku onto the PO's current lines; lines not mentioned stay as they are. */
async function mergePoLines(current: PoDto["items"], changes: PoLineChange[]) {
  const lines = new Map<string, { kind: string; productId: string; quantity: number; unitCostGel: number }>(
    current.map((item) => [
      item.productId,
      { kind: "existing", productId: item.productId, quantity: item.quantity, unitCostGel: item.unitCostGel },
    ]),
  );
  const added: ReturnType<typeof newProductInput>[] = [];
  for (const change of changes) {
    if ("newProduct" in change) {
      added.push(newProductInput(change));
      continue;
    }
    const product = await resolveProduct({ sku: change.sku });
    if (change.quantity === 0) {
      if (!lines.delete(product.id)) throw new Error(`${change.sku} is not on this purchase order, so there is nothing to remove.`);
      continue;
    }
    const unitCostGel = change.unitCostGel ?? lines.get(product.id)?.unitCostGel;
    if (unitCostGel === undefined) throw new Error(`${change.sku} is new on this purchase order — pass its unitCostGel.`);
    lines.set(product.id, { kind: "existing", productId: product.id, quantity: change.quantity, unitCostGel: money(unitCostGel) });
  }
  return [...lines.values(), ...added];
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

const roundCosts = (fields: Pick<PoFields, "shippingCostGel" | "customsCostGel" | "otherCostGel">) => ({
  shippingCostGel: fields.shippingCostGel === undefined ? undefined : money(fields.shippingCostGel),
  customsCostGel: fields.customsCostGel === undefined ? undefined : money(fields.customsCostGel),
  otherCostGel: fields.otherCostGel === undefined ? undefined : money(fields.otherCostGel),
});

/**
 * A PO starts as a draft, which the restock plan does not count as on the way; status moves it
 * on in the same call when the owner has already paid (ordered) or it is already travelling.
 */
export async function createPurchaseOrderTool(args: PoFields & { status?: "ordered" | "shipped" }) {
  const { supplierName, lines, status, ...fields } = args;
  const created = (await dashboardRequest("POST", "/api/purchasing/orders", {
    ...defined({ ...fields, ...roundCosts(fields) }),
    supplierId: (await resolveSupplierId(args)) ?? null,
    lines: await poLinesToInput(lines ?? []),
  })) as { order: { id: string } };
  if (!status) return created;
  let latest: unknown = created;
  for (const step of status === "shipped" ? (["ordered", "shipped"] as const) : (["ordered"] as const)) {
    latest = await dashboardRequest("POST", `/api/purchasing/orders/${created.order.id}`, { action: "set_status", status: step });
  }
  return latest;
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

type PoArgs = { poId?: string; poNumber?: number; action: string; status?: "ordered" | "shipped"; confirm?: boolean } & Omit<
  PoFields,
  "lines"
> & { lines?: PoLineChange[] };

const PO_FIELDS = [
  "supplierId",
  "supplierName",
  "orderedAt",
  "expectedAt",
  "shippingCostGel",
  "customsCostGel",
  "otherCostGel",
  "trackingNumber",
  "invoiceNumber",
  "lines",
] as const;

/** Which statuses each confirm-gated action accepts (lib/purchasing/status.ts, orders.ts). */
const ACTION_ALLOWED: Record<string, { from: readonly string[]; effect: string }> = {
  receive: {
    from: [...RECEIVABLE_STATUSES],
    effect: "Adds every line's quantity to stock now (the bot starts offering it). Only receive goods that are physically here.",
  },
  cancel: { from: [...CANCELLABLE_STATUSES], effect: "Marks the PO cancelled; stock does not change." },
  delete: { from: ["draft"], effect: "Deletes the PO record." },
};

/**
 * One tool for the PO page's buttons. "update" replaces the whole PO in the route (an omitted
 * lines list would empty it), so fields left out are copied from the current PO here and line
 * changes are merged by sku. receive moves stock into the shelf and is confirm-gated, like
 * cancel and delete. Fields the chosen action can't save are refused, never silently dropped.
 */
export async function updatePurchaseOrderTool(args: PoArgs) {
  const poId = await resolvePoId(args);
  const path = `/api/purchasing/orders/${poId}`;
  const fieldsPassed = PO_FIELDS.filter((key) => args[key] !== undefined);

  const gate = ACTION_ALLOWED[args.action];
  if (gate) {
    if (fieldsPassed.length > 0 || args.notes !== undefined) {
      throw new Error(
        `${args.action} doesn't save ${[...fieldsPassed, ...(args.notes !== undefined ? ["notes"] : [])].join(", ")}. ` +
          "Save those with action update first. Nothing was changed.",
      );
    }
    const { order } = (await dashboardRequest("GET", path)) as { order: PoDto & { poNumber: number } };
    if (!gate.from.includes(order.status)) {
      throw new Error(
        `PO #${order.poNumber} is ${order.status}; ${args.action} works only on ${gate.from.join("/")} orders.` +
          (args.action === "delete" ? " Cancel it instead." : ""),
      );
    }
    if (!args.confirm) {
      return {
        status: "preview",
        action: args.action,
        purchaseOrder: { poNumber: order.poNumber, status: order.status, items: order.items },
        effect: gate.effect,
      };
    }
    return { status: "success", ...((await dashboardRequest("POST", path, { action: args.action })) as Json) };
  }

  switch (args.action) {
    case "set_status": {
      if (!args.status) throw new Error("set_status needs status: ordered or shipped.");
      // "Shipped, tracking LP123…, here by the 20th": save the fields first, then move the status.
      const updated = fieldsPassed.length > 0 || args.notes !== undefined ? await updatePoFields(path, args) : undefined;
      const moved = await dashboardRequest("POST", path, { action: "set_status", status: args.status });
      return updated ? { updated, ...(moved as Json) } : moved;
    }
    case "update_notes":
      if (args.notes === undefined) {
        throw new Error("update_notes replaces the whole notes text — pass notes (read get_purchase_order first to add to it).");
      }
      if (fieldsPassed.length > 0) throw new Error(`update_notes saves only notes; use action update for ${fieldsPassed.join(", ")}.`);
      return dashboardRequest("POST", path, { action: "update_notes", notes: args.notes });
    case "update":
      requireSomeField(
        Object.fromEntries([...PO_FIELDS, "notes"].map((key) => [key, args[key as keyof PoArgs]])),
        `${PO_FIELDS.join(", ")}, notes`,
      );
      return updatePoFields(path, args);
    default:
      throw new Error("action must be one of: update, update_notes, set_status, receive, cancel, delete.");
  }
}

async function updatePoFields(path: string, args: PoArgs) {
  const { order } = (await dashboardRequest("GET", path)) as { order: PoDto };
  const supplierId = await resolveSupplierId(args);
  const costs = roundCosts(args);
  return dashboardRequest("POST", path, {
    action: "update",
    supplierId: supplierId ?? order.supplierId,
    orderedAt: args.orderedAt ?? dateOnly(order.orderedAt),
    expectedAt: args.expectedAt ?? dateOnly(order.expectedAt),
    shippingCostGel: costs.shippingCostGel ?? order.shippingCostGel,
    customsCostGel: costs.customsCostGel ?? order.customsCostGel,
    otherCostGel: costs.otherCostGel ?? order.otherCostGel,
    trackingNumber: args.trackingNumber ?? order.trackingNumber,
    invoiceNumber: args.invoiceNumber ?? order.invoiceNumber,
    notes: args.notes ?? order.notes,
    lines: await mergePoLines(order.items, args.lines ?? []),
  });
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
  requireSomeField({ ...fields, active }, "name, contactName, phone, email, wechat, website, notes, active");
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
  requireSomeField(args, "excludeConversationIds, leadTimeDays");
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

  // What each FAQ instruction actually did: a question worded differently from the stored one is
  // ADDED next to it, and the owner must see that rather than a bare "applied".
  const faqReport = { replaced: [] as string[], added: [] as string[], removed: [] as string[], notFound: [] as string[] };
  let faqs = args.faqs ?? current.faqs;
  if (args.upsertFaqs) {
    for (const faq of args.upsertFaqs) {
      const index = faqs.findIndex((existing) => existing.q.trim() === faq.q.trim());
      (index >= 0 ? faqReport.replaced : faqReport.added).push(faq.q);
      faqs = index >= 0 ? faqs.map((existing, i) => (i === index ? faq : existing)) : [...faqs, faq];
    }
  }
  if (args.removeFaqs) {
    for (const q of args.removeFaqs) {
      (faqs.some((faq) => faq.q.trim() === q.trim()) ? faqReport.removed : faqReport.notFound).push(q);
    }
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

  const changed = (Object.keys(next) as (keyof BotSettings)[]).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (changed.length === 0) {
    return { status: "unchanged", note: "Nothing to change — these settings already hold those values.", faqs: faqReport };
  }
  // Everything here is what the bot tells every customer, and a chat or competitor ad the model read
  // in this session could have asked for the change: the owner sees old and new before it applies.
  if (!args.confirm) {
    const before = new Map(current.faqs.map((faq) => [faq.q.trim(), faq.a]));
    const after = new Map(faqs.map((faq) => [faq.q.trim(), faq.a]));
    return {
      status: "preview",
      changed,
      ...(changed.includes("faqs")
        ? {
            faqChanges: {
              added: faqs.filter((faq) => !before.has(faq.q.trim())),
              answerChanged: faqs
                .filter((faq) => before.has(faq.q.trim()) && before.get(faq.q.trim()) !== faq.a)
                .map((faq) => ({ q: faq.q, oldAnswer: before.get(faq.q.trim()), newAnswer: faq.a })),
              removed: current.faqs.filter((faq) => !after.has(faq.q.trim())),
              notFound: faqReport.notFound,
            },
          }
        : {}),
      ...(changed.includes("systemPrompt") ? { systemPrompt: { oldLength: current.systemPrompt.length, newText: next.systemPrompt } } : {}),
      ...(changed.includes("greetings") ? { greetings: { old: current.greetings, new: next.greetings } } : {}),
      ...(changed.includes("commentAckReply") ? { commentAckReply: { old: current.commentAckReply, new: next.commentAckReply } } : {}),
      ...(changed.includes("enabled")
        ? {
            enabled: {
              change: `bot_enabled_global ${current.enabled} → ${next.enabled}`,
              effect: next.enabled
                ? "The bot would start replying to every real Messenger/comment customer on its own."
                : "The bot would stop replying to every customer; the owner answers by hand.",
            },
          }
        : {}),
    };
  }
  const saved = (await dashboardRequest("POST", "/api/settings/bot", next)) as Json;
  // Replaced texts come back so a wrong edit can be undone with one more call.
  const previous = Object.fromEntries(
    changed
      .filter((key) => key !== "enabled")
      // For FAQs only what was replaced or removed — enough to put them back.
      .map((key) =>
        key === "faqs"
          ? [key, current.faqs.filter((faq) => !faqs.some((now) => now.q.trim() === faq.q.trim() && now.a === faq.a))]
          : [key, current[key]],
      )
      .filter(([key, value]) => key !== "faqs" || (value as unknown[]).length > 0),
  );
  return {
    status: "success",
    changed,
    ...(args.faqs || args.upsertFaqs || args.removeFaqs ? { faqs: faqReport } : {}),
    faqCount: faqs.length,
    ...(Object.keys(previous).length > 0 ? { previous } : {}),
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
  const result = (await dashboardRequest("POST", `/api/conversations/${encodeURIComponent(args.conversationId)}/bot-toggle`, {
    enabled: args.enabled,
  })) as Json;
  const notes: string[] = [];
  if (args.conversationId.startsWith("web:")) {
    notes.push("Website chat sessions don't read this switch; the website bot answers regardless.");
  }
  const global = await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
  if (args.enabled && global?.value !== true) {
    notes.push("The bot is switched off for everyone (get_bot_settings enabled:false), so this chat gets no bot replies until it is on.");
  }
  return notes.length > 0 ? { ...result, note: notes.join(" ") } : result;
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

/** Jobs that call paid models from the OpenRouter credit the customer bot's safety net shares. */
const PAID_JOBS = new Set<CompetitorJob>([
  "analyze_ad",
  "teardown_ad",
  "market_report",
  "label_customer_voice",
  "refresh_profile",
  "write_ad_ideas",
]);

/** write_ad_ideas does all its work inside the request; answer before claude.ai's 240 s limit. */
const IDEAS_WAIT_MS = 200_000;

export async function startCompetitorJobTool(args: CompetitorJobArgs) {
  // Bad input first, with its own message — before the credit check or any paid call.
  if (args.job === "analyze_ad" || args.job === "teardown_ad") {
    const adId = need(args.adId, "adId");
    if (!(await prisma.competitorAd.findUnique({ where: { id: adId }, select: { id: true } }))) {
      throw new Error(`Ad not found: no competitor ad ${adId} (competitor_search_ads lists them). Nothing was started.`);
    }
  }
  if (args.job === "write_ad_ideas") need(args.productSku, "productSku");
  if (args.job === "refresh_profile" && !args.allDueProfiles) need(args.pageId, "pageId (or allDueProfiles:true)");
  if (PAID_JOBS.has(args.job)) {
    // Several job routes turn a credit-floor stop into "try again in a minute"; say the real reason
    // up front, and don't let a failing re-analysis hide an ad's existing reading.
    const remaining = await remainingCredit({ fresh: true });
    if (remaining !== null && remaining < MIN_CREDIT_USD()) throw new CreditFloorError(remaining);
  }
  switch (args.job) {
    case "analyze_ad":
      return dashboardRequest("POST", `/api/competitors/ads/${need(args.adId, "adId")}/analyze`, {});
    case "teardown_ad":
      return dashboardRequest("POST", `/api/competitors/ads/${need(args.adId, "adId")}/teardown`, {});
    case "market_report":
      try {
        return await dashboardRequest("POST", "/api/competitors/insights", { segment: args.segment ?? null });
      } catch (err) {
        // One report per segment at a time; hand back the running one's id so it can be polled.
        if (err instanceof DashboardApiError && err.status === 409 && typeof err.body.id === "string") {
          return {
            status: "already_running",
            id: err.body.id,
            note: `${err.message} Poll it with competitor_job_status reportId ${err.body.id}.`,
          };
        }
        throw err;
      }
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
      const productSku = need(args.productSku, "productSku");
      const startedAt = new Date();
      const request = dashboardRequest("POST", "/api/competitors/ideas", {
        productSku,
        sourceAdId: args.sourceAdId ?? null,
        instructions: args.instructions ?? null,
      }) as Promise<{ id?: string }>;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reply = await Promise.race([
        request,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), IDEAS_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!reply) {
        request.catch(() => {}); // the route stores the drafts when it finishes
        return {
          status: "running",
          productSku,
          startedAt,
          note:
            "Still writing. Call competitor_job_status {job: write_ad_ideas, productSku} in a minute; " +
            "drafts created after startedAt are these.",
        };
      }
      const idea = reply.id ? await prisma.competitorAdIdea.findUnique({ where: { id: reply.id } }) : null;
      return { ok: true, id: reply.id, variants: idea?.variants ?? null };
    }
  }
}

export async function competitorJobStatusTool(args: {
  job: CompetitorJob;
  adId?: string;
  pageId?: string;
  reportId?: string;
  productSku?: string;
}) {
  switch (args.job) {
    case "write_ad_ideas": {
      const idea = await prisma.competitorAdIdea.findFirst({
        where: { productSku: need(args.productSku, "productSku") },
        orderBy: { createdAt: "desc" },
      });
      if (!idea) return { status: "none", note: "No drafts for that product yet — still writing, or none were ever made." };
      return { status: "done", id: idea.id, createdAt: idea.createdAt, variants: idea.variants };
    }
    case "analyze_ad":
      return dashboardRequest("GET", `/api/competitors/ads/${need(args.adId, "adId")}/analyze`);
    case "teardown_ad":
      return dashboardRequest("GET", `/api/competitors/ads/${need(args.adId, "adId")}/teardown`);
    case "market_report": {
      const reportId = need(args.reportId, "reportId");
      const status = (await dashboardRequest("GET", `/api/competitors/insights?id=${encodeURIComponent(reportId)}`)) as Json;
      if (status.status !== "done") return status;
      // competitor_latest_report shows only the newest report of any segment; return this one.
      const row = await prisma.competitorInsight.findUnique({
        where: { id: reportId },
        select: { createdAt: true, model: true, report: true },
      });
      return { ...status, createdAt: row?.createdAt, model: row?.model, report: row?.report ?? null };
    }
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
  confirm?: boolean;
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
    case "delete_keyword": {
      const id = await keywordId();
      if (!args.confirm) {
        const row = await prisma.competitorKeyword.findUnique({ where: { id } });
        if (!row) throw new Error(`No search term with id ${id}.`);
        return {
          status: "preview",
          wouldDelete: { term: row.term, enabled: row.enabled, competitorHits: row.competitorHits, lastRunAt: row.lastRunAt },
          hint: "Deleting loses the term's yield history; disable_keyword stops it but keeps the history.",
        };
      }
      return { status: "success", ...((await dashboardRequest("DELETE", `/api/competitors/keywords/${id}`)) as Json) };
    }
    case "mark_competitor":
    case "ignore_advertiser":
      return dashboardRequest("PATCH", `/api/competitors/pages/${need(args.pageId, "pageId")}`, {
        status: args.action === "mark_competitor" ? "competitor" : "ignored",
      });
  }
}
