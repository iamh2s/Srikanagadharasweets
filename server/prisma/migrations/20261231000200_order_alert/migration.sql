-- The shop's own WhatsApp message for each paid order (owner, 31 Dec 2026): the admin-edited number, at most one row (id 1),
-- and the message's outbox channel. No row or no number means no message. Additive, one transaction.
BEGIN;

CREATE TABLE "OrderAlert" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "phone" VARCHAR(16),
    "version" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedBy" VARCHAR(128) NOT NULL,

    CONSTRAINT "OrderAlert_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OrderAlert_single_row" CHECK ("id" = 1),
    CONSTRAINT "OrderAlert_phone_indian" CHECK ("phone" ~ '^\+91[6-9][0-9]{9}$'),
    CONSTRAINT "OrderAlert_version_positive" CHECK ("version" > 0)
);

ALTER TABLE "CommerceNotification" DROP CONSTRAINT "CommerceNotification_channel";
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_channel" CHECK (
    "channel" IN ('WHATSAPP', 'WA_DISPATCH', 'WA_CLOSED', 'WA_SHOP_NEW', 'WA_SHOP_ORDER', 'WA_CANCELLED') OR "channel" ~ '^WA_QUOTE_([1-9]|1[0-9]|20)$'
    OR "channel" ~ '^WA_DC_[0-9a-f]{10}$');

COMMIT;
