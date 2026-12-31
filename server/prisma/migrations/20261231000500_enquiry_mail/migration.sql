-- The shop's email for each new form message (owner, 31 Dec 2026): its own outbox, at most one row per enquiry, so no older
-- version ever takes these rows for WhatsApp messages. Additive, one transaction.
BEGIN;

CREATE TABLE "EnquiryMail" (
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

    CONSTRAINT "EnquiryMail_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EnquiryMail_state" CHECK ("state" IN ('QUEUED', 'SENDING', 'SENT', 'FAILED')),
    CONSTRAINT "EnquiryMail_attempts" CHECK ("attempts" >= 0),
    CONSTRAINT "EnquiryMail_last_error" CHECK ("lastError" IN ('RATE_LIMITED', 'PROVIDER_ERROR', 'AUTH_ERROR', 'TIMEOUT', 'NOT_ELIGIBLE', 'GAVE_UP'))
);

CREATE UNIQUE INDEX "EnquiryMail_enquiryId_key" ON "EnquiryMail"("enquiryId");
CREATE INDEX "EnquiryMail_state_nextAttemptAt_idx" ON "EnquiryMail"("state", "nextAttemptAt");

-- CASCADE, so erasing an enquiry takes its email row with it.
ALTER TABLE "EnquiryMail" ADD CONSTRAINT "EnquiryMail_enquiryId_fkey" FOREIGN KEY ("enquiryId") REFERENCES "CustomerEnquiry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
