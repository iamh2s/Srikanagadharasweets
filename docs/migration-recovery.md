# Recovering from a failed database migration on Render

Status: written for R15-5 (auditor, 11 Dec 2026) before Release 15. It applies to every release whose Render start command runs `npm run db:migrate` first. The auditor reviewed it on 11 Dec. Steps 2 and 4 carry that review's two changes: Prisma's lock in the line, and a specific-commit deploy instead of Render's rollback.

Dry-runs (11 Dec, throwaway Postgres 17 databases holding live R14's migrations; the first three results were rehearsed again with the locked line below, with the same results):
- A forced failure at the ALTER gave P3018, then P3009.
- The repair line plus `npm run db:migrate` applied R15 again (run with bash).
- Run again after that success, it changed nothing and kept a saved charge (run with sh).
- With the line kept and the R14 code deployed (step 4), R14 started, with the R15 leftovers gone.
- The auditor's race test: a line without the lock, run while a migrate step was still running, dropped the new table right after that step finished. The next start found nothing to apply, so R15 would have started without its table. With the lock, the line waited for the migrate step and then changed nothing.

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
   echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name = $m$20261211000100_delivery_zones$m$ AND finished_at IS NULL AND rolled_back_at IS NULL) THEN ALTER TABLE "CommerceOrder" DROP COLUMN IF EXISTS "deliveryZone", DROP COLUMN IF EXISTS "deliveryMinDays", DROP COLUMN IF EXISTS "deliveryMaxDays"; DROP TABLE IF EXISTS "DeliveryZone"; UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261211000100_delivery_zones$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
   ```

   - It first takes Prisma's migration lock (72707369, the key `prisma migrate deploy` holds for its whole run). If a migrate step is still running, the line waits for it, then acts on the record that step left.
   - It changes something only while this migration is recorded as failed. Then it drops what the failed attempt left behind and marks the attempt rolled back, which is what `prisma migrate resolve --rolled-back` records.
   - Dropping the three new order columns loses nothing: they hold only nulls, because R15 never started.
   - In any other state it does nothing, so a restart with the line still in place is safe.
3. Save, then use Manual Deploy → "Deploy latest commit". In the deploy log, `Script executed successfully.` comes before the migrate output, and the migrate step then applies the migration again.
4. If it fails again with the same P3018, the cause is not a passing glitch. Go back to the last good version:
   - Keep the line in place.
   - Use Manual Deploy → "Deploy a specific commit" with the last good commit. For R15 that is `69a8588206e7d2adc45f506582806bb16cd7d831` (Release 14). This deploy uses the current Start Command, so the line clears the failed attempt, and the older version's migrate step finds nothing to do.
   - Check the deploy log for `Script executed successfully.` before the migrate output.
   - Don't use the Rollback button on an old deploy. A rollback reuses that deploy's own Start Command, which has no line, so its start stops at P3009 and never goes live.
   - Send the P3018 text to Backend.
5. When the API is live again, put the copied Start Command back and save. The release job refuses to release while the Start Command differs from the documented one, so a forgotten step 5 stops the next release before it deploys.
   - After saving, open the service's Events page. If a deploy started on its own, cancel it while it is still building, before its start command runs. After a step 4 return, the latest commit is still the failing release: a deploy of it without the line fails again, and the next restart of the older version then stops at P3009.
6. Master checks the live site, then records the event and its cause.

## Before the next release with a migration

- A repair line names one migration's own tables and columns, so each new migration needs its own line, checked on a disposable copy before the push.
- In every repair line, the DO block starts with `PERFORM pg_advisory_xact_lock(72707369);`.
- A line may mark an attempt rolled back only when the migration's objects are gone. If its SQL committed but the attempt was never recorded finished, marking it rolled back makes the next start apply it again and stop at P3018 (42P07, already exists), then P3009. That state needs the finished mark instead, which is what `prisma migrate resolve --applied` records.
- Follow-up for Backend and DevOps:
  - Make new migrations repairable in one step by wrapping their SQL in `BEGIN;` … `COMMIT;`, so a failure leaves only the failed row behind.
  - Replace this hand-typed line with a reviewed `npm run` repair script.

## Customer data deletion (migration `20261214000100_customer_erasure`)

- **Repair line:** use the line in docs/customer-data-deletion-spec.md §9, copied from that file and not retyped. It uses steps 1–6 above, with the line in step 2. The migration is one BEGIN/COMMIT, so the line decides on `CustomerErasureGate` alone. It marks a committed attempt finished, marks a failed one rolled back, and changes nothing otherwise. Rehearsed on 14 Dec on throwaway Postgres 17 databases at R17's migrations, each holding sample customers, orders, WhatsApp rows, a paid delivery quote and an enquiry:
  - failed before COMMIT: a failed row and no partial schema, then P3009, then the line, then a clean deploy;
  - committed but not recorded finished: the line waited for a 20-second holder of lock 72707369, then marked the attempt finished, and the next deploy had nothing to apply;
  - healthy: no change.
  - The sample rows were byte for byte the same afterwards, every time.
- **After any database restore** (a provider restore, a point-in-time recovery, or loading a dump): start the API and check the startup line `erasure_ledger reapplied=<n>` before reopening the site. Until that line appears, every `/api` route and `/health/ready` answer 503. `erasure_ledger waiting` means Redis can't be reached yet: the API keeps trying and serves nothing meanwhile. A Redis move must copy the set `sks:erasure:ledger`.

## Assorted sweets offer (migration `20261214000200_assorted_sweets_offer`)

- **What it does:** data only, no schema change. It archives the earlier published and default offers and adds the one
  published ASSORTED SWEETS offer, keyed on `seedKey` `assorted-sweets`. It is one BEGIN/COMMIT, so the new row exists
  only if the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM "SpecialOffer" WHERE "seedKey" = $k$assorted-sweets$k$) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261214000200_assorted_sweets_offer$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261214000200_assorted_sweets_offer$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the offer row is there, the migration committed: it marks the attempt finished. If not, it marks the attempt
    rolled back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## Offer order lines (migration `20261215000100_offer_order_lines`)

- **What it does:** schema only, additive. It adds the table `CommerceOrderOfferLine` and the column
  `CommerceOrder.offerPaise` (default 0) with its CHECK, and swaps the coupon copy's CHECK for one on the sweets part
  (docs/offer-checkout-spec.md §4, §9). It is one BEGIN/COMMIT, so the
  table exists only if the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($t$"CommerceOrderOfferLine"$t$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261215000100_offer_order_lines$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261215000100_offer_order_lines$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the table is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled
    back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## Cancel with refund (migration `20261229000100_cancel_refund`)

- **What it does:** schema only, additive. It adds the nullable columns `CommerceOrder.cancelRefundPaise` and
  `deliveryRefundedAt` with a CHECK each (docs/cancel-and-code-owners-spec.md). It is one BEGIN/COMMIT, so both exist only if the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($t$"CommerceOrder"$t$) AND attname = $c$cancelRefundPaise$c$ AND NOT attisdropped) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261229000100_cancel_refund$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261229000100_cancel_refund$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the column is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled
    back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## Codes for people (migration `20261229000200_code_owners`)

- **What it does:** schema only, additive. It adds the table `CouponPayout`, four nullable columns on `Coupon` and
  `CommerceOrder.couponSharePercent`, with their CHECKs and an index on `CommerceOrder.couponCode`
  (docs/cancel-and-code-owners-spec.md, part 2). It is one BEGIN/COMMIT, so the table exists only if the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($t$"CouponPayout"$t$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261229000200_code_owners$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261229000200_code_owners$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the table is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled
    back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## Bank details of a code's person (migration `20261229000300_code_owner_bank`)

- **What it does:** additive. It adds six nullable columns on `Coupon` and `CouponPayout.verifiedAt`, replaces the CHECK `Coupon_owner` and empties the
  unused column `steps` (docs/cancel-and-code-owners-spec.md, part 2). It is one BEGIN/COMMIT, so the columns exist only if
  the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($t$"Coupon"$t$) AND attname = $c$bankUpi$c$ AND NOT attisdropped) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261229000300_code_owner_bank$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261229000300_code_owner_bank$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the column is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled
    back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## E-mail address of a code's person (migration `20261229000400_code_owner_email`)

- **What it does:** additive. It adds `Coupon.ownerEmailKey` (unique) and `Coupon.ownerEmailVerifiedAt`, both nullable, a CHECK, and gives
  every saved address a random key (docs/cancel-and-code-owners-spec.md, part 2). It is one BEGIN/COMMIT, so the columns
  exist only if the migration committed.
- **Repair line:** use steps 1–6 above, with this line in step 2. Copy it from this file; don't retype it.

  ```
  echo 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($t$"Coupon"$t$) AND attname = $c$ownerEmailKey$c$ AND NOT attisdropped) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261229000400_code_owner_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261229000400_code_owner_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;' | npx prisma db execute --stdin
  ```

  - It takes Prisma's lock (72707369) first.
  - If the column is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled
    back, and the next deploy applies the migration again. Either way, it changes nothing unless this migration is
    recorded as failed.

## Descriptions of seven sweets (migration `20261231000100_sweet_descriptions`)

- **What it does:** data only, no schema change. It replaces 7 sweet descriptions, each only while the exact old text is
  there. It is one BEGIN/COMMIT, so a failure changes no text.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy
  before the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c "SELECT pg_advisory_xact_lock(72707369); UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = '20261231000100_sweet_descriptions' AND finished_at IS NULL AND rolled_back_at IS NULL;"
  ```

  - It takes Prisma's lock (72707369) first, in the same transaction as the update.
  - `UPDATE 1` means the failed attempt is now marked rolled back. `UPDATE 0` means this migration was not recorded as
    failed, and nothing changed.
  - No data check is needed first: even if the texts were already replaced, applying the migration again changes nothing.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## Number for new order messages (migration `20261231000200_order_alert`)

