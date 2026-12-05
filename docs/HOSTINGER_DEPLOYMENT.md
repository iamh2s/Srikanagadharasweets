# Hostinger deployment runbook

**Status:** Draft for owner review. Nothing in this runbook has been executed. Merges, deployments, purchases, account sign-ups and DNS changes need the owner's explicit approval.
**Author:** DevOps agent, 2026-12-05. Written on `codex/hostinger-deploy` from `main` @ `83815b9`. At the last fetch `origin/main` was one commit ahead (`c1d33d0`).
**Scope:** Move Sri Kanagadhara Sweets from Vercel (storefront) and Render (API and PostgreSQL) to Hostinger Cloud Startup. The same steps are the template for later shops.

Throughout, `<shop>` is `srikanagadharasweets` and `<host>` is `srikanagadharasweets.shakshagroupllp.in`.

## 1. Decisions this runbook follows

| ID | Decision | By |
|---|---|---|
| H1 | Hostinger Cloud Startup. Managed Node.js web apps are deployed from GitHub through hPanel. There is no Docker and no always-on worker, and each request is limited to 120 s. | Owner, 2026-12-05 |
| H2 | Database: Hostinger MySQL. Hostinger's support pages say Web and Cloud plans run MariaDB. Confirm the version with `SELECT VERSION();` in phpMyAdmin. | Owner |
| H3 | Redis: Upstash pay-as-you-go with a spending cap, nearest region, one database per shop. | Owner |
| H4 | Cloudflare free plan in front. One domain, `shakshagroupllp.in`, with one first-level subdomain per shop. | Owner |
| D3 | The payment reconciler and notification jobs run as 1-minute cron jobs only. | Master (delegated) |
| D4 | The storefront and the API share one origin per shop. No CORS. | Master (delegated) |
| D5 | `TRUSTED_PROXY_IPS` lists only the Hostinger hop. When the per-shop origin-lock header verifies, the server takes the client IP from `CF-Connecting-IP`. A request without the header gets 403, except signature-verified webhooks. | Master (delegated) |

## 2. Blockers before any production cutover

| # | Blocker | Owner | Done when |
|---|---|---|---|
| B1 | Hostinger written confirmation of two things: Node.js **24.2 or newer** for web apps and cron, and **1-minute Node.js cron** on Cloud Startup. The docs list Node 18, 20, 22 and 24 and the `* * * * *` schedule. They don't state the 24.x minor version, or that 1-minute cron works for Node.js jobs. | Owner | The written answer is on file and the §3 step 4 check prints `true`. |
| B2 | **PostgreSQL → MariaDB port.** Five parts of the stack only run on PostgreSQL: the Prisma schema (`provider = "postgresql"`, `@db.Uuid`, `@db.Timestamptz`), the env check (`DATABASE_URL` must be `postgres://`), the driver (`@prisma/adapter-pg`, `pg`), raw SQL in 8 files under `server/infrastructure/` and `server/reconcileCatalog.ts` (`::uuid` and `::date` casts, `ON CONFLICT`, `RETURNING`, `FOR UPDATE SKIP LOCKED`), and the PostgreSQL migration history. The port needs a MariaDB baseline migration, CI on MariaDB, and a timed rehearsal of the data copy from Render PostgreSQL. | Database + Backend | All suites pass on the Hostinger MariaDB version and the data copy has been rehearsed. |
| B3 | **Express serves the storefront** with the routes and headers in §5. Today `server/app.ts` serves only the API, and the helmet defaults differ from `vercel.json`. | Backend with Frontend. Coordinate the routing change with QA. | The §5 checks pass on staging. |
| B4 | **D5 client-IP handling.** Behind Cloudflare and the Hostinger proxy, Node may see only the proxy hop, or a socket with no address. Then every customer shares one API rate-limit bucket and one sign-in bucket (`'unknown'`). | Backend + Security | On staging, two clients on different networks get separate rate-limit keys. |
| B5 | **Run-once payment reconciler.** `server/reconcilePayments.ts` loops forever with a 60 s sleep. Cron starting it every minute would pile up about 30 copies before Hostinger kills each one at 30 minutes. It also refuses to start unless `PAYMENT_TEST_DATA=1`, which only loopback development allows. Production payments therefore stay behind owner gate 4C. | Backend. Payments need owner approval. | One run of the script does one pass and exits. |
| B6 | **Silent no-op scripts.** On a Node version without `import.meta.main`, scripts guarded by `if (import.meta.main)` exit 0 and do nothing. That affects `server/reconcileCatalog.ts` on `main`, and `server/provisionAdmin.ts` in an uncommitted edit on `codex/multiple-super-admins`. | Backend | Node 24.2 or newer is confirmed (B1), or the scripts fail loudly. |
| B7 | **The build needs devDependencies.** `npm run build` uses `typescript`, `vite` and `prisma`, which are devDependencies. Hostinger injects env vars at build time as well, so `NODE_ENV=production` may make the install skip them. The docs don't say which install command runs. | DevOps | The first staging build log shows `tsc`, `vite build` and `prisma generate` succeeding. Fallback to test: set `NPM_CONFIG_INCLUDE=dev`. |

