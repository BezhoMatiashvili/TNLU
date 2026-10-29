import { prisma } from "@/lib/db";
import { WestoreAccountError, withWestoreSession } from "@/lib/westore/account";
import { readProductLinks } from "@/lib/westore/catalog";
import {
  WestoreError,
  createOrder,
  fetchCities,
  fetchProducts,
  fetchShippingTypes,
  type WestoreOrderInput,
} from "@/lib/westore/client";

/**
 * Sending one TNLU order to Westore as a delivery order. Westore's reply carries no order ID and
 * there is no endpoint to read orders back, so the only guard against delivering one sale twice is
 * this app's own record: app_setting `westore_sent_orders`, keyed by Order.id. An order that is in
 * it is never sent again — including one whose outcome is "unknown" (the request may or may not
 * have reached Westore), which the owner settles by looking in the Westore cabinet.
 */
export const WESTORE_SENT_ORDERS_KEY = "westore_sent_orders";

export type SentOrderRecord = {
  orderNumber: number;
  sentAt: string;
  outcome: "accepted" | "unknown";
  message: string;
  payload: WestoreOrderInput;
};

export async function readSentOrders(): Promise<Record<string, SentOrderRecord>> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_SENT_ORDERS_KEY } });
  return (row?.value as Record<string, SentOrderRecord> | undefined) ?? {};
}

export type SendOptions = {
  /** Westore city ID — TNLU orders hold a free-text address, not a city. */
  cityId: string;
  /** Overrides the order's delivery address. */
  address?: string;
  comment?: string;
  /** Defaults to 1 (Standard). */
  shippingType?: string;
  /** SKUs that travel inside another item's box (the gift card) and so are not sent as lines. */
  omitSkus?: string[];
};

/** Georgian mobile numbers as Westore's example writes them: 9 digits, no country code. */
function normalizePhone(raw: string | null): string {
  let digits = (raw ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("995")) digits = digits.slice(3);
  if (!/^5\d{8}$/.test(digits)) {
    throw new WestoreAccountError(`The customer's phone "${raw ?? ""}" isn't a 9-digit Georgian mobile number.`);
  }
  return digits;
}

/** Builds the Westore order for a pending TNLU order and checks every value against Westore's lists. */
export async function buildWestoreOrder(orderNumber: number, options: SendOptions) {
  const order = await prisma.order.findUnique({
    where: { orderNumber },
    include: { items: { include: { product: { select: { id: true, sku: true, name: true, kind: true } } } } },
  });
  if (!order) throw new WestoreAccountError(`Order #${orderNumber} doesn't exist.`);
  if (order.status !== "pending") {
    throw new WestoreAccountError(`Order #${orderNumber} is ${order.status}; only pending orders are sent.`);
  }
  if (!order.customerName?.trim()) throw new WestoreAccountError(`Order #${orderNumber} has no customer name.`);

  // Offer lines go out as what they contained when booked, per OrderItem.bundleContents.
  const units = new Map<string, number>();
  for (const line of order.items) {
    const contents =
      line.product.kind === "bundle"
        ? ((line.bundleContents as { productId: string; quantity: number }[] | null) ?? [])
        : [{ productId: line.productId, quantity: 1 }];
    if (contents.length === 0) throw new WestoreAccountError(`Offer line ${line.product.sku} has no recorded contents.`);
    for (const part of contents) units.set(part.productId, (units.get(part.productId) ?? 0) + part.quantity * line.quantity);
  }

  const products = await prisma.product.findMany({
    where: { id: { in: [...units.keys()] } },
    select: { id: true, sku: true, name: true },
  });
  const [links, westoreProducts, cities, shippingTypes] = await Promise.all([
    readProductLinks(),
    withWestoreSession(fetchProducts),
    fetchCities(),
    fetchShippingTypes(),
  ]);
  const westoreNames = new Map(westoreProducts.map((p) => [p.number, p.name]));
  const omit = new Set(options.omitSkus ?? []);

  const items: WestoreOrderInput["items"] = [];
  let weightKg = 0;
  for (const product of products) {
    if (omit.has(product.sku)) continue;
    const link = links[product.id];
    if (!link) throw new WestoreAccountError(`${product.name} (${product.sku}) isn't linked to a Westore product in Settings.`);
    if (link.weightKg == null) throw new WestoreAccountError(`Set the weight for ${product.name} in Settings.`);
    const quantity = units.get(product.id) ?? 0;
    items.push({ number: link.number, name: westoreNames.get(link.number) ?? product.name, quantity });
    weightKg += link.weightKg * quantity;
  }
  if (items.length === 0) throw new WestoreAccountError(`Order #${orderNumber} has nothing to ship.`);

  const city = cities.find((c) => c.id === options.cityId);
  if (!city) throw new WestoreAccountError(`Westore has no city ${options.cityId}.`);
  const shippingType = options.shippingType ?? "1";
  if (!shippingTypes.some((t) => t.id === shippingType)) {
    throw new WestoreAccountError(`Westore has no shipping type ${shippingType}.`);
  }
  const address = (options.address ?? order.deliveryAddress ?? "").trim();
  if (!address && shippingType !== "4") throw new WestoreAccountError(`Order #${orderNumber} has no delivery address.`);

  const payload: WestoreOrderInput = {
    fullname: order.customerName.trim(),
    city: city.id,
    address,
    phone: normalizePhone(order.customerPhone),
    phone2: "",
    amount: order.totalGel.toFixed(2),
    shippingType,
    shippingId: "",
    deliveryChannel: "0",
    weight: weightKg.toFixed(2),
    // The TNLU number lets a Westore order be matched back to its sale, since Westore returns no ID.
    comment: [options.comment?.trim(), `TNLU #${orderNumber}`].filter(Boolean).join(" · "),
    items,
  };
  return { order, payload, cityName: city.name };
}

/**
 * Sends a pending order to Westore once. Records the send before reporting back; a network
 * failure or an unreadable reply is recorded as "unknown" and NOT retried, because Westore may
 * already have created the order.
 */
export async function sendOrderToWestore(orderNumber: number, options: SendOptions) {
  const { order, payload } = await buildWestoreOrder(orderNumber, options);
  const sent = await readSentOrders();
  if (sent[order.id]) {
    throw new WestoreAccountError(
      `Order #${orderNumber} was already sent to Westore on ${sent[order.id].sentAt} (${sent[order.id].outcome}).`,
    );
  }

  let outcome: SentOrderRecord["outcome"];
  let message: string;
  try {
    message = await withWestoreSession((session) => createOrder(session, payload));
    outcome = "accepted";
  } catch (err) {
    // An explicit {"error": ...} means Westore refused it, so nothing was created.
    if (!(err instanceof WestoreError) || err.kind === "api" || err.kind === "auth") throw err;
    outcome = "unknown";
    message = err.message;
  }

  const sentAt = new Date().toISOString();
  const record: SentOrderRecord = { orderNumber, sentAt, outcome, message, payload };
  await prisma.$transaction([
    prisma.appSetting.upsert({
      where: { key: WESTORE_SENT_ORDERS_KEY },
      create: { key: WESTORE_SENT_ORDERS_KEY, value: { [order.id]: record } },
      update: { value: { ...sent, [order.id]: record } },
    }),
    prisma.order.update({
      where: { id: order.id },
      data: {
        notes: [order.notes, `Westore: ${outcome === "accepted" ? "sent" : "sent, outcome unknown — check the cabinet"} ${sentAt.slice(0, 10)}`]
          .filter(Boolean)
          .join("\n"),
      },
    }),
  ]);
  return record;
}
