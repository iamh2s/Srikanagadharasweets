-- Delivery charges by distance (docs/delivery-charges-spec.md). Additive. One row per zone, every zone closed: admins
-- set the charges and days, the code never holds an amount. Orders snapshot the zone so later edits never change them.
CREATE TABLE "DeliveryZone" (
    "id" VARCHAR(32) NOT NULL,
    "chargePaise" INTEGER,
    "minDays" SMALLINT,
    "maxDays" SMALLINT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3),
    "updatedBy" VARCHAR(128),

    CONSTRAINT "DeliveryZone_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DeliveryZone_known_id" CHECK ("id" IN ('local', 'tamil-nadu', 'south', 'india', 'far')),
    CONSTRAINT "DeliveryZone_charge_range" CHECK ("chargePaise" IS NULL OR "chargePaise" BETWEEN 0 AND 500000),
    CONSTRAINT "DeliveryZone_days_range" CHECK (("minDays" IS NULL AND "maxDays" IS NULL)
        OR ("minDays" IS NOT NULL AND "maxDays" IS NOT NULL AND "minDays" BETWEEN 0 AND 30 AND "maxDays" BETWEEN "minDays" AND 30)),
    CONSTRAINT "DeliveryZone_local_has_no_days" CHECK ("id" <> 'local' OR "minDays" IS NULL),
    CONSTRAINT "DeliveryZone_version_range" CHECK ("version" >= 0)
);

INSERT INTO "DeliveryZone" ("id") VALUES ('local'), ('tamil-nadu'), ('south'), ('india'), ('far');

-- Null on orders placed before this release: they read as they always did.
ALTER TABLE "CommerceOrder"
    ADD COLUMN "deliveryZone" VARCHAR(32),
    ADD COLUMN "deliveryMinDays" SMALLINT,
    ADD COLUMN "deliveryMaxDays" SMALLINT;
