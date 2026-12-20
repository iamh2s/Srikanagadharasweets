-- Order stages (docs/order-status-spec.md §1, §2). Additive only: three nullable columns, so earlier rows read as before.
-- One transaction: a failure leaves only the failed _prisma_migrations row and no partial schema.
BEGIN;

-- "processing": set only after the verify signature passes for this order's own Razorpay order, or on a signed capture
-- webhook for it (M4). A failed payment (payment.failed) records only its time and a code from the fixed list (M1).
ALTER TABLE "CommercePayment"
    ADD COLUMN "reportedAt" TIMESTAMPTZ(3),
    ADD COLUMN "failedAt" TIMESTAMPTZ(3),
    ADD COLUMN "failureCode" VARCHAR(24),
    ADD CONSTRAINT "CommercePayment_failureCode_list" CHECK ("failureCode" IS NULL OR "failureCode" IN
      ('cancelled', 'timed_out', 'authentication', 'declined', 'insufficient_funds', 'bank_error', 'other'));

COMMIT;
