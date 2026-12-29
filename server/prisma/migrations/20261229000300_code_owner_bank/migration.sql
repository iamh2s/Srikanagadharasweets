-- Codes for people, made simple (docs/cancel-and-code-owners-spec.md, part 2): a normal discount, no steps, and where to pay
-- the person. The column "steps" stays, unused. One transaction, so a failure leaves no partial schema.
BEGIN;

ALTER TABLE "Coupon" DROP CONSTRAINT "Coupon_owner";
UPDATE "Coupon" SET "steps" = NULL WHERE "steps" IS NOT NULL;

-- The person: all three or none. Bank details only with a person: holder, account and IFSC together, or a UPI ID, or both.
ALTER TABLE "Coupon"
    ADD COLUMN "bankHolder" VARCHAR(80),
    ADD COLUMN "bankAccount" VARCHAR(18),
    ADD COLUMN "bankIfsc" VARCHAR(11),
    ADD COLUMN "bankUpi" VARCHAR(129),
    ADD CONSTRAINT "Coupon_owner" CHECK (
      ("ownerName" IS NULL) = ("ownerPercent" IS NULL) AND ("ownerPhone" IS NULL) = ("ownerPercent" IS NULL)
      AND ("ownerPercent" IS NOT NULL OR ("bankHolder" IS NULL AND "bankUpi" IS NULL))
      AND ("bankHolder" IS NULL) = ("bankAccount" IS NULL) AND ("bankHolder" IS NULL) = ("bankIfsc" IS NULL)
      AND "ownerName" <> '' AND "ownerPhone" ~ '^[+]91[6-9][0-9]{9}$' AND "ownerPercent" BETWEEN 1 AND 30
      AND "bankHolder" <> '' AND "bankAccount" ~ '^[0-9]{9,18}$' AND "bankIfsc" ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
      AND "bankUpi" ~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9]{1,63}$');

COMMIT;
