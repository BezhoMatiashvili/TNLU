import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * SURF-5 of the review of 7 Nov at the route: the page sends what its card showed (`base`), and an
 * approval that would change a lesson which has moved on since is refused instead of overwriting
 * it. The store's transaction and lock are the real ones; the client under them is a few rows in
 * memory, and DATABASE_URL points at a socket that does not exist, so nothing can reach a database.
 */

process.env.DATABASE_URL = "postgresql://test@localhost/none?host=/nonexistent-tnlu-test-socket";
process.env.SESSION_SECRET = "test-session-secret-".padEnd(48, "s");

// Loaded only now: the Prisma client reads DATABASE_URL when its module loads. (This file sits here and not beside the route:
// node's test runner reads the brackets of "[lessonId]" as a pattern when the path is named, and would run no test at all.)
const loaded = Promise.all([import("../../app/api/bot/lessons/[lessonId]/route"), import("next/server"), import("@/lib/db")]);

const ID = "0b6c1d2e-0000-4000-8000-000000000201";
const at = (iso: string) => new Date(iso);

type Row = Record<string, unknown> & { id: string; status: string; question: string; answer: string; sku: string | null };
const row = (over: Partial<Row> = {}): Row => ({
  id: ID,
  status: "pending",
  lane: "needs_ok",
  question: "მიწოდება რამდენ დღეში ხდება?",
  answer: "მიწოდებას ორი დღე სჭირდება.",
  sku: null,
  kind: "fact",
  risks: [],
  conflicts: null,
  scanId: "scan-1",
  conversationId: "t_100",
  ownerMessageIds: ["m_1"],
  ownerQuote: "ორ დღეში მოგივა",
  customerQuote: null,
  botSaid: null,
  relation: "no_bot_answer",
  confidence: 0.9,
  seenCount: 1,
  lastSeenAt: at("2026-11-05T08:00:00Z"),
  edited: false,
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  createdAt: at("2026-11-05T09:00:00Z"),
  updatedAt: at("2026-11-05T09:00:00Z"),
  ...over,
});

async function withRow<T>(stored: Row, work: (table: Map<string, Row>) => Promise<T>): Promise<T> {
  const [, , { prisma }] = await loaded;
  const table = new Map([[stored.id, { ...stored }]]);
  const tx = {
    $executeRaw: async () => 0,
    botLesson: {
      findUnique: async ({ where }: { where: { id: string } }) => (table.has(where.id) ? { ...table.get(where.id)! } : null),
      findMany: async ({ where }: { where?: { status?: string } }) => [...table.values()].filter((r) => where?.status === undefined || r.status === where.status).map((r) => ({ ...r })),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => Object.assign(table.get(where.id)!, data, { updatedAt: at("2026-11-07T10:00:00Z") }),
      updateMany: async () => ({ count: 0 }),
    },
    product: { findUnique: async () => null },
    appSetting: { findUnique: async () => null },
  };
  const client = prisma as unknown as { $transaction: unknown };
  const real = client.$transaction;
  client.$transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  try {
    return await work(table);
  } finally {
    client.$transaction = real;
  }
}

async function post(body: unknown) {
  const [{ POST }, { NextRequest }] = await loaded;
  const request = new NextRequest(`http://localhost/api/bot/lessons/${ID}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = await POST(request, { params: Promise.resolve({ lessonId: ID }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const shown = (r: Row, over: Record<string, unknown> = {}) => ({ status: r.status, question: r.question, answer: r.answer, sku: r.sku, ...over });

test("an approval without what the card showed is what it always was; with it, and nothing moved, it goes through", async () => {
  const card = row();
  await withRow(card, async (table) => {
    const plain = await post({ action: "approve" });
    assert.deepEqual([plain.status, plain.body.ok], [200, true]);
    assert.equal(table.get(ID)!.status, "active");
  });
  await withRow(card, async (table) => {
    const based = await post({ action: "approve", question: card.question, answer: "მიწოდებას ორი სამუშაო დღე სჭირდება.", sku: null, base: shown(card) });
    assert.deepEqual([based.status, based.body.ok], [200, true]);
    assert.equal(table.get(ID)!.answer, "მიწოდებას ორი სამუშაო დღე სჭირდება.");
  });
});

test("a stale tab's 'save and approve' does not overwrite the wording that was approved meanwhile", async () => {
  const first = row();
  // Claude approved the card with a corrected wording while the owner's tab still showed the first.
  const meanwhile = row({ status: "active", answer: "მიწოდებას ორი სამუშაო დღე სჭირდება.", decidedBy: "mcp", decidedAt: at("2026-11-07T08:00:00Z") });
  await withRow(meanwhile, async (table) => {
    const res = await post({ action: "approve", question: first.question, answer: "მიწოდებას ორი დღე სჭირდება, ბარათი ცალკეა.", sku: null, base: shown(first) });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "bad_transition");
    assert.match(String(res.body.error), /changed meanwhile/);
    assert.equal(table.get(ID)!.answer, "მიწოდებას ორი სამუშაო დღე სჭირდება.", "the newer wording is still there");
    assert.equal(table.get(ID)!.decidedBy, "mcp");
  });
});

test("a stale tab's plain Approve, and a double click, resolve cleanly: the lesson is already live", async () => {
  const card = row();
  const live = row({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-07T08:00:00Z") });
  await withRow(live, async () => {
    const res = await post({ action: "approve", base: shown(card) });
    assert.deepEqual([res.status, res.body.ok], [200, true]);
  });
});

test("`base` belongs to approve only, and must be whole", async () => {
  const card = row();
  await withRow(card, async (table) => {
    assert.equal((await post({ action: "reject", base: shown(card) })).status, 400);
    assert.equal((await post({ action: "approve", base: { status: "pending" } })).status, 400);
    assert.equal((await post({ action: "approve", base: shown(card, { status: "gone" }) })).status, 400);
    assert.equal(table.get(ID)!.status, "pending");
  });
});
