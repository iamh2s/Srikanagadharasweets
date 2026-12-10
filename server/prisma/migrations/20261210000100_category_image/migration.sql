-- An admin-set category picture (docs/category-management-spec.md). Additive and nullable: older code ignores it.
ALTER TABLE "Category" ADD COLUMN "imageObjectKey" VARCHAR(512);
