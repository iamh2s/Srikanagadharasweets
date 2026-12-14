-- Customer data deletion (docs/customer-data-deletion-spec.md §9). One transaction: a failure leaves only the failed
-- _prisma_migrations row and no partial schema, so the repair line clears it in one step.
BEGIN;

ALTER TABLE "Customer" ADD COLUMN "erasedAt" TIMESTAMPTZ(3);

-- One row per erasure request. "erasedIds" holds only row ids ({"customers":[],"enquiries":[],"orders":[]}), which the
-- follow-up and the startup sync copy into the Redis ledger. No identifier, contact detail or hash of one is stored.
CREATE TABLE "CustomerErasure" (
    "id" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "createdBy" VARCHAR(128) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "customers" INTEGER NOT NULL,
    "enquiries" INTEGER NOT NULL,
    "orders" INTEGER NOT NULL,
    "erasedIds" JSONB NOT NULL,
    "followUpState" VARCHAR(8) NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CustomerErasure_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerErasure_follow_up_state" CHECK ("followUpState" IN ('PENDING', 'DONE', 'FAILED')),
    CONSTRAINT "CustomerErasure_counts" CHECK ("customers" >= 0 AND "enquiries" >= 0 AND "orders" >= 0 AND "attempts" >= 0)
);

CREATE UNIQUE INDEX "CustomerErasure_idempotencyKey_key" ON "CustomerErasure"("idempotencyKey");
CREATE INDEX "CustomerErasure_followUpState_nextAttemptAt_idx" ON "CustomerErasure"("followUpState", "nextAttemptAt");
CREATE INDEX "CustomerErasure_createdAt_idx" ON "CustomerErasure"("createdAt");

-- One row per erased customer account. The Firebase uid is kept only until the follow-up is DONE, then set to null.
CREATE TABLE "CustomerErasureAccount" (
    "erasureId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "firebaseUid" VARCHAR(128),
    "sessionsCleared" BOOLEAN NOT NULL DEFAULT false,
    "authDeleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CustomerErasureAccount_pkey" PRIMARY KEY ("erasureId", "customerId"),
    CONSTRAINT "CustomerErasureAccount_erasureId_fkey" FOREIGN KEY ("erasureId") REFERENCES "CustomerErasure"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CustomerErasureAccount_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- The sign-in guard reads this on every sign-in. A plain index, so the MySQL twin has the same one.
CREATE INDEX "CustomerErasureAccount_firebaseUid_idx" ON "CustomerErasureAccount"("firebaseUid");

-- Locked FOR UPDATE first in every erasure (§5 step 3); never updated.
CREATE TABLE "CustomerErasureGate" (
    "id" INTEGER NOT NULL,

    CONSTRAINT "CustomerErasureGate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CustomerErasureGate_one_row" CHECK ("id" = 1)
);
INSERT INTO "CustomerErasureGate" ("id") VALUES (1);

-- Unsent WhatsApp rows of an erased order end FAILED with ERASED. The wider list goes on before the old one comes off.
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_last_error_v2" CHECK ("lastError" IN ('NOT_WHATSAPP_USER',
    'INVALID_NUMBER', 'TEMPLATE_ERROR', 'RATE_LIMITED', 'PROVIDER_ERROR', 'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP', 'ERASED'));
ALTER TABLE "CommerceNotification" DROP CONSTRAINT "CommerceNotification_last_error";

-- An erasure sets "shortUrl" to null on every scrubbed order (§3.1): the Razorpay page behind it shows the buyer.
-- A live row still needs its link id, which stays for reconciliation.
ALTER TABLE "DeliveryQuote" ADD CONSTRAINT "DeliveryQuote_link_when_live_v2" CHECK ("state" IN ('CREATING', 'FAILED') OR "linkId" IS NOT NULL);
ALTER TABLE "DeliveryQuote" DROP CONSTRAINT "DeliveryQuote_link_when_live";

COMMIT;