## 3. Hostinger site setup (one website per shop)

1. In hPanel, go to **Websites → Add Website → Node.js web app** and connect the GitHub repository. Give the Hostinger GitHub app access to this repository only.
2. Use these settings:

   | Setting | Value |
   |---|---|
   | Framework preset | Express, or Other if Express isn't offered |
   | Branch | `production`, not `main`. Hostinger redeploys on every push to the connected branch (§9). |
   | Node version | 24, after B1 |
   | Package manager | npm (detected from `package-lock.json`) |
   | Build command | `npm run build`. This runs `tsc -b`, `vite build`, `prisma generate` and the API compile. |
   | Output directory | Keep the preset default. After the first deploy, confirm the release folder contains both `dist/` and `server/dist/`. |
   | Entry file | `server/dist/server/index.js`. For Express and Other it is relative to the repository root. |
   | HOST, PORT | Leave unset. Hostinger routes requests to the Node process. If `/health/live` fails on staging, check the runtime logs for a port binding error. |

3. **Pull request previews.** Hostinger builds a temporary preview subdomain for each pull request. Turn previews off for production sites unless Hostinger confirms that previews don't receive the site's environment variables. Otherwise a preview runs unreviewed code with the production database and keys.
4. **Node check.** Run this over SSH, or as a one-off cron job:
   ```sh
   echo 'console.log(process.version, import.meta.main)' > ~/node-check.mjs
   /opt/alt/alt-nodejs24/root/bin/node ~/node-check.mjs   # expect v24.x (24.2 or newer) and true
   ```
   Then add `"engines": { "node": ">=24.2 <25" }` to `package.json`. The coordinating thread assigns that edit, because `package.json` is a shared manifest. CI already uses Node `24.22.1`.
5. **Platform limits to design around:**
   - Each request is limited to 120 s.
   - Dependency install and the build each have 15 minutes, and Hostinger keeps the last 10 build logs.
   - Each website runs one Node process. It stops when idle and starts again on the next request.
   - The plan-wide NPROC limit counts every process and thread across all websites and cron jobs. Hitting it returns 503. Check usage per shop over SSH with `ps -eLf | grep -c '[n]ode'`.

## 4. Environment variables (names only)

Set these in hPanel under **Environment variables**. Saving them redeploys the site. Hostinger injects them at **build time and at runtime**. Keep every value in the owner's password manager too, not only on Hostinger. See also [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md).

