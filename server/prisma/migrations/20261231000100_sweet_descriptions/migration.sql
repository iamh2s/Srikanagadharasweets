-- The owner's new descriptions of 7 sweets (30 Dec 2026). Data only, no schema change. Each one replaces only the exact old
-- text, so a text changed in the admin stays, and a rerun changes nothing. One transaction.
BEGIN;

UPDATE "Product" SET "description" = 'A half-moon sweet pastry with a rich khoya and cashew filling.', "updatedAt" = now()
WHERE "slug" = 'chandrakala' AND "description" = 'A traditional festive sweet with a rich and delicious filling.';

UPDATE "Product" SET "description" = 'A round, sun-shaped sweet pastry with a rich khoya and cashew filling.', "updatedAt" = now()
WHERE "slug" = 'suryakala' AND "description" = 'A beautifully crafted traditional sweet for special occasions.';

UPDATE "Product" SET "description" = 'A sweet samosa with a rich khoya and cashew filling.', "updatedAt" = now()
WHERE "slug" = 'khoya-samosa' AND "description" = 'A traditional sweet pastry with a delicious khoya filling.';

UPDATE "Product" SET "description" = 'A rich laddoo made only with ghee, with a little cashew.', "updatedAt" = now()
WHERE "slug" = 'special-laddoo' AND "description" = 'A premium laddoo crafted for memorable celebrations.';

UPDATE "Product" SET "description" = 'A soft, rich wheat halwa that melts in your mouth.', "updatedAt" = now()
WHERE "slug" = 'halwa' AND "description" = 'A rich and comforting traditional Indian sweet.';

UPDATE "Product" SET "description" = 'A soft, rich wheat halwa with cashew, almond and pista.', "updatedAt" = now()
WHERE "slug" = 'dry-fruit-halwa' AND "description" = 'A premium halwa enriched with delicious dry fruits.';

UPDATE "Product" SET "description" = 'A smooth cashew roll topped with silver leaf.', "updatedAt" = now()
WHERE "slug" = 'kaju-roll' AND "description" = 'An elegant cashew-based sweet with a deliciously smooth texture.';

COMMIT;
