# TNLU Security — Local Control Panel

A local Next.js app for running TNLU Security from one place: Facebook Page + ad account
analytics, leads, Messenger conversations, and (in later milestones) ads management and a
chatbot, all backed by a local Postgres database in Docker.

## Quick start

```bash
docker compose up -d          # starts Postgres on localhost:5434
npm install
npm run db:migrate            # applies the Prisma schema (already applied once during setup)
npm run dev                   # http://127.0.0.1:3000
```

Log in with the username in `.env` (`ADMIN_USERNAME`, default `admin`) and the password you
were given when this project was set up — the hash lives in `.env.local`, not `.env` (see
below for why).

## Current status

This is a fresh scaffold: the database schema, auth, and dashboard shell (Overview, Campaigns,
Leads, Conversations, Settings) are built and show honest "not connected yet" states. **No
Facebook/Meta data has been synced yet** — that requires completing the manual setup below,
then building the read-sync modules (Milestone 5 in the project plan).

## Manual setup steps (do these yourself — not automatable on your account)

1. Go to **developers.facebook.com/apps** → Create App → Business type → name it (e.g. "TNLU
   Security Dashboard") → associate it with the **TNLUSecurity** business portfolio
   (business ID `468673442651984`) → add the **Marketing API** product. Note the App ID and
   App Secret from Settings → Basic.
2. Go to **business.facebook.com** → TNLUSecurity → Business Settings → Users → System Users →
   Add a System User (Admin role, e.g. `tnlu-dashboard-sync`).
3. Assign assets to that System User: the TNLU Security Page, and **both** ad accounts —
   `act_571239905341637` (dedicated TNLU account — grant **MANAGE**-level access, needed once
   ads-write is built) and `act_995337865380471` (shared account — read/**ANALYZE** access is
   enough; writes are restricted to the dedicated account only). Also assign the App from
   step 1 to this System User.
4. Generate a token: System User → Generate New Token → select the app → scopes: `ads_read`
   (or `ads_management` once ads-write is being used), `read_insights`, `leads_retrieval`,
   `pages_read_engagement`, `pages_show_list`, `pages_messaging`, `business_management`. Choose
   "Never expire" if offered. Copy it immediately — it's shown once.
5. Before relying on leads/conversations data, verify the token actually works for those scopes
   (Graph API Explorer or curl) — `leads_retrieval` and `pages_messaging` are Advanced-Access
   features that usually work for a Development-Mode app's own business assets, but confirm
   rather than assume:
   - `GET /104913285172189?fields=name,followers_count`
   - `GET /104913285172189/leadgen_forms?fields=id,name`
   - `GET /104913285172189/conversations?fields=participants,updated_time`
6. Fill in `.env` (copy from `.env.example`): `META_APP_ID`, `META_APP_SECRET`,
   `META_SYSTEM_USER_TOKEN`, plus the already-filled `META_PAGE_ID`, `META_BUSINESS_ID`,
   `META_AD_ACCOUNT_IDS`, `META_GRAPH_API_VERSION`.
7. Use the **Connection test** button on the Settings page to confirm it's wired up correctly
   before the sync modules are built.

## Why `.env` *and* `.env.local`, and why the hash has backslashes

`ADMIN_PASSWORD_HASH` is a bcrypt hash, which always contains literal `$` characters (e.g.
`$2b$10$...`). **Both** `docker compose` (for any file literally named `.env`) **and**
Next.js's own env loader (`@next/env`, which supports `$VAR`/`${VAR}` expansion so you can
reference one env var from another) try to expand those `$` sequences as variable references —
confirmed empirically: an unescaped hash gets silently mangled into garbage and login fails
with no error in the server log, just a generic "Invalid username or password."

Two mitigations, both needed:
1. The hash lives in **`.env.local`**, not `.env` — Next.js loads and merges both, but Docker
   Compose only ever scans a file literally named `.env`, so this alone stops Compose from
   touching it.
2. Inside `.env.local`, every `$` in the hash is escaped as `\$` — this is what stops Next's
   own loader from expanding it. `.env.local` currently reads:
   `ADMIN_PASSWORD_HASH=\$2b\$10\$f0nFPlqG1E...` (backslash before every `$`).

If you ever regenerate the password, **you must re-escape every `$` as `\$`** in the hash
before saving it to `.env.local`, or login will break again silently:

```bash
# 1. Generate the hash
node -e "console.log(require('bcryptjs').hashSync('your-new-password', 10))"
# 2. Before pasting it into .env.local, replace every $ with \$
```

## Architecture

- **Next.js 16 (App Router) + TypeScript + Tailwind**, one codebase, running on the host via
  `npm run dev`/`npm run start` (both bound to `127.0.0.1` — never exposed beyond localhost).
- **Postgres 17, in Docker only** (`docker-compose.yml`), port 5434 (5432/5433 are used by
  other local projects).
- **Prisma 7** ORM, with the `@prisma/adapter-pg` driver adapter (Prisma 7 requires an explicit
  adapter at runtime — see `src/lib/db.ts`).
- **Auth**: single-admin login (bcrypt + signed JWT session cookie), no roles/multi-user.
- Full architecture, schema rationale, and build order: see the approved plan this project was
  built from, and the milestones below.

## Sales & stock

The bot does not just describe products — it sells them. When a customer commits in a
Messenger thread or the website widget, the order is written to the database and the stock
it consumes is decremented in the same transaction.

**How a sale happens**

1. The active catalog (name, price, in stock / out of stock) is injected into the bot's
   system prompt, so it quotes real prices and cannot invent a product. Cost and margin are
   never included — that prompt goes to an external LLM.
2. The bot has three tools: `check_stock` (search the catalog with live counts),
   `record_order` (book the sale and move stock), `cancel_order` (put the units back).
3. `record_order` only fires on an explicit customer commitment plus at least two of
   name / phone / address — the same test `scripts/analyze-conversations.ts` applies to the
   business's own 2,374 analysed conversations. The bot *asking* whether someone wants to
   order is never treated as evidence.
4. Every call re-states the complete basket. Calling it twice in one conversation updates
   the same open order and moves stock by the difference, so "yes" followed by "yes, I
   confirm" cannot book two cameras.
5. If the model confirms a sale in words but fails to call the tool — observed live on
   `google/gemini-2.5-flash-lite` — a second narrow classification pass catches it and books
   the order anyway (`src/lib/sales/commitmentCheck.ts`). Set the `bot_sale_safety_net`
   app_setting to `false` to switch that off.

**Tables** — `product` (catalog, `stockQty` running total), `customer_order` +
`order_item` (the sale), `stock_movement` (append-only ledger: every change with its
reason, actor and resulting balance). `SUM(stock_movement.delta)` per product always equals
`product.stockQty`; the verification script checks this.

**Stock is only ever changed through `src/lib/sales/stock.ts`** (`applyStockDelta` /
`setStockCount`), inside a transaction, so no number can move without a ledger row saying
why. Writing `product.stockQty` directly is a bug.

Stock is allowed to go negative — for a cash-on-delivery business still entering its real
counts, a visible backorder (shown in red on **Orders**) beats a bot turning away a paying
customer. The bot is separately told never to *offer* something at zero stock.

**Commands**

```bash
npm run seed:products    # load the catalog (prices from real quoted-price data); never resets counts
npm run verify:sales     # end-to-end: drives a real Georgian conversation through /api/chat
                         # and checks the order, the stock and the ledger. Needs the app running.
```

`verify:sales` checks both directions: an enquiry must book nothing, and a commitment must
book exactly one order with the stock decremented. It restores the bot flag, the stock count
and removes its test data afterwards.

**Model requirement**: `OPENROUTER_MODEL` must support tool calling. `google/gemini-2.5-flash-lite`
works but drops tool calls often enough that the safety net matters; `google/gemini-2.5-flash`
is markedly more reliable if the extra cost is acceptable.

Enter real stock counts on the **Orders** page — nothing is guessed, and until a count is
entered the bot treats that product as out of stock.

## Build order

- ✅ **M1–M3**: scaffold, full Prisma schema + migration, auth, dashboard shell with honest
  empty states (this is where the project currently stands).
- **M4**: `lib/meta/client.ts` (Graph API client) + pre-flight verification calls, once you've
  completed the manual setup above.
- **M5**: read-sync modules (page/ads/leads/conversations) + `scripts/sync-once.ts` made real.
- **M6**: scheduler (`instrumentation.ts`) + dashboard pages wired to real synced data.
- **M7**: ads write-service layer, restricted to the dedicated TNLU ad account, behind a
  confirmation step and a full write-audit log (`ADS_WRITE_ENABLED` stays `false` until this
  is verified).
- **M8**: Messenger bot (polling-based suggested replies first; off by default).
- **M9**: MCP server (`mcp-server/`) exposing ads-management tools, calling the same service
  layer as the dashboard.
- **M10**: polish + full end-to-end verification.