| Group | Names | Notes |
|---|---|---|
| Runtime core | `NODE_ENV=production`, `APP_MODE=foundation`, `DATABASE_URL`, `REDIS_URL`, `CATALOG_SOURCE`, `POSTGRES_ADMIN_ENABLED` | `REDIS_URL` uses `rediss://` (Upstash TLS). After B2, `DATABASE_URL` points at Hostinger MariaDB, and the two `POSTGRES`-named settings may be renamed. |
| Identity | `FIREBASE_PROJECT_ID`, `SUPER_ADMIN_UID`, `AUTH_ORIGIN=https://<host>`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` | `GOOGLE_APPLICATION_CREDENTIALS` is the absolute path to the Firebase service-account JSON file. Upload that file outside `public_html` and outside the `hbuilds` release folders, because deploys replace them. Set it to `chmod 600`. Use one service account per shop and environment. |
| Media | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | |
| Proxy (D5) | `TRUSTED_PROXY_IPS`, plus the origin-lock secret whose name Backend sets in B4 | |
| Payments (after gate 4C) | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Leave unset until payments are approved. |
| Storefront build (public) | `VITE_SITE_URL=https://<host>`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MEASUREMENT_ID`, `VITE_FIREBASE_ANALYTICS`, `VITE_CATALOG_API_ENABLED`, `VITE_INQUIRY_INBOX`, `VITE_POSTGRES_CHECKOUT`, `VITE_MEDIA_ORIGIN`, `VITE_STORE_CONTACT_EMAIL` | These are bundled into public JavaScript, so never give a secret a `VITE_` name. Copy the values from the Vercel project. `VITE_SITE_URL` sets the canonical URLs; without it they fall back to `srikanagadharasweets.vercel.app`. |
| Operator shell only | `DIRECT_URL`, `CATALOG_RECONCILE_DATABASE_URL` | Set these in an SSH session or a cron `--env-file`, not on the website. |
| Never in production | `LOCAL_FIREBASE_ADMIN`, `ORDER_TEST_DATA`, `PAYMENT_TEST_DATA`, `COMMERCE_TEST_DATA`, `FIREBASE_AUTH_EMULATOR_HOST`, `REFERENCE_NOTIFICATIONS`, `CATALOG_DB_PATH`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `VITE_LOCAL_FIREBASE_ADMIN`, `FOUNDATION_PG_PASSWORD` | Preview, local or test settings only. |

Security notes:
- Secrets are present while dependencies install, so any dependency install script can read them. The guards are the committed lockfile, the CI `npm audit` gate and review of lockfile changes.
- Hostinger may give one database user full privileges on its database. If hPanel can't create a second, DML-only user, the API runs with schema-change rights. In that case the owner records it as an accepted risk.

## 5. One origin for the storefront and the API (D4, B3)

Express handles everything, in this order. The rules mirror today's `vercel.json`:

1. `/api/*` and `/health/*` go to the API, unchanged.
2. A request that matches a file in `dist/` gets that file. Hashed `/assets/*` files get `Cache-Control: public, max-age=31536000, immutable`. HTML gets `Cache-Control: no-cache`.
3. Pre-rendered folders serve their `index.html` **without a trailing-slash redirect**. For example, `/about` returns `dist/about/index.html` with 200. Note that `express.static` redirects to `/about/` by default.
4. The private SPA routes return `dist/private.html` with 200: `adminofkanagadhara` and below, `account` (`orders`, `orders/<id>`, `addresses`, `wishlist`), `cart`, `checkout`, `payment/status`, `order-status`, `track-order`, `orders/<id>/confirmation`, `search`, `maintenance`, `500`, `products/<slug>` and `sweets/<category>[/<slug>]`.
5. `/festival/<name>` returns `dist/festival-preorders/index.html`.
6. Anything else returns `dist/404.html` with status 404.

**Headers.** Move the policy from `vercel.json` into server code, so it has one source and is tested. Helmet's defaults differ from today's live headers in four places, so set these explicitly:

| Header | Value | Helmet default it replaces |
|---|---|---|
| `Content-Security-Policy` | Copy each directive from `vercel.json`, including Turnstile, Firebase, Google, GTM and Razorpay. | `script-src 'self'`, which breaks sign-in and checkout |
| `Cross-Origin-Opener-Policy` | `same-origin-allow-popups` | `same-origin`, which breaks Firebase popup sign-in |
| `X-Frame-Options` | `DENY` | `SAMEORIGIN` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | `no-referrer` |
| `X-Robots-Tag` | `noindex, follow` when the query has `q`, `sort` or `wishlist` | none |

`Permissions-Policy` is already set in `server/app.ts`. HSTS is already on in production.

**Cloudflare settings for the zone:**
- Turn off Rocket Loader. It injects scripts that the CSP blocks.
- Add a Cache Rule that bypasses the cache for `/api/*` and `/health/*`.

**Acceptance checks on staging:**
```sh
curl -sI https://<staging-host>/ | grep -iE 'content-security-policy|cross-origin-opener|x-frame|referrer-policy|strict-transport'
curl -s -o /dev/null -w '%{http_code}\n' https://<staging-host>/about          # 200, no redirect
curl -s -o /dev/null -w '%{http_code}\n' https://<staging-host>/no-such-page   # 404
curl -sI 'https://<staging-host>/?q=ladoo' | grep -i x-robots-tag              # noindex, follow
```
Also run `tests/seo.test.mjs` and the browser checkout test against the staging build.

