import { config } from "dotenv";

// Static imports are hoisted and evaluated before any other top-level code in
// this file — so a `server.ts` imported here statically would initialize its
// Prisma client (which reads process.env.DATABASE_URL at import time) before
// this config() call ever ran, regardless of source order. A dynamic import
// is a runtime expression, not hoisted, so it genuinely runs after config().
config({ path: new URL("../../.env", import.meta.url).pathname });

import("./server.js").catch((err) => {
  console.error(err);
  process.exit(1);
});
