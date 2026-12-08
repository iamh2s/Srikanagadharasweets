-- WhatsApp order confirmation (docs/whatsapp-order-messages-spec.md). Additive: old orders have no opt-in, and earlier
-- code runs unchanged on this schema.
ALTER TABLE "CommerceOrder" ADD COLUMN "whatsappOptInAt" TIMESTAMPTZ(3);
ALTER TABLE "CommerceOrder" ADD COLUMN "whatsappOptInLabel" VARCHAR(16);
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_whatsapp_opt_in" CHECK (("whatsappOptInAt" IS NULL) = ("whatsappOptInLabel" IS NULL));

-- One message per order and channel. No phone number is stored: the sender reads it from the order.
CREATE TABLE "CommerceNotification" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "state" VARCHAR(16) NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3),
    "claimToken" UUID,
    "providerMessageId" VARCHAR(128),
    "lastError" VARCHAR(32),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),

    CONSTRAINT "CommerceNotification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CommerceNotification_channel" CHECK ("channel" = 'WHATSAPP'),
    CONSTRAINT "CommerceNotification_state" CHECK ("state" IN ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
    CONSTRAINT "CommerceNotification_attempts" CHECK ("attempts" >= 0),
    CONSTRAINT "CommerceNotification_last_error" CHECK ("lastError" IN ('NOT_WHATSAPP_USER', 'INVALID_NUMBER', 'TEMPLATE_ERROR',
      'RATE_LIMITED', 'PROVIDER_ERROR', 'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP'))
);

CREATE INDEX "CommerceNotification_state_nextAttemptAt_idx" ON "CommerceNotification"("state", "nextAttemptAt");

CREATE UNIQUE INDEX "CommerceNotification_orderId_channel_key" ON "CommerceNotification"("orderId", "channel");

-- CASCADE, so a message row never blocks a future order erasure.
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