## 6. Cloudflare DNS and TLS

1. Add `shakshagroupllp.in` to Cloudflare (free) and set the registrar's nameservers to Cloudflare.
2. For each shop, add an `A` record from the shop name to the server IP that hPanel shows for the website. Add `AAAA` too if hPanel gives an IPv6 address. Set the record to **Proxied**.
3. Under **SSL/TLS**, choose **Full (strict)**. Never use Flexible: it causes redirect loops and leaves the origin leg unencrypted.

   The origin needs a certificate Cloudflare trusts. Use one of these two options:
   - **Cloudflare Origin CA certificate**, installed through hPanel's custom SSL. Check that Cloud Startup allows custom certificates.
   - **Hostinger free SSL.** Issue it while the record is DNS-only, then switch the record to Proxied. Renewals work through the proxy while the current certificate is valid. If a certificate expires, Cloudflare shows error 526, and the uptime monitor catches it.
4. Turn on **Always Use HTTPS** and set the minimum TLS version to 1.2.
5. Universal SSL only covers `shakshagroupllp.in` and `*.shakshagroupllp.in`. Name staging hosts one level deep, for example `<shop>-staging.shakshagroupllp.in`, not `staging.<shop>.shakshagroupllp.in`.
6. Set up the D5 origin lock. Under **Rules → Transform Rules → Modify Request Header**, set the origin-lock header to that shop's secret where the hostname equals `<host>`. To rotate the secret, change the Hostinger value and the Cloudflare value together.

## 7. Cron jobs (D3)

Create cron jobs under the website's **Advanced → Cron Jobs**. Hostinger's limits:
- Jobs run in UTC.
- A job is killed after 30 minutes.
- A command is at most 255 characters and can't contain `%`.
- Jobs don't receive the site's environment variables. Load them with `--env-file`, which needs Node 20.6 or newer.

Command shape, using the paths from Hostinger's example (check them over SSH):
```
/opt/alt/alt-nodejs24/root/bin/node --env-file=/home/<user>/domains/<host>/hbuilds/config/.env /home/<user>/domains/<host>/hbuilds/current/nodejs/server/dist/server/<job>.js
```

| Job | Schedule (UTC) | Status |
|---|---|---|
| Payment reconciler | `* * * * *` | Blocked by B5 and gate 4C. The run-once version must finish in well under 60 s. Concurrent runs are safe: `reconcileDue` claims rows with `FOR UPDATE SKIP LOCKED`, and that locking behaviour must survive the MariaDB port. |
| Notifications | `* * * * *` | No production job exists yet. `server/referenceNotifications.ts` runs only in preview mode with SQLite. Add a cron entry when Backend ships a database-backed run-once job. |
| Database backup | `30 20 * * *` (02:00 IST) | See §8. |

Don't use Hostinger's alternative of a cron that curls a protected route. It is subject to the 120 s request limit and exposes a trigger endpoint.

## 8. Database backups: daily, copied off Hostinger, restore tested

Hostinger's own backups stay on Hostinger. This adds an encrypted copy that the owner controls elsewhere.

