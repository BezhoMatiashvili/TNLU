import "dotenv/config";
import { prisma } from "../src/lib/db";
import { buildWestoreOrder, sendOrderToWestore, type SendOptions } from "../src/lib/westore/orders";

/**
 * Sends one pending TNLU order to Westore as a delivery order — the manual step until /orders gets
 * a button. Without --confirm it only prints what would be sent.
 *
 * Usage (on the server, in the app directory):
 *   npx tsx scripts/westore-send-order.ts 151 --city 93 [--address "..."] [--comment "..."] \
 *     [--omit sd-64gb] [--shipping-type 1] [--confirm]
 */
function parseArgs(argv: string[]) {
  const orderNumber = Number(argv[0]);
  const flags = new Map<string, string>();
  let confirm = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--confirm") confirm = true;
    else if (arg.startsWith("--")) flags.set(arg.slice(2), argv[++i] ?? "");
  }
  if (!Number.isInteger(orderNumber) || !flags.get("city")) {
    throw new Error("Usage: westore-send-order.ts <orderNumber> --city <westoreCityId> [--confirm]");
  }
  const options: SendOptions = {
    cityId: flags.get("city")!,
    address: flags.get("address"),
    comment: flags.get("comment"),
    shippingType: flags.get("shipping-type"),
    omitSkus: flags.get("omit")?.split(",").map((s) => s.trim()).filter(Boolean),
  };
  return { orderNumber, options, confirm };
}

async function main() {
  const { orderNumber, options, confirm } = parseArgs(process.argv.slice(2));
  if (!confirm) {
    const { payload, cityName } = await buildWestoreOrder(orderNumber, options);
    console.log(JSON.stringify({ dryRun: true, cityName, payload }, null, 2));
    return;
  }
  const record = await sendOrderToWestore(orderNumber, options);
  console.log(JSON.stringify({ outcome: record.outcome, message: record.message, sentAt: record.sentAt }, null, 2));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
