-- Coupon codes (docs/coupon-codes-spec.md, R17). One transaction: a failure leaves only the failed _prisma_migrations
-- row and no partial schema, so the repair line clears it in one step.
BEGIN;

-- Orders keep their own copy of a code (couponCode, couponPercent, discountPaise), so nothing references this table.
CREATE TABLE "Coupon" (
    "code" VARCHAR(20) NOT NULL,
    "percentOff" SMALLINT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedBy" VARCHAR(128) NOT NULL,

    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("code"),
    CONSTRAINT "Coupon_code_shape" CHECK ("code" ~ '^[A-Z0-9]{3,20}$'),
    CONSTRAINT "Coupon_percent_range" CHECK ("percentOff" BETWEEN 1 AND 90),
    CONSTRAINT "Coupon_version_positive" CHECK ("version" >= 1)
);

ALTER TABLE "CommerceOrder"
    ADD COLUMN "couponCode" VARCHAR(20),
    ADD COLUMN "couponPercent" SMALLINT,
    ADD COLUMN "discountPaise" INTEGER NOT NULL DEFAULT 0;

-- The new totals CHECK goes on before the old one comes off, so orders always have one (C1). Earlier orders have
-- a discount of 0 and pass both.
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_valid_totals_v2"
    CHECK ("subtotalPaise" > 0 AND "deliveryPaise" >= 0 AND "discountPaise" >= 0
      AND "discountPaise" < "subtotalPaise"
      AND "totalPaise" = "subtotalPaise"::bigint - "discountPaise" + "deliveryPaise");
ALTER TABLE "CommerceOrder" DROP CONSTRAINT "CommerceOrder_valid_totals";

-- No coupon, or a whole coupon whose discount matches its own percent (C-b). The IS NOT NULL guards keep a NULL
-- from passing the CHECK (C4).
ALTER TABLE "CommerceOrder" ADD CONSTRAINT "CommerceOrder_coupon_snapshot" CHECK (
    ("couponCode" IS NULL AND "couponPercent" IS NULL AND "discountPaise" = 0)
    OR ("couponCode" IS NOT NULL AND "couponPercent" IS NOT NULL
        AND "couponCode" ~ '^[A-Z0-9]{3,20}$' AND "couponPercent" BETWEEN 1 AND 90
        AND "discountPaise" = "subtotalPaise" - round("subtotalPaise"::numeric * (100 - "couponPercent") / 100)));

COMMIT;
