CREATE TABLE "SpecialOfferMedia" (
    "id" CHAR(64) NOT NULL,
    "mime" VARCHAR(32) NOT NULL,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpecialOfferMedia_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SpecialOffer" (
    "id" SERIAL NOT NULL,
    "seedKey" VARCHAR(64),
    "kind" VARCHAR(16) NOT NULL,
    "title" VARCHAR(100) NOT NULL,
    "description" VARCHAR(700) NOT NULL,
    "details" TEXT NOT NULL,
    "basePricePaise" INTEGER,
    "discountPercent" INTEGER NOT NULL DEFAULT 0,
    "imageId" CHAR(64),
    "imagePath" VARCHAR(1024),
    "videoId" CHAR(64),
    "published" BOOLEAN NOT NULL DEFAULT false,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "editedBy" VARCHAR(128),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SpecialOffer_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SpecialOffer_kind_check" CHECK ("kind" IN ('special', 'combo')),
    CONSTRAINT "SpecialOffer_discount_check" CHECK ("discountPercent" BETWEEN 0 AND 90),
    CONSTRAINT "SpecialOffer_price_check" CHECK ("basePricePaise" IS NULL OR "basePricePaise" BETWEEN 100 AND 99999900)
);

CREATE UNIQUE INDEX "SpecialOffer_seedKey_key" ON "SpecialOffer"("seedKey");
CREATE INDEX "SpecialOffer_archived_published_kind_id_idx"
    ON "SpecialOffer"("archived", "published", "kind", "id");
