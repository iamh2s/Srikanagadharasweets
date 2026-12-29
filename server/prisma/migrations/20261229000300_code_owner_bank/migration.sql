-- Codes for people, made simple (docs/cancel-and-code-owners-spec.md, part 2): a normal discount, no steps, and where to pay
-- the person. The column "steps" stays, unused. One transaction, so a failure leaves no partial schema.
BEGIN;

ALTER TABLE "Coupon" DROP CONSTRAINT "Coupon_owner";
UPDATE "Coupon" SET "steps" = NULL WHERE "steps" IS NOT NULL;

-- The person: all three or none. Bank details only with a person: holder, account and IFSC together, or a UPI ID, or both,
-- and when they last changed.
ALTER TABLE "Coupon"
    ADD COLUMN "ownerEmail" VARCHAR(254),
    ADD COLUMN "bankHolder" VARCHAR(80),
    ADD COLUMN "bankAccount" VARCHAR(18),
    ADD COLUMN "bankIfsc" VARCHAR(11),
    ADD COLUMN "bankUpi" VARCHAR(129),
    ADD COLUMN "ownerBankAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "Coupon_owner" CHECK (
      ("ownerName" IS NULL) = ("ownerPercent" IS NULL) AND ("ownerPhone" IS NULL) = ("ownerPercent" IS NULL)
      AND ("ownerPercent" IS NOT NULL OR ("ownerEmail" IS NULL AND "bankHolder" IS NULL AND "bankUpi" IS NULL))
      AND ("bankHolder" IS NULL) = ("bankAccount" IS NULL) AND ("bankHolder" IS NULL) = ("bankIfsc" IS NULL)
      AND ("ownerBankAt" IS NULL) = ("bankHolder" IS NULL AND "bankUpi" IS NULL)
      AND "ownerName" <> '' AND "ownerPhone" ~ '^[+]91[6-9][0-9]{9}$' AND "ownerPercent" BETWEEN 1 AND 30
      AND "ownerEmail" ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' AND "ownerEmail" = lower("ownerEmail")
      AND "bankHolder" <> '' AND "bankAccount" ~ '^[0-9]{9,18}$' AND "bankIfsc" ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
      AND "bankUpi" ~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9]{1,63}$');

-- When the person confirmed that the money arrived; unused for now. Such a payment is never taken back.
ALTER TABLE "CouponPayout"
    ADD COLUMN "verifiedAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "CouponPayout_verified" CHECK ("verifiedAt" IS NULL OR "voidedAt" IS NULL);

COMMIT;
