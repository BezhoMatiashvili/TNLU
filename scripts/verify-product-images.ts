import "dotenv/config";

import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db";
import { listActiveProductsWithImages, type ProductWithImages } from "../src/lib/inventory/images";
import {
  alreadySentPhotoSkus,
  buildProductImagesTool,
  isPhotoLabel,
  isSendProductImagesAction,
  photoLabel,
  planImageSends,
  SEND_PRODUCT_IMAGES,
} from "../src/lib/inventory/botTool";
import { replyToWebsiteMessage } from "../src/lib/bot/reply";

/**
 * Verifies the bot's product-photo path WITHOUT enabling the bot: bot_enabled_global is
 * never written (flipping it would arm the 60s poller against real Messenger threads).
 * The live turn goes through replyToWebsiteMessage, which does not check the flag and
 * sends nothing to Meta. Costs one or two OpenRouter calls. Cleans up its own
 * conversation. Requires at least one active, IN STOCK product with a photo — the bot's
 * photo catalog excludes anything at zero stock, since it must not illustrate a product
 * it is required to refuse (see listActiveProductsWithImages).
 */

let failures = 0;
function check(name: string, ok: boolean, detail?: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

function fakeCatalog(): ProductWithImages[] {
  return Array.from({ length: 5 }, (_, i) => ({
    id: `p${i}`,
    sku: `sku-${i}`,
    name: `Product ${i}`,
    nameKa: null,
    images: ["a", "b", "c", "d", "e"].map((s) => ({ id: `i${i}${s}`, width: 4, height: 3 })),
  }));
}

async function main() {
  const flagBefore = (await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } }))?.value;
  const catalog = await listActiveProductsWithImages();
  check("an active product with photos exists", catalog.length > 0, `${catalog.length} with photos`);
  if (catalog.length === 0) return;

  // --- pure planning rules -------------------------------------------------
  const fake = fakeCatalog();
  const five = planImageSends([{ type: SEND_PRODUCT_IMAGES, productIds: fake.map((p) => p.id) }], fake, new Set());
  check("caps at 3 products, primary photo each", five.length === 3 && five.every((p, i) => p.imageId === `i${i}a`));
  const all = planImageSends([{ type: SEND_PRODUCT_IMAGES, productIds: ["p0"], allPhotos: true }], fake, new Set());
  check("allPhotos sends EVERY photo of ONE product", all.length === 5 && all.every((p) => p.productId === "p0"));
  const skip = planImageSends([{ type: SEND_PRODUCT_IMAGES, productIds: ["p0", "p1"] }], fake, new Set(["sku-0"]));
  check("already-sent sku is skipped", skip.length === 1 && skip[0].sku === "sku-1");
  check("other actions are ignored", planImageSends([{ type: "record_order" }], fake, new Set()).length === 0);

  // --- tool schema + executor ------------------------------------------------
  const tool = buildProductImagesTool(catalog, { alreadySentSkus: new Set() });
  check("tool is built when photos exist", tool !== null);
  check("no tool when nothing has photos", buildProductImagesTool([], { alreadySentSkus: new Set() }) === null);
  if (!tool) return;
  const schema = tool.parameters as { properties: { skus: { items: { enum: string[] } } } };
  const enumSkus = schema.properties.skus.items.enum;
  check(
    "sku enum = exactly the products with photos",
    enumSkus.length === catalog.length && catalog.every((p) => enumSkus.includes(p.sku)),
    enumSkus.join(","),
  );
  const first = catalog[0];
  const exec = await tool.execute({ skus: [first.sku, "no-such-sku", first.sku.toUpperCase()] });
  const execContent = exec.content as { sending: unknown[]; skipped: unknown[] };
  check(
    "executor dedupes, rejects unknown skus, returns one action",
    exec.actions?.length === 1 && execContent.sending.length === 1 && execContent.skipped.length === 1,
    JSON.stringify(exec.content),
  );
  const toolAfterSend = buildProductImagesTool(catalog, { alreadySentSkus: new Set([first.sku.toLowerCase()]) })!;
  const again = await toolAfterSend.execute({ skus: [first.sku] });
  check("already-sent sku yields no action", (again.actions ?? []).length === 0);
  const more = await toolAfterSend.execute({ skus: [first.sku], allPhotos: true });
  check("allPhotos overrides already-sent", more.actions?.length === 1 && more.actions[0].allPhotos === true);

  // --- DB label round trip + live LLM turn (website channel) --------------
  const sessionId = randomUUID();
  const conversationId = `web:verify-${sessionId}`;
  await prisma.conversation.create({
    data: {
      conversationId,
      pageId: process.env.META_PAGE_ID ?? "website",
      platform: "website",
      participantPsid: sessionId,
      updatedTime: new Date(),
      botEnabled: true,
      rawJson: {},
    },
  });
  try {
    await prisma.message.create({
      data: {
        messageId: randomUUID(),
        conversationId,
        senderType: "page_bot",
        messageText: photoLabel(first.name, first.sku),
        createdTime: new Date(),
        rawJson: {},
      },
    });
    const sent = await alreadySentPhotoSkus(conversationId);
    check("alreadySentPhotoSkus reads the [photo] label back", sent.has(first.sku.toLowerCase()));
    check("photo labels are recognised (kept out of the LLM history)", isPhotoLabel(photoLabel(first.name, first.sku)) && !isPhotoLabel("hello"));
    await prisma.message.deleteMany({ where: { conversationId } });

    const target = catalog.find((p) => p.sku === "test-4g-solar-camera-verify") ?? first;
    const product = await prisma.product.findUniqueOrThrow({ where: { id: target.id }, select: { salePriceGel: true } });
    const question = `მაინტერესებს ${target.nameKa ?? target.name}, ფოტო გაქვთ? რა ღირს?`;
    console.log(`\ncustomer: ${question}`);
    const { text, actions } = await replyToWebsiteMessage(conversationId, [], question);
    console.log(`bot: ${text}\nactions: ${JSON.stringify(actions)}\n`);
    const imageActions = actions.filter(isSendProductImagesAction);
    check("the model called send_product_images", imageActions.length > 0);
    check("…for the product asked about", imageActions.some((a) => a.productIds.includes(target.id)));
    const priceText = String(Number(product.salePriceGel));
    check("reply quotes the catalog price", text.includes(priceText), `expected ${priceText} GEL in the reply`);
    check("reply contains no URL", !/https?:\/\//i.test(text));
    const planned = planImageSends(actions, catalog, new Set());
    check("dispatch plan = the product's primary photo", planned.length >= 1 && planned[0].imageId === target.images[0].id);
  } finally {
    await prisma.message.deleteMany({ where: { conversationId } });
    const orders = await prisma.order.count({ where: { conversationId } });
    if (orders > 0) console.log(`NOTE: ${orders} order(s) were booked for the test conversation — inspect /orders`);
    await prisma.conversation.delete({ where: { conversationId } });
  }

  const flagAfter = (await prisma.appSetting.findUnique({ where: { key: "bot_enabled_global" } }))?.value;
  check("bot_enabled_global untouched", flagAfter === flagBefore && flagAfter !== true, `still ${JSON.stringify(flagAfter ?? null)}`);
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
