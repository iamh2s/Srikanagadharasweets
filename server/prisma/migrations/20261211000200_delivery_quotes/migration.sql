-- Delivery quotes (docs/delivery-quotes-spec.md, R16). One transaction: a failure leaves only the failed
-- _prisma_migrations row and no partial schema (auditor R15-5), so the spec's §12 repair line clears it in one step.
BEGIN;

-- §1: only a FIXED zone stores a charge, so an R15 build reads QUOTE and CLOSED zones as closed.
ALTER TABLE "DeliveryZone" ADD COLUMN "mode" VARCHAR(8);
UPDATE "DeliveryZone" SET "mode" = CASE WHEN "chargePaise" IS NULL THEN 'CLOSED' ELSE 'FIXED' END;
ALTER TABLE "DeliveryZone"
    ALTER COLUMN "mode" SET NOT NULL,
    ADD CONSTRAINT "DeliveryZone_known_mode" CHECK ("mode" IN ('FIXED', 'QUOTE', 'CLOSED')),
    ADD CONSTRAINT "DeliveryZone_fixed_has_charge" CHECK (("mode" = 'FIXED') = ("chargePaise" IS NOT NULL));

-- quoteState is null on FIXED orders; an order that ended carries the reason its buyer reads (§5).
ALTER TABLE "CommerceOrder"
    ADD COLUMN "quoteState" VARCHAR(16),
    ADD COLUMN "quoteVersion" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "quoteEndReason" VARCHAR(24),
    ADD COLUMN "dispatchedAt" TIMESTAMPTZ(3),
    ADD COLUMN "courierName" VARCHAR(60),
    ADD COLUMN "trackingNumber" VARCHAR(60),
    ADD CONSTRAINT "CommerceOrder_quote_state" CHECK ("quoteState" IS NULL
        OR "quoteState" IN ('AWAITING_QUOTE', 'QUOTED', 'EXPIRED', 'CANCELLED')),
    ADD CONSTRAINT "CommerceOrder_quote_end_reason" CHECK (CASE
        WHEN "quoteState" = 'EXPIRED' THEN "quoteEndReason" IS NOT NULL AND "quoteEndReason" IN ('LINK_EXPIRED', 'NOT_CONFIRMED')
        WHEN "quoteState" = 'CANCELLED' THEN "quoteEndReason" IS NOT NULL AND "quoteEndReason" IN ('NOT_DELIVERABLE', 'CUSTOMER_CANCELLED')
        ELSE "quoteEndReason" IS NULL END),
    ADD CONSTRAINT "CommerceOrder_quote_version_range" CHECK ("quoteVersion" BETWEEN 0 AND 20),
    ADD CONSTRAINT "CommerceOrder_awaiting_quote_has_no_delivery" CHECK ("quoteState" IS DISTINCT FROM 'AWAITING_QUOTE' OR "deliveryPaise" = 0),
    ADD CONSTRAINT "CommerceOrder_dispatched_when_paid" CHECK ("dispatchedAt" IS NULL OR "paymentState" = 'PAID');

CREATE INDEX "CommerceOrder_quoteState_heldUntil_idx" ON "CommerceOrder"("quoteState", "heldUntil");

CREATE TABLE "DeliveryQuote" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "intentHash" CHAR(64) NOT NULL,
    "deliveryPaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "sendKind" VARCHAR(8) NOT NULL,
    "sendAt" TIMESTAMPTZ(3) NOT NULL,
    "referenceId" VARCHAR(40) NOT NULL,
    "linkId" VARCHAR(80),
    "shortUrl" VARCHAR(255),
    "expireBy" TIMESTAMPTZ(3) NOT NULL,
    "state" VARCHAR(12) NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3),
    "leaseToken" UUID,
    "lastCheckedAt" TIMESTAMPTZ(3),
    "notifyCount" INTEGER NOT NULL DEFAULT 0,
    "notifiedAt" TIMESTAMPTZ(3),
    "createdBy" VARCHAR(128) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryQuote_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DeliveryQuote_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DeliveryQuote_version_range" CHECK ("version" BETWEEN 1 AND 20),
    CONSTRAINT "DeliveryQuote_amounts" CHECK ("totalPaise" > 0 AND "deliveryPaise" BETWEEN 0 AND 500000),
    CONSTRAINT "DeliveryQuote_send_kind" CHECK ("sendKind" IN ('SOON', 'DATE')),
    CONSTRAINT "DeliveryQuote_state" CHECK ("state" IN ('CREATING', 'CANCELLING', 'ACTIVE', 'CANCELLED', 'EXPIRED', 'PAID', 'FAILED')),
    -- Every row past CREATING that isn't FAILED had a live link; a CREATING row always holds a lease.
    CONSTRAINT "DeliveryQuote_link_when_live" CHECK ("state" IN ('CREATING', 'FAILED') OR ("linkId" IS NOT NULL AND "shortUrl" IS NOT NULL)),
    CONSTRAINT "DeliveryQuote_creating_has_lease" CHECK ("state" <> 'CREATING' OR ("leaseUntil" IS NOT NULL AND "leaseToken" IS NOT NULL)),
    CONSTRAINT "DeliveryQuote_notify_count_range" CHECK ("notifyCount" BETWEEN 0 AND 3)
);

