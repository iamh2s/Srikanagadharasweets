-- The customer cancel (docs/order-status-spec.md, docs/api-contracts.md contract C). Additive only: two nullable columns,
-- set together when an order is cancelled from now on; earlier orders keep NULL. One transaction: a failure leaves only
-- the failed _prisma_migrations row and no partial schema.
BEGIN;

ALTER TABLE "CommerceOrder"
    ADD COLUMN "cancelledAt" TIMESTAMPTZ(3),
    ADD COLUMN "cancelReason" VARCHAR(16),
    ADD CONSTRAINT "CommerceOrder_cancel_reason" CHECK ("cancelReason" IS NULL
      OR "cancelReason" IN ('customer', 'not_deliverable', 'customer_asked')),
    ADD CONSTRAINT "CommerceOrder_cancel_pair" CHECK (("cancelledAt" IS NULL) = ("cancelReason" IS NULL));

COMMIT;
