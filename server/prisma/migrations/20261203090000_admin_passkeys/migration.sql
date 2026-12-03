CREATE TABLE "AdminPasskey" (
    "id" TEXT PRIMARY KEY,
    "adminUid" VARCHAR(128) NOT NULL REFERENCES "Administrator"("firebaseUid") ON DELETE RESTRICT ON UPDATE CASCADE,
    "publicKey" BYTEA NOT NULL,
    "counter" BIGINT NOT NULL CHECK ("counter" BETWEEN 0 AND 4294967295),
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "AdminPasskey_adminUid_revokedAt_idx" ON "AdminPasskey"("adminUid", "revokedAt");
