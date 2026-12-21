-- An amount left per sweet, in grams; NULL = always available. Additive; no data changes. InventoryDay stays, unread.
ALTER TABLE "Product" ADD COLUMN "stockLeftGrams" INTEGER;
ALTER TABLE "Product" ADD CONSTRAINT "Product_stockLeftGrams_check" CHECK ("stockLeftGrams" >= 0);