1. **Choose the target (owner decision):** Cloudflare R2 or Backblaze B2. Prefer a key that can write objects but not delete them (B2 application keys support this), plus bucket versioning or object lock, so a compromised Hostinger account can't erase the backups. Expire objects after 35 days.
2. **Prepare the server.** Create a GPG key pair on the owner's machine and copy only the public key to Hostinger. The server can encrypt backups but never decrypt them. Keep the database login in `~/ops/db.cnf` with mode 600, so the password never appears in `ps`.
3. **Install the template script** `~/ops/backup-db.sh` (mode 700), stored outside the release folders. It is untested: run it on staging first and check that `mariadb-dump` (or `mysqldump`), `gzip`, `gpg` and `curl` 7.75 or newer exist on the host.
   ```bash
   #!/bin/bash
   set -euo pipefail
   umask 077
   . "$HOME/ops/backup.env"   # SHOP DB_NAME BACKUP_KEY_ID S3_ENDPOINT S3_BUCKET S3_REGION S3_KEY_ID S3_SECRET HEARTBEAT_URL
   out="$HOME/ops/tmp/$SHOP-$(date -u +%Y%m%dT%H%MZ).sql.gz.gpg"
   mariadb-dump --defaults-extra-file="$HOME/ops/db.cnf" --single-transaction --routines --triggers "$DB_NAME" \
     | gzip | gpg --batch --yes --trust-model always -r "$BACKUP_KEY_ID" -e -o "$out"
   curl -fsS --aws-sigv4 "aws:amz:$S3_REGION:s3" --user "$S3_KEY_ID:$S3_SECRET" -T "$out" "$S3_ENDPOINT/$S3_BUCKET/$SHOP/${out##*/}"
   rm -f "$out"
   curl -fsS "$HEARTBEAT_URL" > /dev/null
   ```
   The cron command is `/bin/bash /home/<user>/ops/backup-db.sh >> /home/<user>/ops/backup.log 2>&1`. The `%` characters live inside the script, because Hostinger rejects them in the cron command.
4. **Restore drill.** Do this monthly and before cutover, on an operator machine with Docker and an encrypted disk. The backup is real customer data, so restore it only into an isolated, throwaway database and destroy it afterwards, as [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) requires.
   1. Download the newest object using a read key that is kept off Hostinger.
   2. Run `gpg -d <file> | gunzip > restore.sql`.
   3. Start a throwaway database: `docker run -d --name sks-restore -e MARIADB_ROOT_PASSWORD=<throwaway> -p 127.0.0.1:53306:3306 --tmpfs /var/lib/mysql mariadb:<Hostinger version>`.
   4. Create a `restore_check` database and load `restore.sql` into it.
   5. Compare table counts and the newest order and enquiry timestamps with production at backup time.
   6. Record the date, the backup object, the elapsed time and the result.
   7. Run `docker rm -f sks-restore` and delete `restore.sql`.
5. **Not backed up:**
   - Upstash Redis holds rate-limit counters and session state. Losing it only signs people out.
   - Media lives on Cloudinary.
   - Keep env values and the Firebase key file in the owner's password manager.

## 9. Release flow

1. A pull request runs the `verify` job in `.github/workflows/security.yml`.
2. The owner merges to `main`, which runs `verify` again on the merge commit.
3. The owner fast-forwards `production` to a `main` commit whose `verify` run passed: `git push origin <sha>:refs/heads/production`. Hostinger then builds and deploys it.
4. Protect the `production` branch: require the `verify` check and block force-pushes and deletion.
5. **Migrations** must stay additive (expand, then contract), so an instant rollback can run on the newer schema. Before relying on either way of running them, confirm on staging:
   - **(a) In the build:** a `build:hostinger` script runs `npm run build` and then `prisma migrate deploy`. This only works if Hostinger's build environment can reach the database.
   - **(b) Over SSH, from a server-side checkout of the target SHA,** before fast-forwarding `production`: `PATH=/opt/alt/alt-nodejs24/root/bin:$PATH node --env-file=<migration env> --run db:migrate`.

## 10. Monitoring and alerts

The owner picks the providers. No account sign-ups are made by agents.

| Check | Setting | Why |
|---|---|---|
| Uptime: `https://<host>/health/ready` | Every 5 min, alert after 2 failures | Covers the database, Redis and TLS (526). It also keeps the idle process warm. |
| Uptime: `https://<host>/` keyword check | Every 5 min | The storefront HTML is served. |
| Backup heartbeat | Alert if no ping in 26 h | Catches a silent backup failure. |
| Reconciler heartbeat (after B5) | Alert if no ping in 5 min | Catches a silent cron failure. |
| Upstash budget alert | Below the spending cap | The rate limiter fails **closed**: if the cap is reached or Upstash is down, every API request is rejected. |
| Hostinger usage | Weekly: CPU, RAM, NPROC, disk and inodes | Keep disk and inodes under 80%, or Hostinger keeps no rollback deployments. |
| Runtime logs | After each deploy | In production the app writes JSON lines with request IDs. Ask Hostinger about log retention. |

