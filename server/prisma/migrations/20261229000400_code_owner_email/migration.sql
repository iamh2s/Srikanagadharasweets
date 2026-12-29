-- The e-mail address of a code's person is confirmed once with a link before the first payment
-- (docs/cancel-and-code-owners-spec.md, part 2). Additive, in one transaction, so a failure leaves no partial schema.
BEGIN;

-- The key of the link, new for every new address, and when the person confirmed the address with it.
ALTER TABLE "Coupon"
    ADD COLUMN "ownerEmailKey" UUID,
    ADD COLUMN "ownerEmailVerifiedAt" TIMESTAMPTZ(3);

UPDATE "Coupon" SET "ownerEmailKey" = gen_random_uuid() WHERE "ownerEmail" IS NOT NULL;

-- Every address has a key, and only an address has a key or is confirmed.
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_owner_email" CHECK (
    ("ownerEmail" IS NULL) = ("ownerEmailKey" IS NULL) AND ("ownerEmailVerifiedAt" IS NULL OR "ownerEmailKey" IS NOT NULL));

CREATE UNIQUE INDEX "Coupon_ownerEmailKey_key" ON "Coupon"("ownerEmailKey");

COMMIT;
