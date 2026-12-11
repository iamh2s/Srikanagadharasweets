-- The owner's price list of 10 Dec 2026, in paise, GST included. Products not on the list keep their prices.
UPDATE "ProductVariant" AS "variant"
SET "pricePaise" = "price"."paise"
FROM (VALUES
  ('makhan-bada', 250, 16000), ('makhan-bada', 500, 30000), ('makhan-bada', 1000, 60000),
  ('baatusha', 250, 16000), ('baatusha', 500, 30000), ('baatusha', 1000, 60000),
  ('suryakala', 250, 16000), ('suryakala', 500, 30000), ('suryakala', 1000, 60000),
  ('chandrakala', 250, 16000), ('chandrakala', 500, 30000), ('chandrakala', 1000, 60000),
  ('mysore-pak', 250, 16000), ('mysore-pak', 500, 30000), ('mysore-pak', 1000, 60000),
  ('laddu', 250, 16000), ('laddu', 500, 30000), ('laddu', 1000, 60000),
  ('milk-cake', 250, 20000), ('milk-cake', 500, 40000), ('milk-cake', 1000, 75000),
  ('kalakand', 250, 20000), ('kalakand', 500, 40000), ('kalakand', 1000, 75000),
  ('khoya-samosa', 250, 16000), ('khoya-samosa', 500, 30000), ('khoya-samosa', 1000, 60000),
  ('dry-fruit-halwa', 250, 16000), ('dry-fruit-halwa', 500, 30000), ('dry-fruit-halwa', 1000, 60000),
  ('kaju-katli', 250, 31000), ('kaju-katli', 500, 60000), ('kaju-katli', 1000, 120000),
  ('kaju-roll', 250, 31000), ('kaju-roll', 500, 60000), ('kaju-roll', 1000, 120000)
) AS "price" ("slug", "weightGrams", "paise")
JOIN "Product" AS "product" ON "product"."slug" = "price"."slug"
WHERE "variant"."productId" = "product"."id" AND "variant"."weightGrams" = "price"."weightGrams";
