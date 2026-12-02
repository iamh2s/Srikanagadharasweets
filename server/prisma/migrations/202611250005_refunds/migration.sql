CREATE TYPE "CommerceRefundState" AS ENUM ('UNCONFIRMED', 'PENDING', 'PROCESSED', 'FAILED');

CREATE TABLE "CommerceRefund" (
  "id" UUID NOT NULL,
  "idempotencyKey" UUID NOT NULL,
  "orderId" UUID NOT NULL,
  "providerRefundId" VARCHAR(80),
  "amountPaise" INTEGER NOT NULL CHECK ("amountPaise" > 0),
  "reason" VARCHAR(32) NOT NULL,
  "requestedBy" VARCHAR(128) NOT NULL,
  "state" "CommerceRefundState" NOT NULL DEFAULT 'UNCONFIRMED',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "CommerceRefund_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CommerceRefund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommercePayment"("orderId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CommerceRefund_provider_binding" CHECK ("state" = 'UNCONFIRMED' OR "providerRefundId" IS NOT NULL)
);

CREATE UNIQUE INDEX "CommerceRefund_idempotencyKey_key" ON "CommerceRefund" ("idempotencyKey");
CREATE UNIQUE INDEX "CommerceRefund_providerRefundId_key" ON "CommerceRefund" ("providerRefundId");
CREATE INDEX "CommerceRefund_orderId_createdAt_idx" ON "CommerceRefund" ("orderId", "createdAt");
