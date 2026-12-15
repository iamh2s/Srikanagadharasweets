-- Offers payable through the order route (docs/offer-checkout-spec.md, R19). One transaction: a failure leaves only the
-- failed _prisma_migrations row and no partial schema, so the repair line in docs/migration-recovery.md decides by the
-- new table alone. Additive only; earlier orders get "offerPaise" = 0 and pass the new CHECK.
BEGIN;

-- One row per offer line: what the customer bought and paid, kept for display and refunds. Offers are archived, never
-- deleted, so the RESTRICT keys never block the admin.
CREATE TABLE "CommerceOrderOfferLine" (
    "orderId" UUID NOT NULL,
    "offerId" INTEGER NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPricePaise" INTEGER NOT NULL,
    "lineTotalPaise" INTEGER NOT NULL,

    CONSTRAINT "CommerceOrderOfferLine_pkey" PRIMARY KEY ("orderId", "offerId"),
    CONSTRAINT "CommerceOrderOfferLine_quantity_range" CHECK ("quantity" BETWEEN 1 AND 10),
    CONSTRAINT "CommerceOrderOfferLine_amounts" CHECK ("unitPricePaise" > 0
      AND "lineTotalPaise"::bigint = "unitPricePaise"::bigint * "quantity"),
    CONSTRAINT "CommerceOrderOfferLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "CommerceOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "CommerceOrderOfferLine_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "SpecialOffer"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "CommerceOrderOfferLine_offerId_orderId_idx" ON "CommerceOrderOfferLine"("offerId", "orderId");

-- The offer part of the subtotal, which a coupon never discounts. The coupon copy's CHECK (R17) is swapped in this same
-- statement for one on the sweets part (subtotal less offers), so orders always have one; earlier orders have
-- "offerPaise" = 0 and pass both.
ALTER TABLE "CommerceOrder"
    ADD COLUMN "offerPaise" INTEGER NOT NULL DEFAULT 0,
    DROP CONSTRAINT "CommerceOrder_coupon_snapshot",
    ADD CONSTRAINT "CommerceOrder_coupon_snapshot" CHECK (
      ("couponCode" IS NULL AND "couponPercent" IS NULL AND "discountPaise" = 0)
      OR ("couponCode" IS NOT NULL AND "couponPercent" IS NOT NULL
          AND "couponCode" ~ '^[A-Z0-9]{3,20}$' AND "couponPercent" BETWEEN 1 AND 90
          AND "discountPaise" = ("subtotalPaise" - "offerPaise")
            - round(("subtotalPaise" - "offerPaise")::numeric * (100 - "couponPercent") / 100))),
    ADD CONSTRAINT "CommerceOrder_offer_part" CHECK ("offerPaise" BETWEEN 0 AND "subtotalPaise"
      AND "discountPaise" <= "subtotalPaise" - "offerPaise");

COMMIT;
