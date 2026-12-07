-- The admin-edited storefront announcement bar: at most one row (id 1). No row means the shared defaults.
CREATE TABLE "AnnouncementBar" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "messages" JSONB NOT NULL,
    "version" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedBy" VARCHAR(128) NOT NULL,

    CONSTRAINT "AnnouncementBar_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AnnouncementBar_single_row" CHECK ("id" = 1),
    CONSTRAINT "AnnouncementBar_version_positive" CHECK ("version" > 0)
);
