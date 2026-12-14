-- The owner's offers of 14 Dec 2026: one published special, a 1 kg ASSORTED SWEETS box at ₹750. Every earlier published
-- or default offer is archived and unpublished, as the admin's Archive does; nothing is deleted. Data only, no schema
-- change. One transaction, so the repair line in docs/migration-recovery.md decides by the new row alone. A rerun changes
-- nothing.
BEGIN;

UPDATE "SpecialOffer"
SET "archived" = true, "published" = false, "updatedAt" = CURRENT_TIMESTAMP
WHERE "archived" = false
  AND "seedKey" IS DISTINCT FROM 'assorted-sweets'
  AND ("published" OR "seedKey" IN ('signature-sweets', 'custom-combo', 'combo-daily-sharing', 'combo-cashew-classic',
    'combo-festival-family', 'combo-premium-celebration'));

INSERT INTO "SpecialOffer" ("seedKey", "kind", "title", "description", "details", "basePricePaise", "discountPercent",
  "published", "archived", "updatedAt")
VALUES ('assorted-sweets', 'special', 'ASSORTED SWEETS',
  '1 kg box of sweets of your choice for ₹750. Kaju Katli and Kaju Roll are not included.',
  'Make your own 1 kg box with any of our sweets, mixed as you like. Kaju Katli and Kaju Roll are not included. After you order, call or WhatsApp us with your choice of sweets.',
  75000, 0, true, false, CURRENT_TIMESTAMP)
ON CONFLICT ("seedKey") DO NOTHING;

COMMIT;
