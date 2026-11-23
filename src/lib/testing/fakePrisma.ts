/**
 * An in-memory stand-in for the Prisma client, just big enough to run the real reply path without a database: the
 * record_order tool and recordOrder, the safety net, catchSaleLeftToOwner and its silent booking turn, the history
 * builder and the system prompt. Built from the throwaway worlds the reviewers used to reproduce the owner-first races
 * (R2-SILENT-RACE-1, R2-XC-1, R2-XC-6, T2-GATE-1, T2-NET-1), so a test can run those sequences offline and in about a second.
 *
 * Install it BEFORE the first import of any module that reads the client: src/lib/db.ts takes `globalThis.prisma` when it
 * is set, so the code under test never builds a real client. Nothing here connects anywhere.
 *
 * What it is, and is not:
 *  - rows are plain objects; `where` supports equality, in (also case-insensitive), notIn, not, gt, gte, lt, lte,
 *    startsWith, endsWith, contains, AND and OR, and throws on anything else, so a query this stand-in cannot answer
 *    fails loudly instead of answering wrongly;
 *  - `select` is honoured (a field the code forgot to select is missing here, as it would be in production);
 *  - callback transactions run one after another, as the advisory lock recordOrder takes makes them (one chain for every
 *    key: stricter than the real per-conversation lock, identical for one conversation), and a transaction that throws is
 *    rolled back for the tables recordOrder and the claim touch;
 *  - a delegate nothing here stubs answers empty and is recorded in `unstubbed`, so a new read in the reply path is visible
 *    in a failing test's output without every such read needing a stub.
 */
import { Prisma } from "@prisma/client";

export type Row = Record<string, unknown>;
type Args = { where?: Row; select?: Row; include?: Row; orderBy?: unknown; take?: number; data?: Row; create?: Row; update?: Row };

export type FakeState = {
  products: Row[];
  settings: Map<string, unknown>;
  orders: Row[];
  messages: Row[];
  attempts: Row[];
  movements: Row[];
  media: Row[];
  convs: Map<string, Row>;
  /** Ids of orders a Westore shipment holds (lockingWestoreShipment finds one for them). */
  westoreLocked: Set<string>;
};

const asMs = (value: unknown): number => (value instanceof Date ? value.getTime() : new Date(String(value)).getTime());
const isDateLike = (value: unknown) => value instanceof Date;

function compare(actual: unknown, arg: unknown): number {
  if (isDateLike(actual) || isDateLike(arg)) return asMs(actual) - asMs(arg);
  return (actual as number) > (arg as number) ? 1 : (actual as number) < (arg as number) ? -1 : 0;
}

function matchCondition(actual: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond !== null && typeof cond === "object" && !isDateLike(cond) && !Array.isArray(cond)) {
    const operators = cond as Record<string, unknown>;
    for (const [op, arg] of Object.entries(operators)) {
      if (op === "mode") continue;
      if (op === "in") {
        const norm = (value: unknown) => (operators.mode === "insensitive" ? String(value).toLowerCase() : value);
        if (!(arg as unknown[]).map(norm).includes(norm(actual))) return false;
      } else if (op === "notIn") {
        if ((arg as unknown[]).includes(actual)) return false;
      } else if (op === "not") {
        if (actual === arg) return false;
      } else if (op === "gt") {
        if (actual == null || !(compare(actual, arg) > 0)) return false;
      } else if (op === "gte") {
        if (actual == null || !(compare(actual, arg) >= 0)) return false;
      } else if (op === "lt") {
        if (actual == null || !(compare(actual, arg) < 0)) return false;
      } else if (op === "lte") {
        if (actual == null || !(compare(actual, arg) <= 0)) return false;
      } else if (op === "startsWith") {
        if (typeof actual !== "string" || !actual.startsWith(String(arg))) return false;
      } else if (op === "endsWith") {
        if (typeof actual !== "string" || !actual.endsWith(String(arg))) return false;
      } else if (op === "contains") {
        if (typeof actual !== "string" || !actual.includes(String(arg))) return false;
      } else {
        throw new Error(`fake prisma: unsupported condition "${op}" in ${JSON.stringify(cond)}`);
      }
    }
    return true;
  }
  return actual === cond;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === "AND") return (cond as Row[]).every((part) => matches(row, part));
    if (key === "OR") return (cond as Row[]).some((part) => matches(row, part));
    return matchCondition(row[key], cond);
  });
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  if (!orderBy) return rows;
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Record<string, unknown>[];
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const [field, direction] = Object.entries(key)[0] ?? [];
      if (field === undefined || typeof direction !== "string") continue;
      const cmp = compare(a[field], b[field]);
      if (cmp !== 0) return direction === "desc" ? -cmp : cmp;
    }
    return 0;
  });
}