Pre-launch reminder: the owner deferred analytics (Microsoft Clarity and GA4) to the final pre-launch stage. Adding them needs CSP changes in §5.

## 11. Rollback

| Situation | Action | Time |
|---|---|---|
| Bad release | hPanel → **Deployments → Roll back**. Switches back instantly to one of the last 2 successful deployments, if disk and inodes are under 80%. | About 1 min |
| Older than 2 releases | `git revert` on `main`, wait for `verify`, then the owner fast-forwards `production`. Never force-push `production`. | One build |
| Bad environment value | Fix it in hPanel. Saving redeploys. | One build |
| Data corruption | Stop writes, restore the latest backup into a **new** database, then point `DATABASE_URL` at it. Writes made since that backup are lost, so the owner decides. | Restore time |
| Failed cutover | §12, rollback path | Minutes |

Never run down-migrations in production.

## 12. Cutover order: Render and Vercel to Hostinger

The store lives on `srikanagadharasweets.vercel.app` today, so **no existing DNS record changes**. The redirect, not DNS, controls how fast customers move. Keep the new records Proxied: Cloudflare answers with its own IPs, so a later origin move takes effect at the edge without waiting for client TTLs. If a record ever has to be DNS-only, lower its TTL to 300 s at least one old-TTL period before changing it.

1. **Preparation.**
   - Close blockers B1 to B7.
   - Bring up staging on `<shop>-staging.shakshagroupllp.in`. Give it fictional data and its own Upstash database, Firebase project and Turnstile widget.
   - Pass the §5 checks.
   - Run the backup job and a restore drill on staging.
   - Switch on the monitors.
2. **T-2 days.** Rehearse the PostgreSQL → MariaDB copy into an isolated copy, under the restore-drill rules. Time it: that sets the length of the write freeze.
3. **T-1 day.** Create the production website, database, Upstash database and env vars. Point `production` at the verified SHA and apply migrations. Add the proxied DNS record. Add a Cloudflare custom rule that blocks every IP except the owner's and the testers' until go-live.
4. **T0, in a low-traffic window (IST):**
   1. Announce the window and freeze writes on Render with the owner's chosen mechanism, for example the maintenance page or disabling enquiries and admin edits.
   2. Copy the final data from Render PostgreSQL to Hostinger MariaDB. Verify per-table row counts and the newest timestamps.
   3. From an allowed IP, smoke-test the storefront pages, customer sign-in, Super Admin sign-in with Turnstile, an enquiry, an admin edit and `/health/ready`.
   4. Add `<host>` to the Firebase Auth authorized domains (and the Google OAuth origins if used) and to the Turnstile widget hostnames. Update the Razorpay webhook URL too, if payments are live.
   5. Remove the Cloudflare block rule.
   6. Deploy the Vercel redirect: every path on `srikanagadharasweets.vercel.app` goes to the same path on `<host>` with **308**, so API POSTs from open tabs keep their method.
   7. Watch for 60 minutes (§10). The owner decides go or no-go.
5. **T+1 to T+14 days.**
   - Keep the Render stack frozen and the redirect in place.
   - Submit the new sitemap in Search Console.
6. **From T+14 days (owner):**
   - Decommission the Render service and its PostgreSQL after archiving a final backup.
   - Keep the Vercel redirect deployment running for SEO.
   - Revoke the Render and Vercel API tokens and delete their GitHub secrets.
   - Rotate the secrets that lived on Render: the Firebase service-account key, the Turnstile secret and the Cloudinary secret.

**Rollback path during steps 4 and 5:**
1. Roll Vercel back to the previous production deployment, which removes the redirect.
2. Unfreeze Render.
3. Copy back any orders or enquiries written on Hostinger after go-live. The short watch window keeps these few.

## 13. CI workflow and the four release branches (proposal, nothing merged)

`codex/admin-release-preflight`, `codex/catalog-source-cutover`, `codex/enable-production-enquiries` and `codex/redeploy-postgres-catalog` each edit `.github/workflows/security.yml`.

