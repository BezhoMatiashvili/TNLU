import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { WestoreAccountError, connectWestore, disconnectWestore } from "@/lib/westore/account";
import { cabinetEnabled } from "@/lib/westore/cabinet/http";
import { getWestoreOverview } from "@/lib/westore/catalog";
import { readCityAliases } from "@/lib/westore/cityAliases";
import { WestoreError } from "@/lib/westore/client";
import { readSetupVideoView } from "@/lib/westore/setupVideo";
import { readWestoreToggles } from "@/lib/westore/toggles";
import type { WestoreOps } from "@/components/westore/westore-ui";

// Session-protected by src/proxy.ts like every /api/settings route. No response ever carries
// the Westore password or API token — only the ID number, Westore's company ID and dates.
//
// Every reply carries `ops` next to the overview: the sync's health, the owner's switches,
// what needs attention, cabinet orders waiting for a link, the places the send panel learned and
// the setup videos sent after delivery.
// All of it is read from the database — the overview's reference and product reads are the only
// calls to Westore — and `GET ?only=ops` returns just that part, for a cheap refresh.

const ATTENTION_SHOWN = 25;
const LINKABLE_SHOWN = 60;
const UNLINKED_SHOWN = 30;

type UnlinkedRow = NonNullable<WestoreOps["unlinked"]>["rows"][number];

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * One cabinet order from the sync's "unlinked" snapshot (lib/westore/sync.ts writes
 * { orders, suggestions, seen }). Read leniently and on its own, without importing the sync: a
 * row this can't read is dropped rather than shown wrong, and phones keep only four digits.
 */
function unlinkedRow(raw: unknown): (UnlinkedRow & { suggestedOrderId: string | null }) | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.westoreOrderId ?? "").trim();
  if (!/^\d{1,12}$/.test(id)) return null;
  const digits = (text(r.phoneLast4) ?? text(r.phoneDigits) ?? "").replace(/\D/g, "");
  return {
    westoreOrderId: id,
    createdAt: text(r.createdAt),
    cityName: text(r.cityName),
    statusId: num(r.statusId),
    statusLabel: text(r.statusLabel),
    codGel: num(r.codGel),
    recipient: text(r.recipient),
    phone: digits.length >= 4 ? `…${digits.slice(-4)}` : null,
    suggestion: null,
    suggestedOrderId: text(r.suggestedOrderId),
  };
}

async function readUnlinked(linkable: Map<string, number>): Promise<WestoreOps["unlinked"]> {
  const snapshot = await prisma.westoreSnapshot.findFirst({ where: { kind: "unlinked" }, orderBy: { capturedAt: "desc" } });
  if (!snapshot) return null;
  const data = (snapshot.data && typeof snapshot.data === "object" ? snapshot.data : {}) as Record<string, unknown>;
  const list: unknown[] = Array.isArray(data.orders) ? data.orders : [];
  // The sync's phone + amount matches: { westoreOrderId, orderId, … }, one per cabinet order.
  const suggested = new Map<string, string>();
  for (const pair of Array.isArray(data.suggestions) ? data.suggestions : []) {
    if (!pair || typeof pair !== "object") continue;
    const { westoreOrderId, orderId } = pair as Record<string, unknown>;
    if (typeof westoreOrderId === "string" && typeof orderId === "string") suggested.set(westoreOrderId, orderId);
  }
  const parsed = list.map(unlinkedRow).filter((row) => row !== null);
  // The snapshot is up to one sync old: drop the ones linked since.
  const claimed = new Set(
    (
      await prisma.westoreShipment.findMany({
        where: { westoreOrderId: { in: parsed.map((r) => r.westoreOrderId) } },
        select: { westoreOrderId: true },
      })
    ).map((r) => r.westoreOrderId),
  );
  const rows = parsed
    .filter((row) => !claimed.has(row.westoreOrderId))
    .sort((a, b) => Number(b.westoreOrderId) - Number(a.westoreOrderId))
    .slice(0, UNLINKED_SHOWN)
    .map(({ suggestedOrderId, ...row }) => {
      // Offered only while that order can still take a link (pending, nothing live).
      const orderId = suggested.get(row.westoreOrderId) ?? suggestedOrderId;
      const orderNumber = orderId ? linkable.get(orderId) : undefined;
      return { ...row, suggestion: orderId && orderNumber !== undefined ? { orderId, orderNumber } : null };
    });
  return { capturedAt: snapshot.capturedAt.toISOString(), rows };
}

async function readLinkableOrders(): Promise<WestoreOps["linkableOrders"]> {
  const pending = await prisma.order.findMany({
    where: { status: "pending" },
    orderBy: { createdAt: "desc" },
    take: LINKABLE_SHOWN,
    select: { id: true, orderNumber: true, customerName: true, totalGel: true },
  });
  const live = new Set(
    (
      await prisma.westoreShipment.findMany({
        where: { activeOrderId: { in: pending.map((o) => o.id) } },
        select: { activeOrderId: true },
      })
    ).map((r) => r.activeOrderId),
  );
  return pending
    .filter((o) => !live.has(o.id))
    .map((o) => ({ orderId: o.id, orderNumber: o.orderNumber, customerName: o.customerName, totalGel: Number(o.totalGel) }));
}

