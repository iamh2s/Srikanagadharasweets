-- Cancel with refund (docs/cancel-and-code-owners-spec.md): the total the shop sends back for a cancelled paid order, and
-- when an admin noted that a paid courier charge was refunded in Razorpay. Additive only: two nullable columns; earlier orders keep NULL. One transaction, so a failure leaves no partial schema.
BEGIN;

ALTER TABLE "CommerceOrder"
    ADD COLUMN "cancelRefundPaise" INTEGER,
    ADD COLUMN "deliveryRefundedAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "CommerceOrder_cancel_refund" CHECK ("cancelRefundPaise" IS NULL
      OR ("cancelledAt" IS NOT NULL AND "cancelRefundPaise" BETWEEN 0 AND "totalPaise")),
    ADD CONSTRAINT "CommerceOrder_delivery_refunded" CHECK ("deliveryRefundedAt" IS NULL OR "deliveryChargeStatus" = 'PAID');

COMMIT;
