-- "Order delivered" with a code from the customer (owner, 2 Jan 2027): when a delivery was confirmed, and the one open code of an order.
-- Only the HMAC of a code is stored. Additive, one transaction.
BEGIN;

ALTER TABLE "CommerceOrder" ADD COLUMN "deliveredAt" TIMESTAMPTZ(3);
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_delivered_when_sent" CHECK ("deliveredAt" IS NULL OR "dispatchedAt" IS NOT NULL);

CREATE TABLE "DeliveryCode" (
    "orderId" UUID NOT NULL,
    "mac" CHAR(64) NOT NULL,
    "sentAt" TIMESTAMPTZ(3) NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "wrongTries" SMALLINT NOT NULL DEFAULT 0,

    CONSTRAINT "DeliveryCode_pkey" PRIMARY KEY ("orderId")
);
ALTER TABLE "DeliveryCode" ADD CONSTRAINT "DeliveryCode_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Until now a person's share was earned when the parcel was sent: what is earned stays earned.
UPDATE "CommerceOrder" SET "deliveredAt" = "dispatchedAt" WHERE "dispatchedAt" IS NOT NULL AND "couponSharePercent" IS NOT NULL;

COMMIT;