- **What it does:** additive. It adds the table `OrderAlert` and one more allowed value in the CHECK of
  `CommerceNotification.channel`. It is one BEGIN/COMMIT, so the table exists only if the migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($t$public."OrderAlert"$t$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261231000200_order_alert$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261231000200_order_alert$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the table is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled back,
    and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## Shop email for each paid order (migration `20261231000300_order_email`)

- **What it does:** additive. It adds one more allowed value (`MAIL_SHOP_ORDER`) to the CHECK of
  `CommerceNotification.channel`. It is one BEGIN/COMMIT, so the CHECK knows the value only if the migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($t$public."CommerceNotification"$t$) AND conname = $c$CommerceNotification_channel$c$ AND pg_get_constraintdef(oid) LIKE $l$%MAIL_SHOP_ORDER%$l$) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261231000300_order_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261231000300_order_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the CHECK knows the new value, the migration committed: it marks the attempt finished. If not, it marks the attempt
    rolled back, and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## The customer's order emails (migration `20261231000400_customer_email`)

- **What it does:** additive. It adds four more allowed values (`MAIL_CONFIRMED`, `MAIL_CANCELLED`, `MAIL_DISPATCH` and
  `ML_DC_…`) to the CHECK of `CommerceNotification.channel`. It is one BEGIN/COMMIT, so the CHECK knows them only if the migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($t$public."CommerceNotification"$t$) AND conname = $c$CommerceNotification_channel$c$ AND pg_get_constraintdef(oid) LIKE $l$%MAIL_CONFIRMED%$l$) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261231000400_customer_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261231000400_customer_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the CHECK knows the new values, the migration committed: it marks the attempt finished. If not, it marks the attempt
    rolled back, and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## Emails for each form message (migration `20261231000500_enquiry_mail`)

