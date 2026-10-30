-- CreateTable
CREATE TABLE "westore_shipment" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" INTEGER NOT NULL,
    "activeOrderId" TEXT,
    "state" TEXT NOT NULL,
    "phase" TEXT,
    "holder" TEXT,
    "source" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "idempotencyKey" TEXT,
    "westoreOrderId" TEXT,
    "westoreStatusId" INTEGER,
    "westoreStatus" TEXT,
    "westoreStatusAt" TIMESTAMP(3),
    "returning" BOOLEAN NOT NULL DEFAULT false,
    "trackingNumber" TEXT,
    "deliveryTariffGel" DECIMAL(12,2),
    "phone" TEXT NOT NULL,
    "codGel" DECIMAL(12,2) NOT NULL,
    "cashEnabled" BOOLEAN NOT NULL DEFAULT true,
    "cityId" TEXT,
    "cityName" TEXT,
    "shippingType" TEXT,
    "payload" JSONB,
    "cartAdded" JSONB,
    "outcomeMessage" TEXT,
    "failReason" TEXT,
    "attention" TEXT,
    "resolveAttempts" INTEGER NOT NULL DEFAULT 0,
    "sendStartedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "tnluStatusApplied" TEXT,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "westore_shipment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "westore_shipment_event" (
    "id" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind" TEXT NOT NULL,
    "fromValue" TEXT,
    "toValue" TEXT,
    "actor" TEXT NOT NULL,
    "detail" JSONB,

    CONSTRAINT "westore_shipment_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "westore_snapshot" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "data" JSONB NOT NULL,

    CONSTRAINT "westore_snapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "westore_shipment_activeOrderId_key" ON "westore_shipment"("activeOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "westore_shipment_idempotencyKey_key" ON "westore_shipment"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "westore_shipment_westoreOrderId_key" ON "westore_shipment"("westoreOrderId");

-- CreateIndex
CREATE INDEX "westore_shipment_orderId_idx" ON "westore_shipment"("orderId");

-- CreateIndex
CREATE INDEX "westore_shipment_state_idx" ON "westore_shipment"("state");

-- CreateIndex
CREATE INDEX "westore_shipment_phone_idx" ON "westore_shipment"("phone");

-- CreateIndex
CREATE INDEX "westore_shipment_event_shipmentId_at_idx" ON "westore_shipment_event"("shipmentId", "at");

-- CreateIndex
CREATE INDEX "westore_snapshot_kind_capturedAt_idx" ON "westore_snapshot"("kind", "capturedAt");

-- AddForeignKey
ALTER TABLE "westore_shipment_event" ADD CONSTRAINT "westore_shipment_event_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "westore_shipment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry over the sends recorded by the first, API-based version (app_setting.westore_sent_orders),
-- so nothing it covered becomes sendable again. An entry the owner later linked to a Westore
-- order by hand (outcome "accepted" + westoreOrderId) is a live, sent shipment; anything else is
-- "unknown" and waits for the owner. A no-op where the key does not exist (fresh databases).
-- Timestamps: Prisma's DateTime columns are TIMESTAMP(3) holding UTC.
INSERT INTO "westore_shipment" (
  "id", "orderId", "orderNumber", "activeOrderId", "state", "source", "generation", "westoreOrderId",
  "phone", "codGel", "cashEnabled", "cityId", "shippingType", "payload", "outcomeMessage",
  "attention", "sendStartedAt", "actor", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  o."id",
  o."orderNumber",
  o."id",
  CASE WHEN e.value->>'outcome' = 'accepted' AND nullif(e.value->>'westoreOrderId', '') IS NOT NULL
       THEN 'sent' ELSE 'unknown' END,
  'legacy-api',
  1,
  nullif(e.value->>'westoreOrderId', ''),
  right(regexp_replace(coalesce(e.value #>> '{payload,phone}', o."customerPhone", ''), '\D', '', 'g'), 9),
  coalesce(nullif(e.value #>> '{payload,amount}', '')::numeric, o."totalGel"),
  true,
  e.value #>> '{payload,city}',
  coalesce(e.value #>> '{payload,shippingType}', '1'),
  e.value -> 'payload',
  left(coalesce(e.value->>'message', ''), 500),
  CASE WHEN e.value->>'outcome' = 'accepted' AND nullif(e.value->>'westoreOrderId', '') IS NOT NULL
       THEN NULL ELSE 'needs_owner' END,
  ((e.value->>'sentAt')::timestamptz AT TIME ZONE 'UTC'),
  'migration',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "app_setting" s
CROSS JOIN LATERAL jsonb_each(s."value") AS e("key", "value")
JOIN "customer_order" o ON o."id" = e."key"
WHERE s."key" = 'westore_sent_orders';

INSERT INTO "westore_shipment_event" ("id", "shipmentId", "at", "kind", "toValue", "actor", "detail")
SELECT gen_random_uuid()::text, w."id", CURRENT_TIMESTAMP, 'state', w."state", 'migration',
  jsonb_build_object('note', 'Carried over from app_setting westore_sent_orders (first, API-based sender).')
FROM "westore_shipment" w
WHERE w."source" = 'legacy-api';
