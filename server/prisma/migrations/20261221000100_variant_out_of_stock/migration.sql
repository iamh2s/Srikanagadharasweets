-- A weight is always available unless the admin marks it out of stock (sweets are made fresh). Additive; no data changes.
ALTER TABLE "ProductVariant" ADD COLUMN "outOfStock" BOOLEAN NOT NULL DEFAULT false;
