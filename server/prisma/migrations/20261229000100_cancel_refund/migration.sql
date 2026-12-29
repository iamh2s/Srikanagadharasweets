-- Cancel with refund (docs/cancel-and-code-owners-spec.md): the total the shop sends back for a cancelled paid order.
-- Additive only: one nullable column; earlier orders keep NULL. One transaction, so a failure leaves no partial schema.
BEGIN;

ALTER TABLE "CommerceOrder"
    ADD COLUMN "cancelRefundPaise" INTEGER,
    ADD CONSTRAINT "CommerceOrder_cancel_refund" CHECK ("cancelRefundPaise" IS NULL
      OR ("cancelledAt" IS NOT NULL AND "cancelRefundPaise" BETWEEN 0 AND "totalPaise"));

COMMIT;