**What they are:**
- Three add a one-shot operator job gated on `github.ref == 'refs/heads/codex/<branch>'`, the repository owner as actor and a fixed `inspect_sha` value. These are `catalog-source-cutover`, `enable-production-enquiries` and `redeploy-postgres-catalog`.
- `admin-release-preflight` instead replaces the shared `inspect-stage` job's Vercel inspector with a Render migration and backup preflight. It is the only branch that would change `main`'s behaviour if merged.
- `enable-production-enquiries` and `redeploy-postgres-catalog` also rewrite `scripts/release-production.mjs` in different ways, so they conflict with each other. Both pin the app checkout to `e0b33b0`.
- All four target Render and Vercel, so all four become obsolete at cutover.

**Proposal:**
1. **Merge none of them into `main`.** A `workflow_dispatch` run uses the workflow file from the branch it is dispatched on. So each job still runs from its own branch, and merged into `main` it would be dead code. The owner or master confirms which ones still need to run before cutover. Run history wasn't available here because `gh` isn't installed.
2. Keep `security.yml` and its `workflow_dispatch` trigger on `main` until those branches are retired. GitHub only offers a dispatch for workflows that exist on the default branch.
3. Leave the branches in place. The owner archives them after cutover. Agents never delete branches.
4. At cutover, the DevOps agent, as the single editor of `security.yml`, makes one edit on `main`:
   - Remove the `inspect-stage` and `release` jobs, and the `release-production.mjs` check and test steps.
   - Keep `verify` and its `sri-kanagadhara-production` concurrency habit.
   - Add no deploy job: Hostinger pulls from `production`, and the owner advances that branch.
   - After B2, replace the CI `postgres:17` service with MariaDB at Hostinger's version.

## 14. Retire after cutover

| Item | Why | When |
|---|---|---|
| `scripts/release-production.mjs`, with `tests/release-smoke.test.mjs`, which imports it | Render and Vercel release orchestration | With the §13 edit |
| `scripts/inspect-vercel-stage.mjs` | Vercel-only staged deployment check | With the §13 edit |
| `vercel.json` | The headers move to Express (§5). Replace it with a redirect-only configuration for the old hostname. | At cutover |
| `scripts/inspect-render-admin-release.mjs`, `scripts/catalog-source-cutover.mjs` | Render-only. They exist only on their branches. | With the branches |
| GitHub secrets `RENDER_API_KEY`, `RENDER_SERVICE_ID`, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | No longer used. Revoke them at the providers too. | T+14 days |
| Render and Vercel sections in `README.md`, `read.md` and `docs/ENVIRONMENT_VARIABLES.md` | They would drift from reality | After cutover |

## 15. Questions for Hostinger (owner to send)

1. Which Node 24.x minor version runs web apps and cron? Is it 24.2 or newer?
2. Is every-minute (`* * * * *`) cron allowed for Node.js jobs on Cloud Startup?
3. Which MariaDB version and `max_user_connections` limit apply? Can hPanel create a second, DML-only user?
4. Can the build environment reach the site's database? Which install command does the build run, and are devDependencies installed?
5. Do pull request previews receive the site's environment variables? Can previews be turned off?
6. How do requests reach the Node process (TCP or socket)? From which hop address? Does the proxy add `X-Forwarded-For`?
7. What is the NPROC limit on Cloud Startup, and how long are runtime logs kept?
8. Is SSH available? Can a Cloudflare Origin CA certificate be installed as custom SSL?

## Sources

- Hostinger Node.js docs: [build settings](https://docs.hostinger.com/node.js/build-settings), [creating an app](https://docs.hostinger.com/node.js/creating-an-app), [overview](https://docs.hostinger.com/node.js/overview), [environment variables](https://docs.hostinger.com/node.js/environment-variables), [deployments](https://docs.hostinger.com/node.js/deployments)
- Hostinger limits and cron: [Node.js limits for Web and Cloud plans](https://www.hostinger.com/support/hostinger-node-js-limits-for-web-and-cloud-plans/), [cron jobs for Node.js websites](https://www.hostinger.com/support/how-to-run-cron-jobs-for-node-js-websites-at-hostinger/), [cron jobs](https://docs.hostinger.com/websites/cron-jobs), [how many cron jobs](https://www.hostinger.com/support/1583765-how-many-cron-jobs-can-you-set-up-in-hostinger/)
- Hostinger databases: [check the database version](https://www.hostinger.com/support/how-to-check-your-database-version-in-phpmyadmin-at-hostinger/), [database system used](https://www.hostinger.com/support/?p=1583)
