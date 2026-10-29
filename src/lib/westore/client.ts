/**
 * Thin client for Westore.ge, the 3PL that stores TNLU's cameras, delivers them and collects
 * cash on delivery. Reference: Westore_API_Integration_Guide_2026.pdf (owner's copy, repo root,
 * untracked) — but the live API differs from that guide in ways this file relies on, all seen
 * by probing it on 2026-10-30:
 *
 *  - Every failure comes back as HTTP 200 with `{"error": "..."}` (a bad login, a missing or
 *    expired token, an empty order). The status code says nothing; only the body does.
 *  - /cities is an ARRAY of {id, name, name_en}, not the id-keyed object the guide shows.
 *  - /shippingtypes carries only a Georgian `name`, no `name_en`.
 *  - /cities and /shippingtypes need no login; /products and /quantities do.
 *  - /login reads PHP form fields, not the JSON body the guide shows. Sent as JSON, idnumber and
 *    password arrive empty and every login fails with "მონაცემები არ არის სწორი!"; as a form, a
 *    known ID with a wrong password gets "პაროლი არ არის სწორი!" instead (probed 2026-10-30).
 *
 * Product numbers are kept as strings end to end, as the guide asks: they are long barcodes
 * where a Number round-trip could drop leading zeros or precision.
 */

const BASE_URL = "https://westore.ge/api/v1";
const TIMEOUT_MS = 15_000;

/** Westore's reply to a missing, wrong or expired token on the authenticated endpoints. */
const UNAUTHORIZED_MESSAGE = "User not authorized!";

export class WestoreError extends Error {
  constructor(
    message: string,
    /**
     * "auth": the token was refused, so logging in again may fix it. "network" and "unreadable"
     * (a reply that isn't Westore's JSON) leave it unknown whether a write went through.
     */
    readonly kind: "auth" | "api" | "network" | "unreadable",
  ) {
    super(message);
    this.name = "WestoreError";
  }
}

export type WestoreSession = { westoreId: string; token: string };
export type WestoreCity = { id: string; name: string; nameEn: string | null };
export type WestoreShippingType = { id: string; name: string };
export type WestoreProduct = { number: string; name: string };
export type WestoreQuantity = { number: string; qty: number };

async function request<T>(path: string, init: RequestInit & { session?: WestoreSession } = {}): Promise<T> {
  const { session, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("Accept", "application/json");
  if (session) {
    // The guide only says ID is sent "when required by the endpoint" without naming which,
    // so every authenticated call carries both headers (and user_id in the query).
    headers.set("Authorization", `Bearer ${session.token}`);
    headers.set("ID", session.westoreId);
  }

  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      ...rest,
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new WestoreError(`Couldn't reach Westore: ${err instanceof Error ? err.message : String(err)}`, "network");
  }

  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // The host is LiteSpeed on Hostinger, which answers outages with an HTML page.
    throw new WestoreError(`Westore sent a non-JSON reply (HTTP ${res.status}).`, "unreadable");
  }

  if (body && typeof body === "object" && !Array.isArray(body) && "error" in body) {
    const message = String((body as { error: unknown }).error);
    throw new WestoreError(message, message === UNAUTHORIZED_MESSAGE ? "auth" : "api");
  }
  if (!res.ok) {
    throw new WestoreError(`Westore returned HTTP ${res.status}.`, "api");
  }
  return body as T;
}

/** Westore wraps lists either as an array or as an object keyed by id; accept both. */
function asList(body: unknown): Record<string, unknown>[] {
  const values = Array.isArray(body) ? body : body && typeof body === "object" ? Object.values(body) : [];
  return values.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
}

/** Logs in with the company ID number + cabinet password. Westore's own error text is Georgian. */
export async function login(idnumber: string, password: string): Promise<WestoreSession & { expiresAt: number | null }> {
  const body = await request<{ id?: unknown; token?: unknown }>("/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ idnumber, password }).toString(),
  });
  if (body.id == null || typeof body.token !== "string" || !body.token) {
    throw new WestoreError("Westore's login reply had no account ID or token.", "api");
  }
  return { westoreId: String(body.id), token: body.token, expiresAt: jwtExpiry(body.token) };
}

/** The token is a JWT; its `exp` (if present) says when to log in again. Never verified, only read. */
function jwtExpiry(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export async function fetchCities(): Promise<WestoreCity[]> {
  return asList(await request("/cities"))
    .map((c) => ({
      id: String(c.id ?? ""),
      name: String(c.name ?? ""),
      nameEn: c.name_en == null ? null : String(c.name_en),
    }))
    .filter((c) => c.id);
}

export async function fetchShippingTypes(): Promise<WestoreShippingType[]> {
  return asList(await request("/shippingtypes"))
    .map((t) => ({ id: String(t.id ?? ""), name: String(t.name ?? "") }))
    .filter((t) => t.id);
}

export async function fetchProducts(session: WestoreSession): Promise<WestoreProduct[]> {
  const query = new URLSearchParams({ user_id: session.westoreId });
  return asList(await request(`/products?${query}`, { session }))
    .map((p) => ({ number: String(p.number ?? "").trim(), name: String(p.name ?? "") }))
    .filter((p) => p.number);
}

export type WestoreOrderInput = {
  fullname: string;
  /** City ID from /cities. */
  city: string;
  address: string;
  phone: string;
  phone2: string;
  /** Cash the courier collects, e.g. "250.00". */
  amount: string;
  /** 1 Standard, 2 Express, 3 Same Day, 4 Warehouse Pickup. */
  shippingType: string;
  /** Undocumented beyond "used by the current API"; the guide's examples send "" and "0". */
  shippingId: string;
  deliveryChannel: string;
  /** Total kg, e.g. "1.00". */
  weight: string;
  comment: string;
  items: { number: string; name: string; quantity: number }[];
};

/**
 * Creates a delivery order. Posted as a form like /login (numbers[], names[], quantities[] are PHP
 * array fields). Westore answers only `{"success": "Order added successfully!"}`: no order ID and
 * no way to read the order back, so callers must record the send themselves.
 */
export async function createOrder(session: WestoreSession, order: WestoreOrderInput): Promise<string> {
  const form = new URLSearchParams({
    user_id: session.westoreId,
    fullname: order.fullname,
    city: order.city,
    address: order.address,
    phone: order.phone,
    phone2: order.phone2,
    amount: order.amount,
    shipping_type: order.shippingType,
    shipping_id: order.shippingId,
    delivery_channel: order.deliveryChannel,
    weight: order.weight,
    comment: order.comment,
  });
  for (const item of order.items) {
    form.append("numbers[]", item.number);
    form.append("names[]", item.name);
    form.append("quantities[]", String(item.quantity));
  }
  const body = await request<{ success?: unknown }>("/orders", {
    method: "POST",
    session,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (typeof body?.success !== "string") {
    throw new WestoreError("Westore's reply to the order carried no success message.", "unreadable");
  }
  return body.success;
}

export async function fetchQuantities(session: WestoreSession): Promise<WestoreQuantity[]> {
  const query = new URLSearchParams({ user_id: session.westoreId });
  return asList(await request(`/quantities?${query}`, { session }))
    .map((q) => ({ number: String(q.number ?? "").trim(), qty: Number(q.qty) }))
    .filter((q) => q.number && Number.isFinite(q.qty));
}
