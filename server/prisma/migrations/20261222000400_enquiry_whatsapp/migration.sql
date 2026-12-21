-- Enquiry WhatsApp "request received" (owner, 21 Dec). Additive: old enquiries have no opt-in.
ALTER TABLE "CustomerEnquiry" ADD COLUMN "whatsappOptIn" BOOLEAN NOT NULL DEFAULT false;

-- One message per enquiry, the order outbox's states and errors. No phone number is stored: the sender reads the enquiry.
CREATE TABLE "EnquiryNotification" (
    "id" UUID NOT NULL,
    "enquiryId" UUID NOT NULL,
    "state" VARCHAR(16) NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3),
    "claimToken" UUID,
    "providerMessageId" VARCHAR(128),
    "lastError" VARCHAR(32),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),

    CONSTRAINT "EnquiryNotification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EnquiryNotification_state" CHECK ("state" IN ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
    CONSTRAINT "EnquiryNotification_attempts" CHECK ("attempts" >= 0),
    CONSTRAINT "EnquiryNotification_last_error" CHECK ("lastError" IN ('NOT_WHATSAPP_USER', 'INVALID_NUMBER', 'TEMPLATE_ERROR',
      'RATE_LIMITED', 'PROVIDER_ERROR', 'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP', 'ERASED'))
);

CREATE UNIQUE INDEX "EnquiryNotification_enquiryId_key" ON "EnquiryNotification"("enquiryId");
CREATE INDEX "EnquiryNotification_state_nextAttemptAt_idx" ON "EnquiryNotification"("state", "nextAttemptAt");

-- CASCADE, so erasing an enquiry takes its message row with it.
ALTER TABLE "EnquiryNotification" ADD CONSTRAINT "EnquiryNotification_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "CustomerEnquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;
