BEGIN;
ALTER TABLE "Administrator" DROP CONSTRAINT "Administrator_single_super_admin";
ALTER TABLE "Administrator"
  ADD COLUMN "isOwner" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "authNotBefore" TIMESTAMPTZ(3),
  ADD COLUMN "email" VARCHAR(254),
  ADD COLUMN "displayName" VARCHAR(120),
  ADD COLUMN "photoUrl" VARCHAR(2048),
  ADD COLUMN "addedBy" VARCHAR(128),
  ADD CONSTRAINT "Administrator_super_admin_role" CHECK ("role" = 'SUPER_ADMIN');

UPDATE "Administrator" SET "isOwner" = true WHERE "id" = 1;
CREATE SEQUENCE "Administrator_id_seq" OWNED BY "Administrator"."id";
SELECT setval('"Administrator_id_seq"', GREATEST(COALESCE(MAX("id"), 1), 1), true) FROM "Administrator";
ALTER TABLE "Administrator" ALTER COLUMN "id" SET DEFAULT nextval('"Administrator_id_seq"');
CREATE UNIQUE INDEX "Administrator_email_key" ON "Administrator"("email");
CREATE UNIQUE INDEX "Administrator_one_owner" ON "Administrator"("isOwner") WHERE "isOwner";

CREATE TABLE "AdminInvitation" (
  "id" UUID NOT NULL,
  "email" VARCHAR(254) NOT NULL,
  "expectedUid" VARCHAR(128),
  "invitedBy" VARCHAR(128) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "revokedAt" TIMESTAMPTZ(3),
  "acceptedAt" TIMESTAMPTZ(3),
  CONSTRAINT "AdminInvitation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdminInvitation_canonical_email" CHECK ("email" = lower("email")),
  CONSTRAINT "AdminInvitation_expiry" CHECK ("expiresAt" > "createdAt")
);
CREATE UNIQUE INDEX "AdminInvitation_email_key" ON "AdminInvitation"("email");
CREATE UNIQUE INDEX "AdminInvitation_expectedUid_key" ON "AdminInvitation"("expectedUid");

CREATE FUNCTION sks_protect_admin_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."isOwner" THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'The original administrator is protected' USING ERRCODE = '23514';
    END IF;
    IF NEW."isOwner" IS DISTINCT FROM OLD."isOwner"
       OR NEW."id" IS DISTINCT FROM OLD."id"
       OR NEW."firebaseUid" IS DISTINCT FROM OLD."firebaseUid"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."active" IS DISTINCT FROM OLD."active"
       OR NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt"
       OR NEW."sessionVersion" IS DISTINCT FROM OLD."sessionVersion"
       OR NEW."authNotBefore" IS DISTINCT FROM OLD."authNotBefore" THEN
      RAISE EXCEPTION 'The original administrator is protected' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "Administrator_protect_owner"
BEFORE UPDATE OR DELETE ON "Administrator" FOR EACH ROW EXECUTE FUNCTION sks_protect_admin_owner();
COMMIT;
