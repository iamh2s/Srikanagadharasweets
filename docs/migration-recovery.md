# Recovering from a failed database migration on Render

Status: written for R15-5 (auditor, 11 Dec 2026) before Release 15. It applies to every release whose Render start command runs `npm run db:migrate` first.

Dry-run (11 Dec, a throwaway Postgres 17 holding live R14's migrations):
- A forced failure at the ALTER gave P3018, then P3009.
- The repair line plus `npm run db:migrate` applied R15 again (run with bash).
- Run again after that success, it changed nothing and kept a saved charge (run with sh).
- On the rollback path, it let the R14 code start, with the R15 leftovers gone.

## How it fails

- The migrations in `server/prisma/migrations` do not run in a transaction. A failure can leave part of the change behind, plus a failed row in `_prisma_migrations`.
- The release job fails at the Render deploy. Its notes show Prisma P3018 (the real SQL error) or P3009 ("found failed migrations").
- The release job does not roll Render back for a release with a migration. The last good deploy keeps serving until its instance restarts, and Render Free spins down after 15 idle minutes.
- From then on, every start of any version stops at P3009 until the database is repaired. Vercel stays on the last good frontend.

## Who runs it, and where

- **Who: the owner.** Only the owner can open the Render dashboard. Agents never see or handle the production database URL. Master guides the owner in chat, step by step, and checks the result.
- **Where: Render dashboard → the API web service → Settings → Start Command.** Render Free has no Shell, so the repair runs once at start, inside Render, using the database URL Render already holds.

## Steps for Release 15 (migration `20261211000100_delivery_zones`)

1. Copy the current Start Command into a note, exactly as it is.
2. Replace it with the line below, then ` && `, then the copied command:

   ```
   echo 'DO $$ BEGIN IF EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name = $m$20261211000100_delivery_zones$m$ AND finished_at IS NULL AND rolled_back_at IS NULL) THEN ALTER TABLE "CommerceOrder" DROP COLUMN IF EXISTS "deliveryZone", DROP COLUMN IF EXISTS "deliveryMinDays", DROP COLUMN IF EXISTS "deliveryMaxDays"; DROP TABLE IF EXISTS "DeliveryZone"; UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261211000100_delivery_zones$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
   ```

   - It changes something only while this migration is recorded as failed. Then it drops what the failed attempt left behind and marks the attempt rolled back, which is what `prisma migrate resolve --rolled-back` records.
   - Dropping the three new order columns loses nothing: they hold only nulls, because R15 never started.
   - In any other state it does nothing, so a restart with the line still in place is safe.
3. Save, then use Manual Deploy → "Deploy latest commit". The migrate step then applies the migration again.
4. If it fails again with the same P3018, the cause is not a passing glitch:
   - Keep the line in place.
   - Roll Render back to the last good deploy (Deploys → that deploy → Rollback). On that start, the line clears the failed attempt, and the older version's migrate step finds nothing to do.
   - Send the P3018 text to Backend.
5. When the API is live again, put the copied Start Command back and save.
6. Master checks the live site, then records the event and its cause.

## Before the next release with a migration

- A repair line names one migration's own tables and columns, so each new migration needs its own line, checked on a disposable copy before the push.
- Follow-up for Backend and DevOps:
  - Make new migrations repairable in one step by wrapping their SQL in `BEGIN;` … `COMMIT;`, so a failure leaves only the failed row behind.
  - Replace this hand-typed line with a reviewed `npm run` repair script.