/** `select` as Prisma applies it: only the chosen fields. Without a select the row comes whole. */
function project(row: Row, select: Row | undefined): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [field, chosen] of Object.entries(select)) if (chosen) out[field] = row[field];
  return out;
}

const uniqueViolation = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7" });

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

export type FakePrisma = {
  /** What goes on globalThis.prisma. */
  db: Record<string, unknown>;
  state: FakeState;
  /** Delegates and methods the code under test called that this stand-in does not stub (each answered empty). */
  unstubbed: Set<string>;
};

export function makeFakePrisma(): FakePrisma {
  const state: FakeState = {
    products: [],
    settings: new Map<string, unknown>(),
    orders: [],
    messages: [],
    attempts: [],
    movements: [],
    media: [],
    convs: new Map<string, Row>(),
    westoreLocked: new Set<string>(),
  };
  let orderNumber = 100;
  const unstubbed = new Set<string>();

  const productOf = (id: unknown) => productById(state, id);

  const shapeOrder = (order: Row, args: Args | undefined): Row => {
    const wantsItems = args?.include?.items || args?.select?.items;
    const base = project(order, args?.select ? { ...args.select, items: false } : undefined);
    if (!wantsItems) {
      delete base.items;
      return base;
    }
    base.items = (order.items as Row[]).map((item) => {
      const line: Row = { ...item };
      const product = productOf(item.productId);
      line.product = { sku: product.sku, name: product.name, kind: product.kind };
      return line;
    });
    return base;
  };

  // A transaction waits for the one before it, like the advisory lock recordOrder takes, and a thrown one is rolled back.
  let chain: Promise<unknown> = Promise.resolve();
  const snapshot = () => ({
    products: structuredClone(state.products),
    orders: structuredClone(state.orders),
    movements: structuredClone(state.movements),
    attempts: structuredClone(state.attempts),
  });
  const restore = (snap: ReturnType<typeof snapshot>) => {
    state.products.splice(0, state.products.length, ...snap.products);
    state.orders.splice(0, state.orders.length, ...snap.orders);
    state.movements.splice(0, state.movements.length, ...snap.movements);
    state.attempts.splice(0, state.attempts.length, ...snap.attempts);
  };

  const db: Record<string, unknown> = {
    async $transaction(arg: unknown) {
      if (Array.isArray(arg)) return Promise.all(arg);
      const run = async () => {
        const snap = snapshot();
        try {
          return await (arg as (tx: unknown) => Promise<unknown>)(db);
        } catch (err) {
          restore(snap);
          throw err;
        }
      };
      const result = chain.then(run, run);
      chain = result.catch(() => undefined);
      return result;
    },
    async $executeRaw() {
      return 0;
    },
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      // recordOrder's `SELECT "id" FROM "customer_order" WHERE "id" = $1 FOR UPDATE`.
      if (strings.join("?").includes('FROM "customer_order"')) return state.orders.filter((order) => order.id === values[0]).map((order) => ({ id: order.id }));
      return [];
    },
    appSetting: {
      async findUnique({ where }: Args) {
        const key = String(where?.key);
        return state.settings.has(key) ? { key, value: state.settings.get(key) } : null;
      },
      async findMany() {
        return [];
      },
    },
    conversation: {
      async findUnique({ where, select }: Args) {
        const found = state.convs.get(String(where?.conversationId));
        return found ? project(found, select) : null;
      },
      async findFirst({ where }: Args) {
        return [...state.convs.values()].find((conv) => matches(conv, where)) ?? null;
      },
    },
    fbPage: {
      async findUnique() {
        return { pageId: "page_1", name: "TNLU Security", category: "Security cameras", about: null };
      },
    },
    messageMedia: {
      async findMany({ where, orderBy, take, select }: Args) {
        const rows = sortRows(state.media.filter((row) => matches(row, where)), orderBy);
        return (take ? rows.slice(0, take) : rows).map((row) => project(row, select));
      },
      async count({ where }: Args) {
        return state.media.filter((row) => matches(row, where)).length;
      },
      async aggregate() {
        return { _sum: { costUsd: 0 } };
      },
    },
    product: {
      async findMany({ where, orderBy }: Args) {
        const rows = sortRows(state.products.filter((product) => matches(product, where)), orderBy);
        return rows.map((product) => ({ ...product, images: product.images ?? [], bundleComponents: [] }));
      },
      async update({ where, data }: Args) {
        const product = state.products.find((row) => row.id === where?.id) as Row;
        product.stockQty = (product.stockQty as number) + ((data?.stockQty as { increment: number }).increment ?? 0);
        return { id: product.id, sku: product.sku, name: product.name, stockQty: product.stockQty, kind: product.kind };
      },
    },
    stockMovement: {
      async create({ data }: Args) {
        state.movements.push({ ...(data as Row) });
        return data;
      },
    },
    westoreShipment: {
      async findUnique({ where }: Args) {
        const orderId = String(where?.activeOrderId);
        return state.westoreLocked.has(orderId) ? { id: `shipment-${orderId}`, state: "sent", westoreOrderId: "W-1", westoreStatus: "accepted" } : null;
      },
      async findFirst() {
        return null;
      },
    },
    bundleComponent: {
      async findMany() {
        return [];
      },
    },
    message: {
      async findMany({ where, take, orderBy, select }: Args) {
        const rows = sortRows(state.messages.filter((row) => matches(row, where)), orderBy ?? [{ createdTime: "desc" }, { messageId: "desc" }]);
        return (take ? rows.slice(0, take) : rows).map((row) => project(row, select));
      },
      async findFirst({ where, select }: Args) {
        const rows = sortRows(state.messages.filter((row) => matches(row, where)), [{ createdTime: "desc" }]);
        return rows[0] ? project(rows[0], select) : null;
      },
      async findUnique({ where }: Args) {
        const found = state.messages.find((row) => row.messageId === where?.messageId);
        return found ? { ...found } : null;
      },
      async upsert({ where, create, update }: Args) {
        const found = state.messages.find((row) => row.messageId === where?.messageId);
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row: Row = { id: nextId("msg"), senderName: null, ...create };
        state.messages.push(row);
        return row;
      },
    },
    botReplyAttempt: {
      async findFirst({ where, orderBy }: Args) {
        const rows = sortRows(state.attempts.filter((row) => matches(row, where)), orderBy);
        return rows[0] ? { ...rows[0] } : null;
      },
      async findMany({ where, orderBy, take }: Args) {
        const rows = sortRows(state.attempts.filter((row) => matches(row, where)), orderBy);
        return (take ? rows.slice(0, take) : rows).map((row) => ({ ...row }));
      },
      async createMany({ data }: { data: Row[] }) {
        for (const row of data) {
          if (state.attempts.some((a) => a.channel === row.channel && a.replyingToMessageId === row.replyingToMessageId)) throw uniqueViolation();
        }
        for (const row of data) {
          state.attempts.push({ id: nextId("att"), sentMessageId: null, errorMessage: null, commentId: null, createdAt: new Date(), ...row });
        }
        return { count: data.length };
      },
      async updateMany({ where, data }: Args) {
        const rows = state.attempts.filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      async count({ where }: Args) {
        return state.attempts.filter((row) => matches(row, where)).length;
      },
    },
    order: {
      async findFirst(args: Args) {
        const found = sortRows(state.orders.filter((row) => matches(row, args.where)), args.orderBy)[0];
        return found ? shapeOrder(found, args) : null;
      },
      async findUnique(args: Args) {
        const found = state.orders.find((row) => row.id === args.where?.id);
        return found ? shapeOrder(found, args) : null;
      },
      async create({ data }: Args) {
        const row: Row = { id: nextId("order"), orderNumber: ++orderNumber, createdAt: new Date(), updatedAt: new Date(), cancelledAt: null, deliveredAt: null, ...data, items: [] };
        state.orders.push(row);
        return shapeOrder(row, undefined);
      },
      async update({ where, data }: Args) {
        const row = state.orders.find((order) => order.id === where?.id) as Row;
        Object.assign(row, data, { updatedAt: new Date() });
        return shapeOrder(row, undefined);
      },
      async updateMany({ where, data }: Args) {
        const rows = state.orders.filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    orderItem: {
      async upsert({ where, create, update }: Args) {
        const { orderId, productId } = where?.orderId_productId as { orderId: string; productId: string };
        const order = state.orders.find((row) => row.id === orderId) as Row;
        const items = order.items as Row[];
        const existing = items.find((item) => item.productId === productId);
        if (existing) Object.assign(existing, update);
        else items.push({ id: nextId("item"), orderId, productId, bundleContents: null, ...create });
        return existing ?? items[items.length - 1];
      },
      async deleteMany({ where }: Args) {
        const order = state.orders.find((row) => row.id === where?.orderId) as Row;
        const drop = new Set<unknown>((where?.productId as { in: unknown[] }).in);
        order.items = (order.items as Row[]).filter((item) => !drop.has(item.productId));
        return { count: drop.size };
      },
    },
  };

  // Everything else (the lessons, the page echoes, the audit log, ...) answers empty, and says it was asked.
  const proxied = new Proxy(db, {
    get(target, prop) {
      if (typeof prop !== "string" || prop in target) return Reflect.get(target, prop);
      if (prop.startsWith("$") || prop === "then") return undefined;
      return new Proxy(
        {},
        {
          get(_unused, method) {
            return async () => {
              unstubbed.add(`${prop}.${String(method)}`);
              if (method === "findMany") return [];
              if (method === "findUnique" || method === "findFirst") return null;
              if (method === "count") return 0;
              if (method === "aggregate") return { _sum: {} };
              return { count: 0 };
            };
          },
        },
      );
    },
  });
  return { db: proxied, state, unstubbed };
}

/** Puts the fake on globalThis.prisma, where src/lib/db.ts looks first. Call it before importing anything that reads the client. */
export function installFakePrisma(): FakePrisma {
  const fake = makeFakePrisma();
  (globalThis as unknown as { prisma: unknown }).prisma = fake.db;
  return fake;
}

// --- fixtures ---------------------------------------------------------------------------------------------

export function addProduct(state: FakeState, row: Partial<Row> & { sku: string; salePriceGel: number; stockQty: number }): Row {
  const product: Row = {
    id: nextId("p"),
    name: row.sku,
    nameKa: null,
    aliases: [],
    category: null,
    description: null,
    isActive: true,
    kind: "item",
    freeDelivery: false,
    images: [],
    ...row,
  };
  state.products.push(product);
  return product;
}

export function addConversation(state: FakeState, conversationId: string, over: Row = {}): Row {
  const row: Row = {
    conversationId,
    pageId: "page_1",
    participantPsid: `psid_${conversationId}`,
    participantName: "Nino Verify",
    botEnabled: true,
    platform: "facebook",
    messagesSyncedAt: null,
    ...over,
  };
  state.convs.set(conversationId, row);
  return row;
}

let messageSequence = 0;

/** One stored message, `agoMs` in the past (negative: in the future). Returns its id. */
export function say(state: FakeState, conversationId: string, senderType: "customer" | "page_human" | "page_bot", text: string | null, agoMs: number): string {
  const messageId = `${senderType === "customer" ? "c" : "o"}_${++messageSequence}`;
  state.messages.push({
    id: nextId("msg"),
    messageId,
    conversationId,
    senderId: senderType === "customer" ? "psid" : "page_1",
    senderName: null,
    senderType,
    messageText: text,
    createdTime: new Date(Date.now() - agoMs),
    rawJson: {},
  });
  return messageId;
}

/** A finished (or otherwise) understanding of a customer's voice note or photo, as the media module stores it. */
export function addMedia(
  state: FakeState,
  messageId: string,
  conversationId: string,
  over: { kind?: string; status?: string; text?: string | null; agoMs?: number } = {},
): Row {
  const createdAt = new Date(Date.now() - (over.agoMs ?? 0));
  const row: Row = {
    id: nextId("media"),
    messageId,
    conversationId,
    position: 0,
    kind: over.kind ?? "audio",
    senderType: "customer",
    status: over.status ?? "done",
    reason: null,
    text: over.text ?? null,
    details: { speech: "clear", language: "ka", uncertain: [], seconds: 4 },
    attempts: 1,
    startedAt: createdAt,
    createdAt,
  };
  state.media.push(row);
  return row;
}

/** An order row as it stands in the database, for a chat's history (a delivered or cancelled one, say); lines are optional. */
export function addOrder(state: FakeState, conversationId: string, over: Row = {}): Row {
  const row: Row = {
    id: nextId("order"),
    orderNumber: 50 + state.orders.length,
    conversationId,
    channel: "messenger",
    source: "bot",
    status: "pending",
    customerName: "ნინო",
    customerPhone: "555000777",
    deliveryAddress: "თბილისი, ტესტის 7",
    totalGel: 250,
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deliveredAt: null,
    cancelledAt: null,
    items: [],
    ...over,
  };
  state.orders.push(row);
  return row;
}

/** The open (or any) order of a conversation, as the tests read it back. */
export function ordersOf(state: FakeState, conversationId: string): Row[] {
  return state.orders.filter((order) => order.conversationId === conversationId);
}

/** "sku x2 @220" per line, for assertion messages. */
export function describeOrder(state: FakeState, order: Row | undefined): string {
  if (!order) return "no order";
  const lines = (order.items as Row[]).map((item) => `${String(productById(state, item.productId).sku)} x${String(item.quantity)} @${Number(item.unitPriceGel)}`).join(", ");
  return `#${String(order.orderNumber)} ${String(order.status)}: ${lines}; total ${Number(order.totalGel)}; phone ${String(order.customerPhone)}`;
}

/** The lines of an order as "sku xN @price", for comparing in a test. */
export function linesOf(state: FakeState, order: Row | undefined): string[] {
  return ((order?.items as Row[] | undefined) ?? []).map((item) => `${String(productById(state, item.productId).sku)} x${String(item.quantity)} @${Number(item.unitPriceGel)}`).sort();
}

function productById(state: FakeState, id: unknown): Row {
  return state.products.find((product) => product.id === id) as Row;
}
