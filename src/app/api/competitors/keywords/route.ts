import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";

const Body = z.object({ term: z.string().trim().min(2).max(60) });

/** Adds a search term; the next scan runs it first (never-run terms go to the front of the queue). */
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Enter a search term of 2-60 characters." }, { status: 400 });
  const existing = await prisma.competitorKeyword.findUnique({ where: { term: parsed.data.term } });
  if (existing) return NextResponse.json({ error: "That term is already on the list." }, { status: 409 });
  const keyword = await prisma.competitorKeyword.create({ data: { term: parsed.data.term, source: "manual" } });
  return NextResponse.json({ ok: true, keyword });
}
