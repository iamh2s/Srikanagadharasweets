-- Admin WhatsApp messages (owner, 21 Dec): the cancelled message and one delivery charge message per courier link.
ALTER TABLE "CommerceNotification" DROP CONSTRAINT "CommerceNotification_channel";
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_channel" CHECK (
    "channel" IN ('WHATSAPP', 'WA_DISPATCH', 'WA_CLOSED', 'WA_SHOP_NEW', 'WA_CANCELLED') OR "channel" ~ '^WA_QUOTE_([1-9]|1[0-9]|20)$'
    OR "channel" ~ '^WA_DC_[0-9a-f]{10}$');
