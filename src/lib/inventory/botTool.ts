import { prisma } from "@/lib/db";
import type { BotAction, BotTool } from "@/lib/bot/llm";
import { requireEnv } from "@/lib/meta/client";
import { MAX_IMAGES_PER_PRODUCT, type ProductWithImages } from "@/lib/inventory/images";

/**
 * The bot's photo-sending tool.
 *
 * The tool only records INTENT: its executor returns a `send_product_images` action and
 * sends nothing, so the photos go out after the reply text, on the channel's own terms
 * (Messenger attachment upload vs. an `images` array on the widget response). The
 * caller (lib/bot/reply.ts, /api/chat) turns the actions into sends.
 *
 * The `skus` schema is built per call with an enum of exactly the active products that
 * have a photo. That is what makes the tool un-hallucinatable: the model cannot name a
 * product without a photo, and the executor still re-validates because models ignore
 * enums now and then.
 */
export const SEND_PRODUCT_IMAGES = "send_product_images" as const;
export const MAX_IMAGES_PER_REPLY = 3;

/** How a sent photo is labelled in the Message row — the LLM history and the dashboard both read it. */
export const PHOTO_LABEL_PREFIX = "[photo] ";
const PHOTO_LABEL_SKU_RE = /\(sku=([^)]+)\)\s*$/;

export type SendProductImagesAction = {
  type: typeof SEND_PRODUCT_IMAGES;
  productIds: string[];
  allPhotos?: boolean;
};

export type PlannedImage = {
  productId: string;
  sku: string;
  name: string;
  imageId: string;
  width: number;
  height: number;
};

export function photoLabel(name: string, sku: string): string {
  return `${PHOTO_LABEL_PREFIX}${name} (sku=${sku})`;
}

/**
 * Photo rows are for the dashboard thread and the don't-resend rule, never for the model:
 * fed back as assistant turns, gemini-2.5-flash-lite was observed echoing the label
 * verbatim as its next reply. The tool description carries the already-sent list instead.
 */
export function isPhotoLabel(text: string | null | undefined): boolean {
  return typeof text === "string" && text.startsWith(PHOTO_LABEL_PREFIX);
}

export function isSendProductImagesAction(action: BotAction): action is SendProductImagesAction {
  return action.type === SEND_PRODUCT_IMAGES && Array.isArray((action as { productIds?: unknown }).productIds);
}

/** Skus whose photo already went out in this thread, read from the "[photo] … (sku=x)" labels. */
export async function alreadySentPhotoSkus(conversationId: string): Promise<Set<string>> {
  const rows = await prisma.message.findMany({
    where: { conversationId, senderType: "page_bot", messageText: { startsWith: PHOTO_LABEL_PREFIX } },
    orderBy: { createdTime: "desc" },
    take: 50,
    select: { messageText: true },
  });
  const skus = new Set<string>();
  for (const row of rows) {
    const match = row.messageText?.match(PHOTO_LABEL_SKU_RE);
    if (match) skus.add(match[1].toLowerCase());
  }
  return skus;
}

export function buildProductImagesTool(
  catalog: ProductWithImages[],
  opts: { alreadySentSkus: Set<string> },
): BotTool | null {
  const withPhotos = catalog.filter((product) => product.images.length > 0);
  if (withPhotos.length === 0) return null; // an empty enum is invalid JSON Schema

  const bySku = new Map(withPhotos.map((product) => [product.sku.toLowerCase(), product]));
  const alreadySent = [...opts.alreadySentSkus].filter((sku) => bySku.has(sku));

  return {
    name: SEND_PRODUCT_IMAGES,
    description:
      "Send the customer real photos of catalog products. Use it when the customer asks to see a " +
      "product or asks for photos/pictures (ფოტო, სურათი, foto, suraTi, 'photo', 'picture', 'show me'), " +
      "and when you first recommend one specific product. Only products marked 'photos: yes' in the " +
      "catalog can be sent. The photos are attached automatically right after your reply — mention " +
      "them in one short sentence and NEVER paste links or describe a URL. Max 3 products per reply. " +
      "When the customer asks for photos of a product or asks to see it, set allPhotos so they get " +
      "every photo of it; a photo you attach on your own with a first recommendation is just one. " +
      (alreadySent.length > 0
        ? `Photos of these skus were already sent earlier in this conversation and will be skipped unless allPhotos is set: ${alreadySent.join(", ")}. `
        : "") +
      "Do not resend a photo the customer already received unless they ask for it again.",
    parameters: {
      type: "object",
      properties: {
        skus: {
          type: "array",
          description: "Catalog skus to send photos of, most relevant first.",
          minItems: 1,
          maxItems: MAX_IMAGES_PER_REPLY,
          items: { type: "string", enum: withPhotos.map((product) => product.sku) },
        },
        allPhotos: {
          type: "boolean",
          description:
            "Set when the customer asks for photos of ONE product or asks to see it: sends ALL photos of " +
            "that single product, including ones already sent.",
        },
      },
      required: ["skus"],
    },
    execute: async (args) => {
      const requested = Array.isArray(args.skus) ? args.skus : [];
      const allPhotos = args.allPhotos === true;
      const sending: { sku: string; name: string }[] = [];
      const skipped: { sku: string; reason: string }[] = [];
      const seen = new Set<string>();

      for (const raw of requested) {
        const sku = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!sku || seen.has(sku)) continue;
        seen.add(sku);
        const product = bySku.get(sku);
        if (!product) {
          skipped.push({ sku, reason: "no such product with photos — use a sku marked 'photos: yes'" });
          continue;
        }
        if (!allPhotos && opts.alreadySentSkus.has(sku)) {
          skipped.push({ sku, reason: "already sent in this conversation" });
          continue;
        }
        if (sending.length >= MAX_IMAGES_PER_REPLY) {
          skipped.push({ sku, reason: `more than ${MAX_IMAGES_PER_REPLY} products requested` });
          continue;
        }
        sending.push({ sku: product.sku, name: product.name });
      }

      const productIds = sending
        .map((entry) => bySku.get(entry.sku.toLowerCase())?.id)
        .filter((id): id is string => typeof id === "string");

      return {
        content: {
          sending,
          skipped,
          instruction:
            sending.length > 0
              ? "The photos will be delivered right after your reply. Refer to them briefly (e.g. 'აი ფოტო' / 'here is a photo') and do not describe or invent a link."
              : "No photos will be sent. Answer in words and, if relevant, say a colleague can send photos.",
        },
        actions:
          productIds.length > 0
            ? [{ type: SEND_PRODUCT_IMAGES, productIds, allPhotos: allPhotos && productIds.length === 1 }]
            : [],
      };
    },
  };
}

