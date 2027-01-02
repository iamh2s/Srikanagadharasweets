-- The customer's email "payment failed" (owner, 2 Jan 2027): one more outbox channel, and when "Pay" was last pressed, so a payment
-- check never records the failure of an earlier try. Additive, one transaction.
BEGIN;

ALTER TABLE "CommercePayment" ADD COLUMN "triedAt" TIMESTAMPTZ(3);

ALTER TABLE "CommerceNotification" DROP CONSTRAINT "CommerceNotification_channel";
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_channel" CHECK (
    "channel" IN ('WHATSAPP', 'WA_DISPATCH', 'WA_CLOSED', 'WA_SHOP_NEW', 'WA_SHOP_ORDER', 'WA_CANCELLED', 'MAIL_SHOP_ORDER', 'MAIL_SHOP_DC',
      'MAIL_CONFIRMED', 'MAIL_CANCELLED', 'MAIL_DISPATCH', 'MAIL_PAY_FAILED')
    OR "channel" ~ '^WA_QUOTE_([1-9]|1[0-9]|20)$' OR "channel" ~ '^(WA|ML)_DC_[0-9a-f]{10}$');

COMMIT;