async function readAliases(): Promise<WestoreOps["aliases"]> {
  const aliases = await readCityAliases();
  const cityIds = [...new Set(Object.values(aliases).map((a) => a.cityId))];
  // Aliases keep only Westore's city id; past sends recorded its name (no call to Westore here).
  const named = cityIds.length
    ? await prisma.westoreShipment.findMany({
        where: { cityId: { in: cityIds }, cityName: { not: null } },
        select: { cityId: true, cityName: true },
        distinct: ["cityId"],
      })
    : [];
  const names = new Map(named.map((r) => [r.cityId, r.cityName]));
  return Object.entries(aliases)
    .map(([place, alias]) => ({
      place,
      cityId: alias.cityId,
      cityName: names.get(alias.cityId) ?? null,
      approximate: alias.approximate,
      addedAt: alias.addedAt ?? null,
    }))
    .sort((a, b) => a.place.localeCompare(b.place, "ka"));
}

async function readOps(): Promise<WestoreOps> {
  const [lastRun, lastSuccess, toggles, attention, linkable, aliases, setupVideo] = await Promise.allSettled([
    prisma.syncRun.findFirst({
      where: { syncType: "westore" },
      orderBy: { startedAt: "desc" },
      select: { status: true, startedAt: true, finishedAt: true, recordsSynced: true, errorMessage: true },
    }),
    prisma.syncRun.findFirst({
      where: { syncType: "westore", status: "success" },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true, finishedAt: true },
    }),
    readWestoreToggles(),
    prisma.westoreShipment.findMany({
      where: { OR: [{ attention: { not: null } }, { state: "unknown" }] },
      orderBy: { updatedAt: "desc" },
      take: ATTENTION_SHOWN,
      select: { id: true, orderId: true, orderNumber: true, state: true, attention: true, westoreOrderId: true, updatedAt: true },
    }),
    readLinkableOrders(),
    readAliases(),
    readSetupVideoView(),
  ]);

  // `problems` is shown to the owner, so it is worded in Georgian; the log keeps the English.
  const problems: string[] = [];
  function value<T>(result: PromiseSettledResult<T>, what: string, ka: string, fallback: T): T {
    if (result.status === "fulfilled") return result.value;
    console.error(`[westore-settings] couldn't read ${what}:`, result.reason instanceof Error ? result.reason.message : result.reason);
    problems.push(ka);
    return fallback;
  }

  const linkableOrders = value(linkable, "pending orders", "მოლოდინში მყოფი შეკვეთები", []);
  let unlinked: WestoreOps["unlinked"] = null;
  try {
    unlinked = await readUnlinked(new Map(linkableOrders.map((o) => [o.orderId, o.orderNumber])));
  } catch (err) {
    console.error("[westore-settings] couldn't read the unlinked snapshot:", err instanceof Error ? err.message : err);
    problems.push("მიუბმელი Westore-ის შეკვეთები");
  }

  const run = value(lastRun, "the last sync", "ბოლო შემოწმება", null);
  const success = value(lastSuccess, "the last successful sync", "ბოლო წარმატებული შემოწმება", null);
  return {
    health: {
      cabinetEnabled: cabinetEnabled(),
      syncScheduled: process.env.TNLU_WESTORE_SYNC === "1",
      lastRun: run
        ? {
            status: run.status,
            startedAt: run.startedAt.toISOString(),
            finishedAt: run.finishedAt?.toISOString() ?? null,
            recordsSynced: run.recordsSynced,
            errorMessage: run.errorMessage,
          }
        : null,
      lastSuccessAt: success ? (success.finishedAt ?? success.startedAt).toISOString() : null,
    },
    toggles: value(toggles, "the Westore switches", "ჩამრთველები", null),
    attention: value(attention, "shipments needing attention", "ყურადღების საჭირო ჩანაწერები", []).map((row) => ({
      shipmentId: row.id,
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      state: row.state,
      attention: row.attention,
      westoreOrderId: row.westoreOrderId,
      updatedAt: row.updatedAt.toISOString(),
    })),
    unlinked,
    linkableOrders,
    aliases: value(aliases, "learned places", "დამახსოვრებული ადგილები", []),
    setupVideo: value(setupVideo, "the setup videos", "დაყენების ვიდეოები", null),
    problems,
  };
}

export async function GET(request: NextRequest) {
  try {
    if (request.nextUrl.searchParams.get("only") === "ops") return NextResponse.json({ ops: await readOps() });
    const [overview, ops] = await Promise.all([getWestoreOverview(), readOps()]);
    return NextResponse.json({ ...overview, ops });
  } catch (err) {
    return unexpectedErrorResponse("westore-settings", err, "Couldn't load the Westore settings.");
  }
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const idnumber = typeof body.idnumber === "string" ? body.idnumber : "";
  const password = typeof body.password === "string" ? body.password : "";
  try {
    await connectWestore(idnumber, password);
    const [overview, ops] = await Promise.all([getWestoreOverview(), readOps()]);
    return NextResponse.json({ ...overview, ops });
  } catch (err) {
    if (err instanceof WestoreAccountError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof WestoreError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("westore-connect", err, "Connect failed.");
  }
}

export async function DELETE() {
  try {
    await disconnectWestore();
    const [overview, ops] = await Promise.all([getWestoreOverview(), readOps()]);
    return NextResponse.json({ ...overview, ops });
  } catch (err) {
    return unexpectedErrorResponse("westore-disconnect", err, "Disconnect failed.");
  }
}