/**
 * Turns every send_product_images action of a turn into a concrete, capped list of
 * images: the primary photo per product, or every photo of one product when allPhotos was
 * requested — the owner wants a customer who asks for photos to see all of them (30 Oct).
 * Pure, so it is easy to test.
 */
export function planImageSends(
  actions: BotAction[],
  catalog: ProductWithImages[],
  alreadySentSkus: Set<string>,
): PlannedImage[] {
  const byId = new Map(catalog.map((product) => [product.id, product]));
  const planned: PlannedImage[] = [];
  const seenProducts = new Set<string>();

  for (const action of actions) {
    if (!isSendProductImagesAction(action)) continue;
    const ids = action.productIds.filter((id): id is string => typeof id === "string");
    const allPhotos = action.allPhotos === true && ids.length === 1;
    const cap = allPhotos ? MAX_IMAGES_PER_PRODUCT : MAX_IMAGES_PER_REPLY;

    for (const productId of ids) {
      if (planned.length >= cap) return planned;
      if (seenProducts.has(productId)) continue;
      const product = byId.get(productId);
      if (!product || product.images.length === 0) continue;
      if (!allPhotos && alreadySentSkus.has(product.sku.toLowerCase())) continue;
      seenProducts.add(productId);

      const images = allPhotos ? product.images : product.images.slice(0, 1);
      for (const image of images) {
        if (planned.length >= cap) return planned;
        planned.push({
          productId: product.id,
          sku: product.sku,
          name: product.name,
          imageId: image.id,
          width: image.width,
          height: image.height,
        });
      }
    }
  }
  return planned;
}

/**
 * Wraps the sales tools so a check_stock result also says which matches have photos and
 * tells the model to call send_product_images in the SAME turn. Observed with
 * gemini-2.5-flash-lite: after check_stock it answers "I can send you a photo" and stops,
 * never making the second tool call — the hint inside the tool result is what it reads
 * right before deciding what to do next.
 */
export function withPhotoHints(tools: BotTool[], catalog: ProductWithImages[]): BotTool[] {
  const photoSkus = new Set(catalog.filter((p) => p.images.length > 0).map((p) => p.sku.toLowerCase()));
  if (photoSkus.size === 0) return tools;

  return tools.map((tool) => {
    if (tool.name !== "check_stock") return tool;
    return {
      ...tool,
      execute: async (args) => {
        const result = await tool.execute(args);
        const content = result.content as { matches?: { sku?: unknown }[] } | null;
        if (!content || typeof content !== "object" || !Array.isArray(content.matches)) return result;
        const matches = content.matches.map((match) => ({
          ...match,
          hasPhotos: typeof match.sku === "string" && photoSkus.has(match.sku.toLowerCase()),
        }));
        const withPhotos = matches.filter((m) => m.hasPhotos).map((m) => String(m.sku));
        return {
          ...result,
          content: {
            ...content,
            matches,
            ...(withPhotos.length > 0
              ? {
                  photoInstruction:
                    `Photos exist for: ${withPhotos.join(", ")}. If the customer asked to see the product, or you ` +
                    "are about to offer or promise a photo, call send_product_images with those skus NOW, in this " +
                    "same turn — saying 'here is a photo' without calling it sends nothing.",
                }
              : {}),
          },
        };
      },
    };
  });
}

