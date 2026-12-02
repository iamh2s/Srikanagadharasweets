ALTER TABLE "CommercePayment"
  ADD COLUMN "nextReconcileAt" TIMESTAMPTZ(3),
  ADD COLUMN "reconcileChecks" INTEGER NOT NULL DEFAULT 0;

UPDATE "CommercePayment"
  SET "nextReconcileAt" = "createdAt" + INTERVAL '10 minutes'
  WHERE "state" = 'PENDING' AND "providerOrderId" IS NOT NULL;

CREATE INDEX "CommercePayment_state_nextReconcileAt_idx"
  ON "CommercePayment" ("state", "nextReconcileAt");