- **What it does:** additive. It adds the table `EnquiryMail` and the empty column `CustomerEnquiry.customerId`. It is one
  BEGIN/COMMIT, so the table is there only if the whole migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($t$public."EnquiryMail"$t$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261231000500_enquiry_mail$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261231000500_enquiry_mail$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the table is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled back,
    and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## The shop's email for a paid delivery charge (migration `20261231000600_delivery_paid_email`)

- **What it does:** additive. It adds one more allowed value (`MAIL_SHOP_DC`) to the CHECK of
  `CommerceNotification.channel`. It is one BEGIN/COMMIT, so the CHECK knows it only if the migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($t$public."CommerceNotification"$t$) AND conname = $c$CommerceNotification_channel$c$ AND pg_get_constraintdef(oid) LIKE $l$%MAIL_SHOP_DC%$l$) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20261231000600_delivery_paid_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20261231000600_delivery_paid_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the CHECK knows the new value, the migration committed: it marks the attempt finished. If not, it marks the attempt
    rolled back, and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## The email for a failed payment (migration `20270102000100_payment_failed_email`)

- **What it does:** additive. It adds one more allowed value (`MAIL_PAY_FAILED`) to the CHECK of
  `CommerceNotification.channel` and the empty column `CommercePayment.triedAt`. It is one BEGIN/COMMIT, so the CHECK knows it only if the migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass($t$public."CommerceNotification"$t$) AND conname = $c$CommerceNotification_channel$c$ AND pg_get_constraintdef(oid) LIKE $l$%MAIL_PAY_FAILED%$l$) THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20270102000100_payment_failed_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20270102000100_payment_failed_email$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the CHECK knows the new value, the migration committed: it marks the attempt finished. If not, it marks the attempt
    rolled back, and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.

## The delivery code (migration `20270102000200_delivery_code`)

- **What it does:** additive. It adds the table `DeliveryCode` and the column `CommerceOrder.deliveredAt` with its CHECK, and fills it on
  orders that were already sent with a person's share. It is one BEGIN/COMMIT, so the table is there only if the whole migration committed.
- **Where it runs:** on the VPS, not on Render, so steps 1–6 above do not apply. A failed migration stops the deploy before
  the switch to the new version: the version before it keeps serving. Every later deploy stops at P3009 until this line has run.
- **Repair line:** the owner runs it once on the server, as the admin user. Copy it from this file; don't retype it. For the
  test shop, write `sksstaging` in place of `sksprod`.

  ```
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 -d sksprod -c 'DO $$ BEGIN PERFORM pg_advisory_xact_lock(72707369); IF to_regclass($t$public."DeliveryCode"$t$) IS NOT NULL THEN UPDATE _prisma_migrations SET finished_at = now(), applied_steps_count = 1 WHERE migration_name = $m$20270102000200_delivery_code$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; ELSE UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = $m$20270102000200_delivery_code$m$ AND finished_at IS NULL AND rolled_back_at IS NULL; END IF; END $$;'
  ```

  - It takes Prisma's lock (72707369) first.
  - If the table is there, the migration committed: it marks the attempt finished. If not, it marks the attempt rolled back,
    and the next deploy applies the migration again. It changes nothing unless this migration is recorded as failed.
- **Then:** deploy the same SHA again ("Release to VPS", the same environment). If it stops again, send its text
  to Backend and don't repeat the line.
