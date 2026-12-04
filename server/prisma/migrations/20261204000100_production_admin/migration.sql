ALTER TABLE "Product" ADD COLUMN "inStock" BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE "Product" ADD COLUMN "videoObjectKey" VARCHAR(512);
ALTER TABLE "CommerceOrder" ADD COLUMN "adminArchivedAt" TIMESTAMPTZ(3);
ALTER TABLE "SpecialOfferMedia" ADD COLUMN "cloudUrl" VARCHAR(512);

CREATE TABLE "AdminAuditEvent" (
  "id" UUID PRIMARY KEY,
  "actor" VARCHAR(128) NOT NULL,
  "action" VARCHAR(80) NOT NULL,
  "reference" VARCHAR(80),
  "detail" VARCHAR(200),
  "requestId" UUID NOT NULL,
  "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "AdminAuditEvent_occurredAt_id_idx" ON "AdminAuditEvent" ("occurredAt", "id");
CREATE INDEX "AdminAuditEvent_action_occurredAt_id_idx" ON "AdminAuditEvent" ("action", "occurredAt", "id");

CREATE TABLE "CustomerEnquiry" (
  "id" UUID PRIMARY KEY,
  "name" VARCHAR(100) NOT NULL,
  "email" VARCHAR(254) NOT NULL,
  "phone" VARCHAR(20),
  "subject" VARCHAR(100) NOT NULL,
  "message" TEXT NOT NULL,
  "location" JSONB,
  "status" VARCHAR(16) NOT NULL DEFAULT 'New' CHECK ("status" IN ('New', 'In review', 'Resolved')),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMPTZ(3)
);
CREATE INDEX "CustomerEnquiry_archivedAt_createdAt_id_idx" ON "CustomerEnquiry" ("archivedAt", "createdAt", "id");
