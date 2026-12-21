-- The courier charge after payment (owner, 22 Dec). Additive columns; then every zone opens at no charge, so checkout
-- needs no admin setup: days already set are kept, missing ones get a default; local keeps its timed slots.
CREATE TYPE "DeliveryChargeStatus" AS ENUM ('NONE', 'SENT', 'PAID');
ALTER TABLE "CommerceOrder"
    ADD COLUMN "deliveryChargePaise" INTEGER,
    ADD COLUMN "deliveryLinkId" VARCHAR(64),
    ADD COLUMN "deliveryLinkUrl" VARCHAR(255),
    ADD COLUMN "deliveryChargeStatus" "DeliveryChargeStatus" NOT NULL DEFAULT 'NONE',
    ADD COLUMN "deliveryPaidAt" TIMESTAMPTZ(3),
    ADD CONSTRAINT "CommerceOrder_deliveryCharge_range" CHECK ("deliveryChargePaise" IS NULL OR "deliveryChargePaise" BETWEEN 100 AND 515000);
CREATE UNIQUE INDEX "CommerceOrder_deliveryLinkId_key" ON "CommerceOrder"("deliveryLinkId");
UPDATE "DeliveryZone" SET "mode" = 'FIXED', "chargePaise" = 0,
    "minDays" = CASE WHEN "id" = 'local' THEN NULL ELSE COALESCE("minDays",
        CASE "id" WHEN 'tamil-nadu' THEN 1 WHEN 'south' THEN 2 WHEN 'india' THEN 3 ELSE 5 END) END,
    "maxDays" = CASE WHEN "id" = 'local' THEN NULL ELSE COALESCE("maxDays",
        CASE "id" WHEN 'tamil-nadu' THEN 3 WHEN 'south' THEN 4 WHEN 'india' THEN 7 ELSE 10 END) END,
    "version" = "version" + 1, "updatedAt" = CURRENT_TIMESTAMP, "updatedBy" = 'migration';