CREATE UNIQUE INDEX "DeliveryQuote_orderId_version_key" ON "DeliveryQuote"("orderId", "version");
CREATE UNIQUE INDEX "DeliveryQuote_idempotencyKey_key" ON "DeliveryQuote"("idempotencyKey");
CREATE UNIQUE INDEX "DeliveryQuote_referenceId_key" ON "DeliveryQuote"("referenceId");
CREATE UNIQUE INDEX "DeliveryQuote_linkId_key" ON "DeliveryQuote"("linkId");
-- M2: two indexes, not one over three states, because uniqueness is checked row by row: B closes the old row
-- (CANCELLING to CANCELLED) before the new one becomes ACTIVE.
CREATE UNIQUE INDEX "DeliveryQuote_one_creating" ON "DeliveryQuote"("orderId") WHERE "state" = 'CREATING';
CREATE UNIQUE INDEX "DeliveryQuote_one_open" ON "DeliveryQuote"("orderId") WHERE "state" IN ('CANCELLING', 'ACTIVE');
CREATE INDEX "DeliveryQuote_state_lastCheckedAt_idx" ON "DeliveryQuote"("state", "lastCheckedAt");

-- Every captured payment id we learn of (H1). Insert-only, except one guarded UNVERIFIED -> final reason update.
CREATE TABLE "CommerceCapture" (
    "providerPaymentId" VARCHAR(80) NOT NULL,
    "orderId" UUID NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "providerCreatedAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" VARCHAR(20) NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommerceCapture_pkey" PRIMARY KEY ("providerPaymentId"),
    CONSTRAINT "CommerceCapture_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CommerceCapture_amount" CHECK ("amountPaise" > 0),
    CONSTRAINT "CommerceCapture_reason" CHECK ("reason" IN ('APPLIED', 'DUPLICATE_CAPTURE', 'QUOTE_SUPERSEDED', 'MULTIPLE_CAPTURES', 'UNVERIFIED'))
);

CREATE INDEX "CommerceCapture_orderId_idx" ON "CommerceCapture"("orderId");
CREATE INDEX "CommerceCapture_reason_recordedAt_idx" ON "CommerceCapture"("reason", "recordedAt");

-- §7: the quote-order messages share R8's outbox, one row per order and channel. An R15 build reads WHATSAPP rows only.
ALTER TABLE "CommerceNotification" DROP CONSTRAINT "CommerceNotification_channel";
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_channel" CHECK (
    "channel" IN ('WHATSAPP', 'WA_DISPATCH', 'WA_CLOSED', 'WA_SHOP_NEW') OR "channel" ~ '^WA_QUOTE_([1-9]|1[0-9]|20)$');

-- A refund of an extra capture names that payment. Refunds now reference the order rather than its CommercePayment
-- row: a quote order whose only capture was superseded has no such row, yet its capture must be refundable.
ALTER TABLE "CommerceRefund" ADD COLUMN "providerPaymentId" VARCHAR(80);
ALTER TABLE "CommerceRefund" DROP CONSTRAINT "CommerceRefund_orderId_fkey";
ALTER TABLE "CommerceRefund"
    ADD CONSTRAINT "CommerceRefund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "CommerceRefund_providerPaymentId_fkey" FOREIGN KEY ("providerPaymentId")
        REFERENCES "CommerceCapture"("providerPaymentId") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "CommerceRefund_providerPaymentId_idx" ON "CommerceRefund"("providerPaymentId");

COMMIT;