const PHOTO_INTENT_RE = /ფოტო|სურათ|photo|picture|\bpics?\b|\bfoto|surat/i;

export function hasPhotoIntent(text: string): boolean {
  return PHOTO_INTENT_RE.test(text);
}

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

/**
 * The longest the photo-intent helper may take. It runs between the model and the send, inside the
 * turn's lease (120 s from the claim, the model's own deadline already cut to 90 s), and its request had
 * no deadline: a provider that accepted the connection and never answered held the turn until the runtime
 * gave up five minutes later. The lease had expired under it by then, the customer's next message started a
 * second turn, and the first one finally sent its reply on top of the second's. Eight seconds keeps the
 * worst case (model 90 s, this, the pre-send thread read 2.75 s, the send) near 102 s of the 120. The catch
 * below already logs and returns no photos, which leaves the customer where they were without the
 * photo. BOT_PHOTO_INTENT_TIMEOUT_MS changes it without a deploy (the unit test shortens it).
 */
export const PHOTO_INTENT_TIMEOUT_MS = 8_000;

function photoIntentTimeoutMs(): number {
  const value = Number(process.env.BOT_PHOTO_INTENT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : PHOTO_INTENT_TIMEOUT_MS;
}

/**
 * Safety net for the case the model promises a photo in words but never called the tool:
 * one small JSON-mode call decides which catalog photos (if any) match what was said.
 * Runs only when the customer message or the reply mentions photos and the turn produced
 * no send_product_images action. Never throws — worst case is the status quo (a promised
 * photo that does not arrive, which a human would then send).
 */
export async function inferPhotoSkus(args: {
  customerMessage: string;
  replyText: string;
  catalog: ProductWithImages[];
  alreadySentSkus: Set<string>;
}): Promise<string[]> {
  const candidates = args.catalog.filter((p) => p.images.length > 0);
  if (candidates.length === 0) return [];
  if (!hasPhotoIntent(args.customerMessage) && !hasPhotoIntent(args.replyText)) return [];

  try {
    const response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${requireEnv("OPENROUTER_API_KEY")}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(photoIntentTimeoutMs()),
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash-lite",
        temperature: 0,
        max_tokens: 200,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You attach product photos to a customer-chat reply. Given the customer's message, the assistant's " +
              "reply, and the products that have photos, decide which products' photos should be attached to this " +
              "reply. Attach a photo when the customer asked to see a product or the reply offers/promises/mentions " +
              "sending one, for the product(s) being discussed. Never attach photos of products marked alreadySent " +
              "unless the customer explicitly asked for more photos. Answer with JSON only: {\"skus\": [..]} using " +
              "only skus from the list; use an empty list when no photo should be attached.",
          },
          {
            role: "user",
            content: JSON.stringify({
              customerMessage: args.customerMessage,
              assistantReply: args.replyText,
              products: candidates.map((p) => ({
                sku: p.sku,
                name: p.name,
                nameKa: p.nameKa,
                alreadySent: args.alreadySentSkus.has(p.sku.toLowerCase()),
              })),
            }),
          },
        ],
      }),
    });
    const json = (await response.json().catch(() => null)) as
      | { choices?: { message?: { content?: string | null } }[]; error?: { message?: string } }
      | null;
    const raw = json?.choices?.[0]?.message?.content?.trim();
    if (!response.ok || !raw) return [];
    const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")) as { skus?: unknown };
    const valid = new Set(candidates.map((p) => p.sku.toLowerCase()));
    const skus: string[] = [];
    for (const item of Array.isArray(parsed.skus) ? parsed.skus : []) {
      const sku = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (sku && valid.has(sku) && !skus.includes(sku)) skus.push(sku);
    }
    return skus.slice(0, MAX_IMAGES_PER_REPLY);
  } catch (err) {
    console.error("[bot] photo intent fallback failed:", err instanceof Error ? err.message : String(err));
    return [];
  }
}

/**
 * The actions a reply turn should dispatch: the model's own send_product_images actions
 * when it made any, otherwise whatever the photo-intent fallback infers from the text.
 */
export async function resolvePhotoActions(args: {
  actions: BotAction[];
  customerMessage: string;
  replyText: string;
  catalog: ProductWithImages[];
  alreadySentSkus: Set<string>;
}): Promise<BotAction[]> {
  if (args.actions.some(isSendProductImagesAction)) return args.actions;
  const skus = await inferPhotoSkus(args);
  if (skus.length === 0) return args.actions;
  const bySku = new Map(args.catalog.map((p) => [p.sku.toLowerCase(), p.id]));
  const productIds = skus.map((sku) => bySku.get(sku)).filter((id): id is string => typeof id === "string");
  if (productIds.length === 0) return args.actions;
  console.info(`[bot] photo fallback attached ${skus.join(", ")}`);
  return [...args.actions, { type: SEND_PRODUCT_IMAGES, productIds, inferred: true }];
}
