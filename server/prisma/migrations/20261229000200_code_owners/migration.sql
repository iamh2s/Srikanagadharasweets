-- Codes for people (docs/cancel-and-code-owners-spec.md, part 2). Additive only: earlier coupons and orders keep NULL.
-- One transaction, so a failure leaves no partial schema.
BEGIN;

-- All four are set on a code for a person, and none on a normal coupon.
ALTER TABLE "Coupon"
    ADD COLUMN "ownerName" VARCHAR(80),
    ADD COLUMN "ownerPhone" VARCHAR(16),
    ADD COLUMN "ownerPercent" SMALLINT,
    ADD COLUMN "steps" JSONB,
    ADD CONSTRAINT "Coupon_owner" CHECK (
      ("ownerName" IS NULL AND "ownerPhone" IS NULL AND "ownerPercent" IS NULL AND "steps" IS NULL)
      OR ("ownerName" IS NOT NULL AND "ownerPhone" IS NOT NULL AND "ownerPercent" IS NOT NULL AND "steps" IS NOT NULL
        AND "ownerName" <> '' AND "ownerPhone" ~ '^[+]91[6-9][0-9]{9}$' AND "ownerPercent" BETWEEN 1 AND 30
        AND jsonb_typeof("steps") = 'array'));

-- The share at order time: a copy, so a later change never touches the order. 0 on the person's own order.
ALTER TABLE "CommerceOrder"
    ADD COLUMN "couponSharePercent" SMALLINT,
    ADD CONSTRAINT "CommerceOrder_coupon_share" CHECK ("couponSharePercent" IS NULL
      OR ("couponCode" IS NOT NULL AND "couponSharePercent" BETWEEN 0 AND 30));
CREATE INDEX "CommerceOrder_couponCode_idx" ON "CommerceOrder"("couponCode");

-- What the shop paid by hand. A wrong entry is voided, never deleted.
CREATE TABLE "CouponPayout" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "paidAt" TIMESTAMPTZ(3) NOT NULL,
    "paidBy" VARCHAR(128) NOT NULL,
    "voidedAt" TIMESTAMPTZ(3),
    "voidedBy" VARCHAR(128),

    CONSTRAINT "CouponPayout_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CouponPayout_amount_positive" CHECK ("amountPaise" > 0),
    CONSTRAINT "CouponPayout_void" CHECK (("voidedAt" IS NULL) = ("voidedBy" IS NULL)),
    CONSTRAINT "CouponPayout_code_fkey" FOREIGN KEY ("code") REFERENCES "Coupon"("code") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CouponPayout_code_paidAt_idx" ON "CouponPayout"("code", "paidAt");

COMMIT;
