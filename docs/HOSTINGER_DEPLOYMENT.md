# Hostinger deployment kit and runbook

**Status:** Draft for owner review. Nothing here has been run against Hostinger, Cloudflare or any other provider. Merges, deployments, purchases, account sign-ups and DNS changes need the owner's explicit approval.
**Author:** DevOps agent, 2026-12-05, on `codex/hostinger-deploy` from `main` @ `83815b9`. The kit's test results are in §0, §6 and §9.
**Scope:** Move Sri Kanagadhara Sweets from Vercel (storefront) and Render (API and PostgreSQL) to Hostinger Cloud Startup. Every later shop on `shakshagroupllp.in` uses the same kit.

## 0. The kit

Everything is parameterized per shop. No file in the kit holds a real secret.

| Parameter | Example | Meaning |
|---|---|---|
| `<shop>` | `srikanagadharasweets` | The shop's subdomain label. It also names the shop's operations folder. |
| `<host>` | `srikanagadharasweets.shakshagroupllp.in` | Public hostname |
| `<staging-host>` | `srikanagadharasweets-staging.shakshagroupllp.in` | Staging hostname, one level deep (§7.3) |
| `<user>` | `u123456789` | The hPanel SSH user |
| `<ops>` | `/home/<user>/ops/<shop>` | The shop's operations folder, outside every web root (§4) |

| File in `scripts/hostinger/` | Purpose | Tested |
|---|---|---|
| [`env.template`](../scripts/hostinger/env.template) | hPanel environment variables: names and example placeholders | Compared with `server/config/environment.ts` and `.env.example` |
| [`storefront.mjs`](../scripts/hostinger/storefront.mjs) | Reference Express code for the routing, headers and caching in §6 (blocker B3). Backend ports it into `server/`. | `check-site.sh` passes against it locally. Its CSP is byte-identical to `vercel.json`. |
| [`check-site.sh`](../scripts/hostinger/check-site.sh) | Acceptance checks for one shop: routing, headers, caching, files that must never be served, API smoke checks and the origin lock | Locally, and read-only against the live Vercel site (§6) |
| [`backup-db.sh`](../scripts/hostinger/backup-db.sh) and [`backup.env.template`](../scripts/hostinger/backup.env.template) | Daily dump → gzip → gpg to the owner's public key → a bucket or directory off Hostinger | `restore-test.sh`. The `s3://` upload is proven on staging (§9.1). |
| [`restore-db.sh`](../scripts/hostinger/restore-db.sh) | Decrypt a backup and load it into a new database. It refuses to overwrite one. | `restore-test.sh` |
| [`restore-test.sh`](../scripts/hostinger/restore-test.sh) | Backup and restore end to end on fictional data, in a throwaway MariaDB container | 10 of 10 checks pass on `mariadb:10.11` |

The scripts are bash; run them as `bash <script>`. `check-site.sh`, `restore-db.sh` and `restore-test.sh` run on the operator machine (Linux, macOS, or Git Bash on Windows). `backup-db.sh` runs on Hostinger from cron.

**Order of work for one shop:**
1. Owner security checklist (§12).
2. Hostinger website (§4) and its environment variables (§5).
3. Cloudflare (§7).
4. Backups and cron (§8, §9).
5. Monitors (§11).
6. Go-live (§13.1).

The first shop also needs the §3 blockers closed and the move in §13.2.

## 1. Decisions this runbook follows

| ID | Decision | By |
|---|---|---|
| H1 | Hostinger Cloud Startup. Managed Node.js web apps deploy from GitHub through hPanel. No Docker and no always-on worker, and each request is limited to 120 s. | Owner |
| H2 | Hostinger MySQL. Hostinger's support pages say Web and Cloud plans run MariaDB. Confirm with `SELECT VERSION();`. | Owner |
| H3 | Upstash Redis on pay-as-you-go with a budget cap, in the nearest region. One database and one token per shop. | Owner |
| H4 | Cloudflare free plan in front. One domain, `shakshagroupllp.in`, with one first-level subdomain per shop. | Owner |
| D3 | The payment reconciler and notification jobs run as 1-minute cron jobs only. | Master (delegated) |
| D4 | The storefront and the API share one origin per shop. No CORS. | Master (delegated) |
| D5 (revised) | `TRUSTED_PROXY_IPS` lists only the Hostinger proxy hop, never Cloudflare ranges. The server takes the client IP from `CF-Connecting-IP` only when the origin-lock header verifies. A request without the header gets 403, except signature-verified webhooks and the liveness path. This replaces the earlier Cloudflare-CIDR variant. | Master (delegated) |
| OL | Origin lock. Each shop gets one `ORIGIN_LOCK_SECRET`, random and long, held only in hPanel and in that shop's Cloudflare Transform Rule. Production startup fails without it. The only exempt liveness path is the existing `GET /health/live`, which returns a fixed `{"status":"ok"}`. Rotation has no overlap period. | Master (delegated) |

## 2. Owner decisions still open

| # | Decision | What the kit assumes until then |
|---|---|---|
| O1 | Backup bucket provider: Cloudflare R2 or Backblaze B2. The owner creates the account. | Any S3-compatible bucket (`DEST=s3://…`) |
| O2 | Uptime and alert provider. The owner creates the account. | Any provider with 5-minute HTTP and keyword checks, heartbeat monitors and certificate-expiry alerts |
| O3 | One Hostinger account for all shops, or several (§12.2) | Separate accounts for any shop with live payments or a different legal owner |
| O4 | Origin-lock rules past 10 hosts. Cloudflare Free allows 10 active Transform Rules, and each shop host and each staging host needs its own rule. | Past 10 hosts, use one zone-wide rule and one secret for every shop on the account (DK-5, §7.4). They already share an OS user (§12.2). Or upgrade the zone to Pro. |
| O5 | One Firebase project for all shops, or one per shop (M-H2) | No change until decided |
| O6 | Payments go live (gate 4C) | Off, with the Razorpay variables unset |
| O7 | How writes are frozen at cutover | The maintenance page |

## 3. Blockers before any production cutover

| # | Blocker | Owner | Done when |
|---|---|---|---|
| B1 | Hostinger's written answers to §16 questions 1, 2, 6, 7 and 8: Node 24.2 or newer, 1-minute CLI cron, the proxy hop and header forwarding, OS isolation between sites, and the web-root layout. | Owner | The answers are on file, and the §4 pre-flight prints the expected values. |
| B2 | **PostgreSQL → MariaDB port.** Five parts of the stack only run on PostgreSQL. They are the Prisma schema (`provider = "postgresql"`, `@db.Uuid`, `@db.Timestamptz`) and the env check (`DATABASE_URL` must be `postgres://`). They are also the driver (`@prisma/adapter-pg`, `pg`) and the raw SQL in 8 files under `server/infrastructure/` and `server/reconcileCatalog.ts` (`::uuid` and `::date` casts, `ON CONFLICT`, `RETURNING`, `FOR UPDATE SKIP LOCKED`). The last is the PostgreSQL migration history. The port needs a MariaDB baseline migration, the owner protections from H-4, CI on MariaDB and a timed rehearsal of the data copy from Render PostgreSQL. | Database + Backend | Every suite passes on Hostinger's MariaDB version, and the data copy has been rehearsed. |
| B3 | **Express serves the storefront** (D4). The reference implementation is `scripts/hostinger/storefront.mjs` (§6). Backend ports it into `server/` and wires it into `server/app.ts`, and coordinates the routing change with QA. | Backend with Frontend | `bash scripts/hostinger/check-site.sh https://<staging-host>` passes. |
| B4 | **Origin lock and client IP** (OL, D5, H-1, H-2). Production refuses to start without `ORIGIN_LOCK_SECRET`. The `X-SKS-Origin-Lock` header is compared in constant time. Only `GET /health/live` and the signature-verified Razorpay webhook `POST /api/v1/webhooks/razorpay` are exempt; that is the path the code mounts, not `/api/v1/payments/webhooks/razorpay`. The client IP comes from `CF-Connecting-IP` only after the header verifies, and the header is never logged. Startup logs `origin_lock enabled`. | Backend + Security | `DIRECT_ORIGIN=… ORIGIN_ADDR=… check-site.sh https://<staging-host>` passes (§7.4), the startup log shows `origin_lock enabled`, and two clients on different networks get separate rate-limit keys. |
| B5 | **Run-once payment reconciler.** `server/reconcilePayments.ts` loops forever with a 60 s sleep. Cron starting it every minute would pile up about 30 copies before Hostinger kills each one at 30 minutes. It also refuses to start unless `PAYMENT_TEST_DATA=1`, which only loopback development allows. Production payments therefore stay behind owner gate 4C. | Backend. Payments need owner approval. | One run does one pass, holds a lease and exits in under 50 s (M-H4). Built on `codex/mysql-foundation` 6ce8b98, together with the run-once `sendNotifications.js`; closes when that merges. |
| B6 | **Silent no-op scripts.** On a Node version without `import.meta.main`, scripts guarded by `if (import.meta.main)` exit 0 and do nothing. That affects `server/reconcileCatalog.ts` on `main`, and `server/provisionAdmin.ts` in an uncommitted edit on `codex/multiple-super-admins`. | Backend | Node 24.2 or newer is confirmed (B1), or the scripts fail loudly. |
| B7 | **The build needs devDependencies.** `tsc` and `vite` are devDependencies, and with `NODE_ENV=production` in the build environment npm skips them. The fix is the §4 build command, `npm ci --include=dev && npm run build`, with `NPM_CONFIG_IGNORE_SCRIPTS=true` (DK-2). DevOps ran exactly that on a clean copy of `main` (83815b9) with `NODE_ENV=production`, on Windows with Node 26: install 203 s, build 78 s, both well inside the 15-minute limits. Skipping install scripts left the build and its outputs intact. `package.json` has no pre- or post-scripts for `ignore-scripts` to skip. | DevOps | The first staging build log shows `tsc`, `vite build` and `prisma generate` succeeding on Hostinger's Linux and Node 24. |

## 4. Hostinger setup (one website per shop)

1. In hPanel, go to **Websites → Add Website → Node.js web app** and connect the GitHub repository. Give the Hostinger GitHub app access to this repository only.
2. Use these settings:

   | Setting | Value |
   |---|---|
   | Framework preset | Express, or Other if Express isn't offered |
   | Branch | `production`, not `main`. Hostinger redeploys on every push to the connected branch (§10). |
   | Node version | 24, after B1 |
   | Package manager | npm (detected from `package-lock.json`) |
   | Build command | `npm ci --include=dev && npm run build` (B7). This installs exactly the lockfile with devDependencies, then runs `tsc -b`, `vite build`, `prisma generate` and the API compile. If the field refuses `&&`, set `npm run build` and add `NPM_CONFIG_INCLUDE=dev` to the variables. |
   | Output directory | Keep the preset default. After the first deploy, confirm the release folder holds both `dist/` and `server/dist/`. |
   | Entry file / start command | `scripts/hostinger/start.mjs`, relative to the repository root. Where hPanel asks for a start command: `node scripts/hostinger/start.mjs`. On every start and restart it checks for Node 24.2 or newer, `NODE_ENV=production`, no `RENDER` variable and every required variable. It logs `preflight_ok` or `preflight_failed` with names only. Then it runs `server/dist/server/provisionAdmin.js` as a child process, which provisions or verifies the owner from `SUPER_ADMIN_UID` and logs `super_admin_provision` (DK-13, the same step as the Render start command). Exit 0 starts `server/dist/server/index.js`; any other exit logs `owner_provision_failed` with the exit code only and stops before the API listens. The deadline lives inside `provisionAdmin`. |
   | Build variables | `NPM_CONFIG_IGNORE_SCRIPTS=true` (DK-2) and `VITE_SITE_URL=https://<host>`. Since 976b98b, every production build stops unless `VITE_SITE_URL` is the shop's own `https://` origin; it fails closed. |
   | `HOST`, `PORT` | Leave unset (§16 question 6). If `/health/live` fails on staging, look for a port-binding error in the runtime logs. |

3. **Environment variables:** follow §5. Hostinger adds every key in `.env.example` with an empty value. Delete the empty `HOST`, `PORT` and `FOUNDATION_PG_PASSWORD`. An empty `HOST` or `PORT` fails the startup check.
4. **Pull request previews:** turn them off. A preview builds unreviewed code, and it may receive the site's production variables (§16 question 5).
5. **Temporary hostname** (H-2): disable it, or redirect it to `<host>`, if hPanel allows either. Otherwise the origin lock answers 403 there; prove it with `DIRECT_ORIGIN` (§7.4). Never add it to Firebase authorized domains (L-H2).
6. **Pre-flight over SSH.** Keep the output with the shop's setup notes:
   ```sh
   echo 'console.log(process.version, import.meta.main)' > ~/node-check.mjs
   /opt/alt/alt-nodejs24/root/bin/node ~/node-check.mjs   # v24.x (24.2 or newer) and true
   mariadb-dump --version || mysqldump --version
   gpg --version | head -1
   curl --version | head -1                                 # 7.75 or newer for the bucket upload (§9.1)
   ls -la ~/domains/<host>/public_html                      # Hostinger's routing file only, nothing from the repository
   ls -d ~/domains/<host>/hbuilds/current/nodejs ~/domains/<host>/hbuilds/config/.env
   readlink -f ~/domains/<host>/hbuilds/current/nodejs      # SH-1: note whether the path has a folder starting with a dot
   ```
   SH-1: storefront static serving passed its retest with a dot folder in the release path (5a72596, record c281bb0). Still write the `readlink` result into the setup notes.
   Then add `"engines": { "node": ">=24.2 <25" }` to `package.json`. `package.json` is a shared manifest, so the coordinating thread assigns that edit. CI already uses Node `24.22.1`.
7. **Operations folder** (H-3 layout), once per shop:
   ```sh
   mkdir -p ~/ops/<shop>/tmp && chmod 700 ~/ops/<shop>
   ln -sfn /home/<user>/domains/<host>/hbuilds/current/nodejs ~/ops/<shop>/app
   ln -sfn /home/<user>/domains/<host>/hbuilds/config/.env ~/ops/<shop>/app.env
   ls ~/ops/<shop>/app/scripts/hostinger/backup-db.sh ~/ops/<shop>/app/server/dist/server/index.js
   ```
   ```
   /home/<user>/
   ├── domains/<host>/public_html/              web root: Hostinger's routing file only
   ├── domains/<host>/hbuilds/current/nodejs/   the live release, replaced on every deploy
   ├── domains/<host>/hbuilds/config/.env       the hPanel variables, written by Hostinger
   └── ops/<shop>/                              mode 700, outside every web root
       ├── app -> …/hbuilds/current/nodejs      short paths for cron (§8)
       ├── app.env -> …/hbuilds/config/.env
       ├── firebase-admin.json  db.cnf  backup.env   mode 600
       └── tmp/  backup.log  cron.log
   ```
   Upload `firebase-admin.json`, `db.cnf` and `backup.env` into `~/ops/<shop>` and run `chmod 600` on each. Nothing secret goes under `public_html` or `hbuilds`: LiteSpeed serves the first, and deploys replace the second. These paths come from Hostinger's documentation, so confirm them in the pre-flight.
8. **Platform limits to design around:**
   - Each request is limited to 120 s.
   - Dependency install and the build each have 15 minutes. Hostinger keeps the last 10 build logs.
   - Each website runs one Node process. It stops when idle and starts again on the next request.
   - The plan-wide NPROC limit counts every process and thread across all websites and cron jobs. Hitting it returns 503. Check a shop's usage with `ps -eLf | grep -c '[n]ode'`.

## 5. Environment variables

Use the template [`scripts/hostinger/env.template`](../scripts/hostinger/env.template). It has names and example placeholders only. [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) describes each variable.

- Real values live in hPanel and in the owner's password manager, nowhere else. Never commit them, and never put them in a file under a web root (H-3).
- Saving in hPanel redeploys the site. Hostinger injects the values at build time and at runtime. `NPM_CONFIG_IGNORE_SCRIPTS=true` stops dependency install scripts from running and reading them (DK-2). The other guards are the committed lockfile, the CI `npm audit` gate and review of lockfile changes.
- Every `VITE_*` value is bundled into public JavaScript, so it must never be a secret.

**Values that differ per shop** (Frontend D):

| Value | Rule |
|---|---|
| `VITE_SITE_URL` and `AUTH_ORIGIN` | Both exactly `https://<host>`. Canonical URLs, the sitemap and the sign-in origin come from them. |
| Turnstile | One widget per shop, with hostname `<host>`. The staging widget has `<staging-host>`. |
| Firebase authorized domains | Exactly `<host>`, plus `<staging-host>` where staging signs in. Never the apex domain and never Hostinger temporary hostnames (L-H2). |
| `TRUSTED_PROXY_IPS` | The Hostinger proxy hop IPs from §16 question 6, comma-separated. Never Cloudflare ranges (D5). |
| `ORIGIN_LOCK_SECRET` | Generate with `openssl rand -hex 32`. At least 32 characters; production refuses to start without it. Unique per shop, and also entered in that shop's Cloudflare rule (§7.4). |
| `RENDER` | Never set it on Hostinger. It turns off the origin-lock startup requirement (OL-3), and `start.mjs` refuses to start while it is set. |
| `STOREFRONT_DIST` | `dist`, the Vite output that Express serves (B3). |

**Separate credentials per shop** (H-3), so one leak can be revoked on its own:
- The database and its user. Where hPanel allows it, use a runtime user limited to SELECT, INSERT, UPDATE and DELETE, plus a separate migration user. Keep remote MySQL access off (M-H3).
- The Upstash database and token.
- The Turnstile widget and the Firebase service account.
- The Cloudinary API key.
- The Razorpay keys and webhook secret (L-H1).
- The WhatsApp token for one business account (WABA) (H-6).
- The origin-lock secret.

**Operator shell only:** `DIRECT_URL` and `CATALOG_RECONCILE_DATABASE_URL`. Use them in an SSH session or in a cron env file, never on the website. The template ends with the variables that must never be set in production.

### Hostinger-only variables

These names in `env.template` are for Hostinger's build or the kit, not for the API, so [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) does not list them. `tests/env-drift.test.mjs` reads this table: any other template name must be one the server or the storefront build reads.

| Name | Why |
|---|---|
| `NPM_CONFIG_IGNORE_SCRIPTS` | npm reads it during hPanel's build, so dependency install scripts never run (DK-2). |
| `NPM_CONFIG_INCLUDE` | npm reads it only if hPanel's build command field refuses `--include=dev` (B7). |
| `STOREFRONT_DIST` | The storefront folder that Express serves (B3). `scripts/hostinger/start.mjs` requires it. |

## 6. Routing, headers and caching (B3, Frontend A–E)

**Node serves the storefront files**, not LiteSpeed, for three reasons:
- The security headers then live in one place. If LiteSpeed served the files, they would need a second copy in `.htaccess`, which would drift.
- The routing order below is code with a test.
- `public_html` holds nothing from the repository (H-3).

The cost is that Node serves the hashed assets. Cloudflare caches those for a year, so few of those requests reach the origin.

**A. Routing order.** There is no blanket SPA fallback. Express handles requests in this order, after the API:
1. `/api/*` and `/health/*` go to the API. An unknown `/api/*` gets the API's JSON 404.
2. A file in `dist/` gets that file.
3. A pre-rendered folder gets its `index.html` with 200 and **no trailing-slash redirect**. For example, `/shop-all` returns `shop-all/index.html`.
4. The private routes return `private.html` with 200:
   - `adminofkanagadhara` and everything below it
   - `account`, with `orders`, `orders/<id>`, `addresses` and `wishlist`
   - `cart`, `checkout`, `payment/status`, `order-status`, `track-order` and `orders/<id>/confirmation`
   - `search`, `maintenance` and `500`
   - `products/<slug>` and `sweets/<category>[/<slug>]`
5. `/festival/<name>` returns `festival-preorders/index.html`.
6. Anything else returns `404.html` with status 404.

**B. Headers on every response.** The values are the same as today's `vercel.json`. `CONTENT_SECURITY_POLICY` in `storefront.mjs` becomes the single source.

| Header | Value |
|---|---|
| `Content-Security-Policy` | The `vercel.json` policy, verbatim (Turnstile, Firebase, Google, GTM, Razorpay) |
| `Cross-Origin-Opener-Policy` | `same-origin-allow-popups`, for Firebase popup sign-in |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Content-Type-Options` | `nosniff` (helmet) |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), usb=()` (already set in `server/app.ts`) |
| `Strict-Transport-Security` | Helmet's default, in production only |
| `X-Robots-Tag` | `noindex, follow` when the query has `q`, `sort` or `wishlist` |
| `Cross-Origin-Resource-Policy` | `cross-origin` on storefront files, as Vercel served them. API responses keep helmet's `same-origin`. |

**C. Caching.**

| Path | `Cache-Control` from Node | Cloudflare |
|---|---|---|
| `/assets/*` (content-hashed names) | `public, max-age=31536000, immutable` | Cached, by default |
| HTML, `sitemap.xml`, `robots.txt`, other `dist/` files | `no-cache` | HTML isn't cached by default |
| `/api/*` and `/health/*` | `no-store` | Bypassed by rule (§7.2) |
| `/adminofkanagadhara*` | `no-cache` (the HTML shell) | Bypassed by rule (§7.2) |

**D.** The per-shop values are in §5.

**E. Ignore Vercel-only settings.** These have no effect on Hostinger, so don't copy them:
- The `vercel.json` routes, including the `/api` proxy to Render.
- `VERCEL_*` variables.
- Vercel project settings.

`scripts/release-production.mjs` and `scripts/inspect-vercel-stage.mjs` retire (§15).

**Wiring for Backend (B3).** Port `storefront.mjs` to `server/` as TypeScript, then:
```ts
app.use(helmet(helmetOptions))          // replaces today's helmet({ strictTransportSecurity: … })
app.use(contentSecurityPolicy)
// … API and /health routes, unchanged …
app.use(storefront(path.resolve(process.env.STOREFRONT_DIST ?? fileURLToPath(new URL("../../../dist", import.meta.url)))))  // before the JSON 404 fallback; STOREFRONT_DIST=dist is relative to the release root
```
Resolve `dist/` from the compiled file in `server/dist/server/`, not from the working directory.

**Test evidence, 2026-12-05:**
- **Locally:** `storefront.mjs` was wired as above, with API stubs and `NODE_ENV=production`, and served the main checkout's `dist/`.
  - `check-site.sh` found 0 failures.
  - The CSP is identical to `vercel.json` (891 characters).
  - Five headers are identical to the live Vercel site: CSP, COOP, X-Frame-Options, Referrer-Policy and Permissions-Policy. `nosniff` matches too.
- **Live Vercel, read-only:** every routing, header, exposure and API smoke check passes against `https://srikanagadharasweets.vercel.app`.
  - Only the 5 caching checks differ, because Vercel sends `public, max-age=0, must-revalidate` everywhere.
  - The Hostinger values are a deliberate change. Hashed assets become immutable, and HTML still revalidates on every load.

## 7. Cloudflare

### 7.1 Zone settings (once)

1. Add `shakshagroupllp.in` to Cloudflare (free plan) and set the registrar's nameservers to Cloudflare.
2. **SSL/TLS → Full (strict).** Never use Flexible. It sends origin traffic unencrypted, so the `X-SKS-Origin-Lock` secret would cross the internet in clear text (OL-3), and it causes redirect loops.
3. Turn on **Always Use HTTPS** and set the minimum TLS version to 1.2.
   - Leave Cloudflare's own HSTS off until every subdomain serves HTTPS (M-H5). The app already sends HSTS for its own host.
4. Turn off **Rocket Loader** and **Email Address Obfuscation**. Both rewrite pages, and Rocket Loader's script is blocked by the CSP.
5. Keep **Bot Fight Mode off**. On the free plan, no rule can make it skip the webhook paths, so it would block Razorpay and Meta deliveries (M-H5).
6. Never use **Cache Everything** or **APO**.

### 7.2 Rules for the whole zone (once)

| Rule | Where | Setting |
|---|---|---|
| Cache bypass | Caching → Cache Rules | Expression `starts_with(http.request.uri.path, "/api/") or starts_with(http.request.uri.path, "/health/") or starts_with(http.request.uri.path, "/adminofkanagadhara")` → **Bypass cache**. Webhooks are under `/api/`. |
| No challenges on webhooks | Security → WAF → Custom rules | Expression `starts_with(http.request.uri.path, "/api/v1/webhooks/")` → **Skip**, with Browser Integrity Check and Security Level selected. Webhooks prove themselves with signatures (L-H1, H-6). |
| Flood limit | Security → WAF → Rate limiting rules (the free plan's only one) | Expression `starts_with(http.request.uri.path, "/api/")`, counted per IP, with 100 requests per 10 s → **Block** for 10 s. The app allows each client 240 API requests a minute, so only floods trip this rule. It stops them before they spend Upstash commands (M-H6). |

On the free plan, the rate-limiting rule can only match on the path, and both its period and its block time are 10 s.

### 7.3 DNS and certificates (per shop)

1. Add an `A` record from `<shop>` to the IP that hPanel shows, set to **Proxied**. Add `AAAA` too if hPanel shows an IPv6 address. Do the same for `<shop>-staging` when staging exists.
2. **Never publish the origin IP** (H-2). That rules out DNS-only records pointing at Hostinger, MX records on that IP and `direct.` names.
3. Universal SSL only covers one subdomain level. Staging is `<shop>-staging.shakshagroupllp.in`, never `staging.<shop>.shakshagroupllp.in`.
4. **SH-3:** every host serves HTTPS from its first request. No shop runs on the apex `shakshagroupllp.in`. Never submit the domain for HSTS preload; `check-site.sh` fails if HSTS asks for it.
5. For Full (strict), the origin needs a certificate Cloudflare trusts. **Use a Cloudflare Origin CA certificate** (DK-4):
   1. In Cloudflare, go to **SSL/TLS → Origin Server → Create Certificate**. Use RSA, the hostnames `<host>` and `<staging-host>`, and 15 years.
   2. Install it as custom SSL in hPanel (§16 question 11). Keep the private key only in the password manager.

   Don't let Hostinger issue its own certificate while the record is DNS-only: that puts the origin IP into public DNS history. If custom SSL isn't possible, issue Hostinger's certificate with the record Proxied, using a temporary Configuration Rule for `http.host eq "<host>"` with SSL set to Full, then delete the rule.

   Check that there are no 526 errors, then look at the origin certificate directly. Git Bash's curl prints no certificate details, so use openssl:
   ```sh
   openssl s_client -connect <origin-ip>:443 -servername <host> </dev/null 2>/dev/null | openssl x509 -noout -issuer -subject -enddate
   ```
   The issuer must be Cloudflare's Origin CA.
6. **DNS hygiene** (M-H8):
   - Add a record only once its site exists.
   - Every month, compare the DNS records and the audit log with the list of live sites.
   - Delete a shop's records when the shop or its staging site is retired.

### 7.4 Origin lock (per shop, H-2)

1. Generate the secret with `openssl rand -hex 32`. The server checks only that it has at least 32 characters, so never type a word or reuse another secret (OL-3). Save it as the shop's `ORIGIN_LOCK_SECRET` in hPanel and paste the same value into the rule in step 2. Keep it nowhere else: if it is lost, generate a new one and replace it in both places.
2. In Cloudflare, go to **Rules → Transform Rules → Request Header Transform Rules → Create rule**:
   - Name: `origin-lock <shop>`.
   - If incoming requests match: custom filter expression `(http.host eq "<host>")`.
   - Then: **Set static**, header `X-SKS-Origin-Lock`, value = the secret.
   - Deploy the rule.

   Staging gets its own rule and its own secret. The free plan allows 10 active Transform Rules. Past 10 hosts (DK-5, O4), replace the per-host rules with one rule, `(http.host in {"<host1>" "<host2>" …})`, and give every shop on that Hostinger account the same secret.
3. Verify from the operator machine. The temporary hostname comes from hPanel; the origin IP comes from the DNS record.
   ```sh
   DIRECT_ORIGIN=https://<temporary hostname> ORIGIN_ADDR=<origin-ip>:443 bash scripts/hostinger/check-site.sh https://<host>
   ```
   Requests that bypass Cloudflare must get 403 `ORIGIN_LOCKED`, including one with a spoofed `CF-Connecting-IP`. Through Cloudflare, an invalid client address gets 400 `INVALID_CLIENT_ADDRESS`. `/health/live` must answer 200. A Razorpay webhook with a bad signature must get the signature check's 4xx, not the lock's 403. Every check through Cloudflare must pass, and the runtime log must show `origin_lock enabled`.
   Run this on staging, and add it to monitoring (§11).
4. **Rotation** has no overlap period. Pick a quiet time and:
   1. Generate a new secret.
   2. Save it in hPanel, which redeploys the site.
   3. When the new deployment is live, update the Cloudflare rule at once.

   Requests between those last two steps get 403. Use a maintenance window, or accept those failures. Rotate whenever someone with hPanel or Cloudflare access leaves, and on any suspected leak.

### 7.5 Before go-live: block everyone else (per shop)

Add a custom rule, and remove it at go-live (§13.1):
- Expression: `(http.host eq "<host>" and not ip.src in {<owner-ip> <tester-ip>} and not starts_with(http.request.uri.path, "/.well-known/acme-challenge/"))`
- Action: **Block**.

The certificate challenge path stays open so a Hostinger certificate can still be issued.

### 7.6 Turnstile and Firebase (per shop)

- **Turnstile:** add `<host>` to the shop's widget. The staging widget gets `<staging-host>`.
- **Firebase:** add exactly `<host>` to the authorized domains (L-H2).
  - Never add Hostinger temporary hostnames.
  - For Sri Kanagadhara Sweets, remove `srikanagadharasweets.vercel.app` at T+14 days (§13.2).
- **Google sign-in popup test:** the owner's first admin sign-in on staging is the test. It proves the COOP header, the CSP and the authorized domain together.

### 7.7 Cloudflare Access on the admin paths (DK-7, owner step)

The owner decided yes. Access adds a second, independent identity check in front of the admin pages and the admin API.
1. Open **Zero Trust** in the Cloudflare dashboard. The free plan covers up to 50 users, but Cloudflare may ask for a payment method during sign-up. The owner adds it personally, or stops and tells the master.
2. **Access → Applications → Add → Self-hosted.** Add two paths per host: `<host>/adminofkanagadhara` and `<host>/api/v1/admin`. Each path covers everything below it. Do the same for `<staging-host>`.
3. Policy: **Allow**, with **Emails** limited to the admin Google accounts. Login method: one-time PIN, or Google.
4. Check it with `CF_ACCESS=1 bash scripts/hostinger/check-site.sh https://<host>`. Both admin paths must redirect to `*.cloudflareaccess.com`. Then the owner signs in through Access and the Google popup.

Access only covers requests that come through Cloudflare. The origin lock (§7.4) covers the rest.

### 7.8 Razorpay (per shop, gate 4C)

The owner chose Razorpay.
1. **Keys.** The server variables are `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, and `PAYMENTS_LIVE`. Live mode needs `PAYMENTS_LIVE=1`, `NODE_ENV=production`, an `rzp_live_` key, and a `DATABASE_URL` database name without `staging` (OL-2); any mismatch refuses to start. Staging never sets `PAYMENTS_LIVE`. The owner types the values into hPanel personally. They never go into chat, files, commits or logs.
2. **Staging uses `rzp_test_` keys only, with `CHECKOUT_STAGING=1`.** That mode also needs `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `APP_MODE=foundation`, `CATALOG_SOURCE=postgres`, `FIREBASE_PROJECT_ID`, an `AUTH_ORIGIN` whose host contains `-staging.`, and a `DATABASE_URL` database name containing `staging`, such as `u123456789_sks_staging` (OL-2: orders don't record the payment mode, so test cards must never reach the production database). Live keys go only on the production app, with `PAYMENTS_LIVE=1` and a host without `-staging.`, and only after the auditor and the owner sign off. Setting both flags, or any mismatch, refuses to start. The startup log says `payments: off`, `test` or `live`; check that it says what you expect.
3. **Webhook.** The owner sets it in the Razorpay dashboard twice: once in Test Mode for staging and once in Live Mode for production.
   - URL: `https://<host>/api/v1/webhooks/razorpay`, or `https://<staging-host>/…` in Test Mode.
   - Event: `payment.captured`.
   - Secret: a long random string the owner makes (`openssl rand -hex 32`) and also pastes into `RAZORPAY_WEBHOOK_SECRET`.
   - The origin lock exempts this path, which is signature-verified (B4). `check-site.sh` proves a direct call with a bad signature gets the signature check's answer rather than the lock's 403. The webhook Skip rule in §7.2 keeps Cloudflare challenges off it.
4. **Keep automatic capture ON**, Razorpay's default. The code treats an `authorized` payment as pending, so manual capture would leave orders unpaid.
5. **Webhook rate limit (OL-1).** On the exempt webhook path, a request that Cloudflare signed with the lock header gets its `CF-Connecting-IP` as the client address, so each sender has its own bucket. Unsigned direct requests share the socket address's bucket, so they can't fill the one Razorpay's real webhooks use. The reconcile cron catches any payment a dropped webhook misses.
6. **Go-live check:** the owner places one real low-value order and refunds it. Both must show in the Razorpay dashboard, and the order in the admin.

## 8. Cron jobs (D3)

Create cron jobs under the website's **Advanced → Cron Jobs**. Hostinger's limits:
- Jobs run in UTC.
- A job is killed after 30 minutes.
- A command is at most 255 characters and can't contain `%`.
- Jobs don't receive the site's variables, so the commands load them with `--env-file` (Node 20.6 or newer).

The commands use the §4 symlinks.

| Job | Schedule (UTC) | Command | Status |
|---|---|---|---|
| Database backup | `30 20 * * *` (02:00 IST) | `/bin/bash /home/<user>/ops/<shop>/app/scripts/hostinger/backup-db.sh /home/<user>/ops/<shop>/backup.env >> /home/<user>/ops/<shop>/backup.log 2>&1` | Ready once §9.1 is done |
| Payment reconciler | `* * * * *` | `/opt/alt/alt-nodejs24/root/bin/node --env-file=/home/<user>/ops/<shop>/app.env /home/<user>/ops/<shop>/app/server/dist/server/reconcilePayments.js >> /home/<user>/ops/<shop>/cron.log 2>&1` | Run-once since `codex/mysql-foundation` 6ce8b98 (B5). Turn it on with payments (gate 4C). |
| Notifications | `* * * * *` | `/opt/alt/alt-nodejs24/root/bin/node --env-file=/home/<user>/ops/<shop>/app.env /home/<user>/ops/<shop>/app/server/dist/server/sendNotifications.js >> /home/<user>/ops/<shop>/cron.log 2>&1` | Run-once since 6ce8b98. Sends nothing while `NOTIFICATION_CHANNELS` is empty. |

- **Length:** with `u123456789` and the 20-character shop name, the backup line is 200 characters and the reconciler and notification lines are 241 each. hPanel rejects longer commands. If a shop name is longer than 24 characters, give its folder a shorter alias. Measure a line before saving it with `printf '%s' '<line>' | wc -c`.
- **Every 1-minute job** (M-H4, Backend) does one pass and exits in under 50 s. When the previous run still holds the lease, it logs `job_lease_busy` and exits 0, so that line in `cron.log` is normal. It holds a lease (Redis `SET NX PX` or a lease row), so overlapping runs do nothing, and it uses an idempotency key per message.
- **No HTTP triggers.** Never trigger a job by calling an HTTP route with curl. Such a request is subject to the 120 s limit, and it exposes a trigger endpoint.

## 9. Backups and restore (M-H7)

Every night the server dumps the database with `--single-transaction` and compresses it. It then encrypts the dump with gpg to the owner's **public** key and copies it to a bucket off Hostinger. The server can encrypt but never decrypt. Hostinger's own backups and hPanel exports also hold customer data, so only the owner gets hPanel access.

### 9.1 One-time setup

1. **Backup key, on the owner's machine.** Create it with a strong passphrase, and export only the public key:
   ```sh
   gpg --quick-gen-key 'SKS backups' default default never
   gpg --armor --export 'SKS backups' > owner-backup.pub
   ```
   Keep the private key and its passphrase in the password manager. **Also keep an offline second copy (DK-6):** `gpg --armor --export-secret-keys 'SKS backups' > sks-backups.key`, on an encrypted USB drive kept away from the computer. Losing both copies makes every backup unreadable. Test the offline copy once by importing it into a throwaway `GNUPGHOME` and decrypting a backup.
2. **Bucket** (O1). Use one bucket per shop, or one prefix per shop.
   - Turn on versioning or object lock.
   - Add a lifecycle rule that deletes objects after 35 days.
   - Give Hostinger a key that can write but not delete or read. Backblaze B2 supports all three, so a compromised Hostinger account can't erase the backups.
   - Keep a separate read key off Hostinger for restores.
3. **On Hostinger, over SSH:**
   - Run `gpg --import owner-backup.pub`.
   - Read the key's fingerprint with `gpg --list-keys --with-colons | awk -F: '/^fpr/ {print $10; exit}'`.
   - Create `~/ops/<shop>/db.cnf` (mode 600) as below. Use a read-only backup user if hPanel can create one, otherwise the database's user.
     ```
     [client]
     user=<database user>
     password=<password>
     host=localhost
     ```
   - Create `~/ops/<shop>/backup.env` (mode 600) from [`backup.env.template`](../scripts/hostinger/backup.env.template).
4. **Pre-flight.** Run `bash ~/ops/<shop>/app/scripts/hostinger/backup-db.sh ~/ops/<shop>/backup.env` by hand. It must print `backup ok: <file> -> s3://…`, and the object must appear in the bucket.
   - This is the first real test of the `s3://` upload.
   - It needs curl 7.75 or newer with `--aws-sigv4`. If the host's curl lacks it, the script stops with exit 3 before dumping anything.
   - In that case the owner chooses between two options: a directory `DEST` that the owner pulls from, or a small Node uploader as a follow-up.
5. Add the cron job (§8) and the heartbeat monitor (§11).

### 9.2 Restore drill (each quarter and before cutover)

Run the drill on the owner's machine, which holds the private key. It needs Docker and runs in a throwaway container on tmpfs. Never restore production data into a test shop (M-H7). On Git Bash for Windows, run `export MSYS_NO_PATHCONV=1` first.
```sh
pw=$(openssl rand -hex 16)
docker run -d --name sks-restore -e MARIADB_ROOT_PASSWORD=$pw --tmpfs /var/lib/mysql mariadb:<Hostinger version>
until docker exec sks-restore healthcheck.sh --connect --innodb_initialized; do sleep 2; done
docker exec sks-restore sh -c "printf '[client]\nuser=root\npassword=$pw\n' > /tmp/root.cnf"
CLIENT='docker exec -i sks-restore mariadb' CLIENT_CNF=/tmp/root.cnf bash scripts/hostinger/restore-db.sh <backup>.sql.gz.gpg restore_check
docker exec sks-restore mariadb --defaults-extra-file=/tmp/root.cnf restore_check -e 'SELECT COUNT(*) FROM <table>'
docker rm -f sks-restore
```
To restore onto Hostinger after data corruption, stream the SQL so no plain-text copy is written. The decrypted SQL never touches a disk: `bash scripts/hostinger/restore-db.sh <backup>.sql.gz.gpg - | ssh <user>@<server> 'mariadb --defaults-extra-file=~/ops/<shop>/db.cnf <new empty database>'`. `restore-db.sh` removes `DEFINER` clauses so the hPanel database user, which isn't SUPER, can create the triggers. Dumps carry no `DROP TABLE` (DK-9), so a stream sent to a database that already has tables stops at the first `CREATE TABLE` and overwrites nothing.

**Binary logging (MY-6):** a non-SUPER user can create the restored triggers only when binary logging is off or `log_bin_trust_function_creators=1`, as for the migrations (§12.3). The drill container and the kit test run with binary logging off; on Hostinger, confirm trust is 1 before a restore, or it fails with 1419 at the first trigger.

1. Compare exact counts and the newest timestamps for orders, enquiries, customers and products with production at backup time.
2. Record the date, the backup object, the elapsed time and the result.
3. Delete the downloaded backup file.

### 9.3 What the kit test proves

`bash scripts/hostinger/restore-test.sh` needs Docker, gpg and openssl. It uses fictional data in a throwaway `mariadb:10.11` container; set `MARIADB_IMAGE` to Hostinger's version once that is known. It checks:
- The backup is not plain text, and it is encrypted to the public key.
- No unencrypted or temporary file stays on disk.
- `CHECKSUM TABLE` is identical after the restore, and the trigger is restored.
- utf8mb4 Tamil text, 4-byte characters (emoji) and a case-sensitive `utf8mb4_bin` key survive.
- A streamed restore (`-`) by a user without SUPER, holding only `ALL` on its own database, works and owns the trigger. That is the Hostinger case, and it holds only with binary logging off or trust on (§9.2); the test container has binary logging off.
- A restore refuses to overwrite an existing database, and a streamed restore into a database that already has tables stops and changes nothing (DK-9).

Last run: 11 of 11 checks pass. A test with a fake old curl confirmed the `s3://` guard stops before dumping.

It does not cover the real bucket upload (§9.1 step 4) or Hostinger's installed tools.

### 9.4 Not backed up

- Upstash Redis holds rate-limit counters and session state. Losing it only signs people out.
- Media lives on Cloudinary.
- Environment values and key files live in the owner's password manager.

## 10. Releases

1. A pull request runs the `verify` job in `.github/workflows/security.yml`.
2. The owner merges to `main`, which runs `verify` again.
3. The owner fast-forwards `production` to a `main` commit whose `verify` run passed: `git push origin <sha>:refs/heads/production`. Hostinger then builds and deploys it.
4. Protect `production`: require the `verify` check, and block force-pushes and deletion.
5. **Migrations** must stay additive (expand, then contract), so an instant rollback can run on the newer schema. Use option (b); confirm it on staging first:
   - **(b) Over SSH (preferred)**, from a server-side checkout of the target SHA, before fast-forwarding `production`: `PATH=/opt/alt/alt-nodejs24/root/bin:$PATH node --env-file=<migration env> --run db:migrate`. **If it fails, stop:** don't fast-forward `production`, fix the cause (§12.3, migration failure), and rerun it. The old release keeps serving meanwhile.
   - **(a) In the build:** a `build:hostinger` script runs `npm run build` and then `prisma migrate deploy`. Only a fallback: it needs Hostinger's build environment to reach the database, and a failed migration is harder to see and stop.

**Release checklist**
- [ ] hPanel → Deployments shows no deployment in progress.
- [ ] If the release changes `server/prisma/migrations`, take a fresh backup by hand (`backup ok` today) before the migrations run, and confirm they are additive.
- [ ] Fast-forward `production` and wait for the deployment to finish.
- [ ] hPanel shows the expected commit SHA as live.
- [ ] `bash scripts/hostinger/check-site.sh https://<host>` passes. It includes `GET /health/ready` through Cloudflare (DK-10).
- [ ] `https://<host>/health/ready` answers 200 through Cloudflare, so the database, Redis and the owner protection are ready.
- [ ] The runtime log shows `preflight_ok`, `super_admin_provision` with `ok: true` (DK-13; on `ok: false` the API does not start, and the `code` says why), `origin_lock enabled` (never `origin_lock disabled: <reason>` in production) and the expected `payments: off|test|live`.
- [ ] On `code: OWNER_UID_MISMATCH`, follow "Owner UID repair on MySQL (RP-4)" in `docs/MYSQL_MIGRATION_PLAN.md` §3 (on `codex/mysql-foundation`, 6d50449 or later) for the details. The PostgreSQL `OWNER_UID_REPAIR` startup repair does not apply on MySQL or MariaDB. In short (DK-14, audit OR-1):
  - Save each block (the check, the repair, and block R if needed) as its own file, and run each in batch mode as the database user that ran the migrations, exactly like this: `mysql --skip-reconnect -h <host> -u <user> -p <database> < owner-repair.sql`
  - Never paste the blocks into a client, never add `--force`, and don't use phpMyAdmin.
  - Set the UID with one search-and-replace of `PASTE_SUPER_ADMIN_UID` in each file; that sets both places in the repair file.
  - Run the step 3 check first. If it shows `log_bin 1` with `trust_creators 0`, the repair would stop with error 1419 and change nothing: ask Hostinger for `log_bin_trust_function_creators = 1` first.
- [ ] After any environment change, prove it worked with a request to an endpoint that depends on it.
- [ ] Until Vercel is retired: set `VITE_SITE_URL=https://srikanagadharasweets.vercel.app` in Vercel before the next production build from `main`. Since 976b98b, the build stops without it, including the release job's `vercel build --prod`. The owner sets it in Vercel's Production environment before release 2.

**Checks carried over from the parked branches.** `codex/admin-release-preflight`, `codex/catalog-source-cutover`, `codex/enable-production-enquiries` and `codex/redeploy-postgres-catalog` stay parked and untouched. Their Render and Vercel jobs don't carry over, but these checks do:

| Check on the parked branches | Hostinger equivalent |
|---|---|
| Post-deploy smoke checks: the admin document is `200 text/html` with `frame-ancestors 'none'`, products and offers return a `data` array, captcha returns `data.siteKey` and `auth/me` returns `data: null` | The API smoke checks in `check-site.sh` |
| The live commit equals the expected SHA | hPanel Deployments (manual) |
| No deployment in progress | hPanel Deployments (manual) |
| A fresh backup before migrations | `backup-db.sh` by hand |
| `migrationsCompatible` before a rollback | §14.1, first step |
| The env flag is verified after a change | The last item of the release checklist |

## 11. Monitoring and alerts checklist

The owner picks the provider (O2). External monitors use the public URL, through Cloudflare, so they see what customers see. If hPanel offers its own health check, point it at `/health/live`, the one path the origin lock exempts. Every direct check must use **GET**: the lock exempts only `GET /health/live`, and a HEAD request gets 403 (OL-3).

- [ ] **Readiness:** check `https://<host>/health/ready` through Cloudflare every 5 minutes and alert after 2 failures in a row. Never check it at the origin: `/health/ready` is behind the lock, and only `/health/live` answers a direct request. It catches database trouble, TLS errors such as Cloudflare 526, and origin-lock mismatches (403).
- [ ] **API:** check `https://<host>/api/v1/auth/captcha` every 5 minutes; expect 200 and `siteKey`. Every API request passes the Upstash-backed rate limiter, which fails closed. This check therefore catches an Upstash outage or a spent budget, which `/health/ready` may miss.
- [ ] **Storefront:** a keyword check on `https://<host>/` every 5 minutes, for a fixed word from the home page.
- [ ] **Origin lock:** check the temporary hostname (the direct origin) every 5 minutes; expect **403** on `/` and 200 on `/health/live`. Alert on anything else, because then the origin is open (H-2). After each deploy, look for `origin_lock enabled` in the runtime log.
- [ ] **Certificate:** alert 14 days before the `<host>` certificate expires.
- [ ] **Backup heartbeat:** the `HEARTBEAT_URL` in `backup.env`. Alert when no ping arrives for 26 hours.
- [ ] **Reconciler heartbeat (after B5):** alert when no ping arrives for 5 minutes.
- [ ] **Upstash budget (M-H6):** set a monthly budget on each shop's database (Upstash console → the database's **Usage** tab → **Change Budget**).
  - Upstash emails at 70% and 90% of the budget, and throttles or stops the database when it is reached.
  - The API fails closed, so the budget is also an outage trigger. Set it well above normal use, and treat the 70% email as an incident: a flood, or a budget to raise.
  - The Cloudflare rate-limiting rule (§7.2) keeps floods from spending it.
- [ ] **Cloudflare:** each week, review Security → Events for rate-limit blocks and for anything challenged on webhook paths. Each month, do the DNS review (§7.3).
- [ ] **Hostinger, each week:** check CPU, RAM, NPROC, disk and inodes. Keep disk and inodes under 80%, or Hostinger keeps no rollback deployments.
- [ ] **Runtime logs:** read them after each deploy. In production the app writes JSON lines with request IDs.
- [ ] **Log files:** empty `~/ops/<shop>/cron.log` and `backup.log` each month, for example with `: > ~/ops/<shop>/cron.log`.
- [ ] **Login alerts:** turn them on for every control-plane account (§12.1).
- [ ] **Pre-launch reminder:** the owner deferred Microsoft Clarity and GA4 to the final pre-launch stage. Adding them needs CSP changes in `storefront.mjs`.

## 12. Security before launch

### 12.1 Owner checklist (H-5, H-3, M-H3, M-H7)

- [ ] 2FA, with a hardware key or an authenticator app, on: Hostinger hPanel, Cloudflare, the registrar of `shakshagroupllp.in`, the Google account behind Firebase, Upstash, Razorpay and Meta Business.
  - Also on these accounts, which DevOps added beyond H-5: GitHub (Hostinger deploys whatever reaches `production`), Cloudinary, the backup bucket and the uptime provider.
- [ ] A separate login for each person. No shared passwords; passwords live in the owner's password manager.
- [ ] A recovery email on a domain other than `shakshagroupllp.in`.
- [ ] Registrar lock and auto-renew on `shakshagroupllp.in`.
- [ ] Login alerts on every account above. Wherever a provider offers them, alerts for DNS changes, new webhooks and new API keys.
- [ ] hPanel access for the owner only. Hostinger backups and database exports hold customer data (M-H7).
- [ ] GitHub protects `production`: the `verify` check is required, and force-pushes and deletion are blocked. The Hostinger GitHub app can see this repository only.
- [ ] Separate credentials for every shop (§5), and remote MySQL access off (M-H3).
- [ ] On every shop, the `check-site.sh` exposure checks pass. `/.env`, `/.git/config`, `/server/dist/server/index.js`, `hbuilds/config/.env`, the other listed paths and their encoded traversal variants answer 400, 403 or 404 (H-3, DK-1).
- [ ] An offline second copy of the backup GPG private key exists and has been tested (DK-6).
- [ ] Cloudflare Access protects the admin paths (§7.7, DK-7).

### 12.3 Gate 0: right after buying Cloud Startup (owner, with DevOps)

Before any shop is built, the owner creates one empty database and user in hPanel and runs these checks over SSH. They come from the MariaDB plan (`docs/MYSQL_MIGRATION_PLAN.md` on `codex/mysql-foundation`, the target database and §1). Paste the output for Backend and Database, then drop the database. Never use these settings with real data.
```sh
mariadb --defaults-extra-file=~/gate0.cnf --force gate0 <<'SQL'
SELECT VERSION();
SELECT @@sql_mode, @@log_bin, @@log_bin_trust_function_creators, @@max_user_connections, @@max_allowed_packet;
CREATE TABLE g0 (id INT PRIMARY KEY, owner TINYINT, slot TINYINT GENERATED ALWAYS AS (IF(owner = 1, 1, NULL)) STORED UNIQUE,
  CHECK (id > 0));
DELIMITER //
CREATE TRIGGER g0_guard BEFORE UPDATE ON g0 FOR EACH ROW
  IF OLD.owner <=> 1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'owner row'; END IF//
DELIMITER ;
INSERT INTO g0 (id, owner) VALUES (1, 1);
INSERT INTO g0 (id, owner) VALUES (2, 1);
UPDATE g0 SET owner = 0 WHERE id = 1;
INSERT INTO g0 (id, owner) VALUES (0, 0);
START TRANSACTION; SELECT id FROM g0 FOR UPDATE SKIP LOCKED; COMMIT;
DROP TABLE g0;
SQL
```
Expected output, as on DevOps's MariaDB 10.11.20 run: exactly three errors, in this order:
1. `1062 Duplicate entry '1' for key 'slot'`. The generated column with a UNIQUE index holds one owner.
2. `1644 owner row`. The trigger works.
3. `4025 CONSTRAINT … failed`. `CHECK` is enforced.

Then `SKIP LOCKED` prints `id 1`. Any other error is a finding.
- **`VERSION()`:** must be MariaDB 10.6 or newer. Otherwise ask Hostinger to upgrade.
- **`CREATE TRIGGER`:** it must succeed. If it fails with error 1419, binary logging is on and the user lacks SUPER: stop and ask Hostinger to enable `log_bin_trust_function_creators` on the server (MY-6); the setting is global, and a TRIGGER grant alone does not help. Never drop the triggers or remove them from the migration to get past it. The owner protection (H-4) depends on them.
- **Trust off blocks DROP TRIGGER too:** on MariaDB with binary logging on and `log_bin_trust_function_creators=0`, even `DROP TRIGGER IF EXISTS` fails with 1419 (MySQL 8.0 allows it). So on Hostinger the app user can neither create nor drop triggers until trust is 1.
- **Each real shop database, before its first migration (MY-6):** connect as that shop's app user and record the output of `SELECT @@log_bin, @@log_bin_trust_function_creators; SHOW GRANTS;` in the setup notes. Stop if either check fails:
  - `@@log_bin` is 1, `@@log_bin_trust_function_creators` is 0, and the grants show no SUPER. Get Hostinger to enable trust on the server before migrating; the setting is global, because `CREATE TRIGGER` would fail with 1419.
  - The grants on that shop's database include neither `TRIGGER` nor `ALL PRIVILEGES`. Fix the user's privileges in hPanel.
- **Migration failure (MY-6).** The owner-protection triggers have their own migration, `20261206000001_owner_protection`, which runs right after `20261206000000_mysql_baseline`. Never run `prisma migrate resolve --applied` for either one: that marks it done while its triggers or constraints are missing. The API still starts, but `/health/ready` answers 503 (`OWNER_PROTECTION_MISSING`) until the protection exists.
  - **`20261206000001_owner_protection` fails with 1419:** the baseline is already complete. Get Hostinger to set `log_bin_trust_function_creators=1`, then, from the server-side checkout you migrate from (§10, option (b)), run `PATH=/opt/alt/alt-nodejs24/root/bin:$PATH node --env-file=<migration env> node_modules/prisma/build/index.js migrate resolve --rolled-back 20261206000001_owner_protection` and run the migrations again the same way. Each trigger has a `DROP TRIGGER IF EXISTS` before it, so the rerun is safe.
  - **The baseline itself fails:** drop and recreate the empty database in hPanel, fix the cause, and run the migrations again. The baseline runs only on an empty database, so nothing is lost.
- **`max_user_connections`:** pool sizes; `DATABASE_POOL_SIZE` and `JOB_DATABASE_POOL_SIZE` must fit below it.
- **`max_allowed_packet`:** if it is under 32 MB, lower the offer-media limit.
- **`sql_mode`:** record it. The app pins strict mode itself (MY-2).
- Also record the answers to §16 questions 1, 2, 6, 7 and 8 (B1).
- [ ] The H-3 decision below is recorded in writing.

### 12.2 One Hostinger account per shop? (H-3, owner decision O3)

**The risk.** The threat model assumes that every website on one Cloud Startup account runs as the same OS user; §16 question 7 asks Hostinger to confirm. If so, code execution in any one shop exposes every shop on the account, whether it comes from a remote code execution bug, a path traversal or a malicious dependency. The attacker can read each shop's `hbuilds/config/.env`, Firebase key file, database, Upstash and Razorpay credentials, and origin-lock secret. Separate credentials per shop limit what one leaked credential exposes, but not that.

The shops on one account also share one pool of CPU, RAM and NPROC, so a flood or a bug in one shop can cause 503s in the others.

| Option | Isolation | Cost and effort |
|---|---|---|
| A. One account for all shops | None between shops. One compromise reaches every shop. | One subscription and one hPanel |
| B. One account per shop | A separate OS user, resource pool and hPanel login for each shop | One subscription per shop. More accounts to secure (§12.1) and pay for. |
| C. Group by risk | Shops with live payments, or with a different legal owner, get their own account. Low-risk catalog shops share one. | In between |

**Recommendation: C.** Any shop with live payments (gate 4C) or a different legal owner gets its own account. The rest may share one, if the owner accepts the shared blast radius in writing. C also fits the Cloudflare rule limit: shops on one account can share one origin-lock secret (O4).

## 13. Go-live and cutover checklists

### 13.1 Go-live (every shop)

**Before (T-1 day)**
- [ ] For the first shop, blockers B1 to B7 are closed. For every shop, §12.1 is done.
- [ ] For the first shop, staging has passed:
  - `<staging-host>` runs with fictional data, its own Upstash database, Turnstile widget and origin-lock secret.
  - Its `AUTH_ORIGIN` and `VITE_SITE_URL` are exactly `https://<shop>-staging.shakshagroupllp.in`. The code requires a staging host to contain `-staging.` and a live host not to. Likewise its `DATABASE_URL` database name contains `staging` and production's doesn't (OL-2). `AUTH_ORIGIN` must be an exact `https://` origin, because the catalog reconcile reads the shop origin from it.
  - `check-site.sh` passes there, with `DIRECT_ORIGIN` and `ORIGIN_ADDR` set.
  - `tests/seo.test.mjs` and the browser checkout test pass against the staging build.
  - A staging backup has been taken and a restore drill done.
  - The owner's first admin sign-in on staging worked, through Cloudflare Access and the Google popup (§7.6, §7.7).
  - Through Cloudflare, responses are compressed (`br` or `gzip`), which `check-site.sh` checks when it sees `cf-ray`.
  - Razorpay Test Mode: a test order is paid and the `payment.captured` webhook marks it paid (§7.8).
- [ ] The production website, database, Upstash database and variables exist (§4, §5).
- [ ] `production` points at the verified SHA, and the migrations are applied.
- [ ] Cloudflare (§7):
  - The record is proxied.
  - The origin certificate is valid, with no 526 errors.
  - The origin-lock rule and the pre-launch block rule are in place.
  - The Turnstile hostname and the Firebase authorized domain for `<host>` are added.
- [ ] Backups (§9):
  - The operations folder, `db.cnf` and `backup.env` are in place.
  - A first backup by hand printed `backup ok`, and the object is in the bucket.
  - The cron jobs are created.
- [ ] Monitors are on (§11).

**Go-live**
1. From an allowed IP, run `DIRECT_ORIGIN=… ORIGIN_ADDR=… bash scripts/hostinger/check-site.sh https://<host>` and confirm it passes.
2. Smoke-test by hand:
   - customer sign-in
   - Super Admin sign-in with Turnstile
   - an enquiry
   - an admin edit
3. Remove the pre-launch block rule (§7.5).
4. Run `check-site.sh https://<host>` again from a network that wasn't allowed, such as phone data.
5. Watch for 60 minutes (§11). The owner decides go or no-go.
6. Submit `https://<host>/sitemap.xml` in Search Console.
7. When payments go live: the §7.8 real low-value order and refund.

### 13.2 Moving Sri Kanagadhara Sweets off Render and Vercel (once)

The store lives on `srikanagadharasweets.vercel.app` today, so **no existing DNS record changes**. The redirect, not DNS, controls how fast customers move. Keep the new records Proxied: Cloudflare answers with its own IPs, so a later origin move takes effect at the edge without waiting for client TTLs.

**Before**
- [ ] The owner sets `VITE_SITE_URL=https://srikanagadharasweets.vercel.app` in the live Vercel project's Production environment before release 2. Since 976b98b, every production build stops without it, including `vercel build --prod`.
- [ ] T-2 days: rehearse and time the PostgreSQL → MariaDB copy into an isolated, throwaway database, under the restore-drill rules (§9.2). That time sets how long the write freeze lasts.
- [ ] The owner picks a low-traffic window (IST) and the freeze mechanism (O7).

**T0, in the window**
1. Announce the window and freeze writes on Render.
2. Archive a final Render PostgreSQL backup in storage the owner controls.
3. Copy the data to Hostinger MariaDB with Backend's `server/copyPostgresToMysql.ts`, under these rules (DK-3, MY-3):
   - **Run it on Hostinger over SSH,** so MariaDB stays local and remote MySQL stays off. If it must run elsewhere, allow remote MySQL for one /32 only, during the copy, then remove it.
   - **TLS on both connections.** Use `sslmode=require` to Render PostgreSQL, and limit Render's inbound access to that one address for the copy.
   - **Operator-only credentials**, typed into the SSH session. Never the website's variables, and never stored in a file under `hbuilds` or a web root.
   - **Stream:** no plain-text dump files.
   - **The final `pg_dump -Fc` archive** of step 2 is GPG-encrypted with the backup key (`gpg --encrypt --recipient <fingerprint>`) before it is stored, and kept under the backup retention policy.
   - **Logs hold row counts and SHA-256 hashes only,** never row data.
   - `--apply` refuses a non-empty target, except with `--since`.
   - Then `--verify` per-table counts, hashes and paise totals.
4. Do the §13.1 go-live steps 1 to 4.
5. **Switch Vercel to a redirect.** Delete `vercel.json` from `main` in the switch change; its headers now live in Express (§6). Deploy a redirect-only configuration to the old Vercel project from its own branch: every path on `srikanagadharasweets.vercel.app` goes to the same path on `<host>` with **308**.    ```json
   { "redirects": [ { "source": "/(.*)", "destination": "https://<host>/$1", "permanent": true } ] }
   ```
   Vercel's `permanent: true` sends 308. API POSTs from tabs left open on the old host won't survive it: the new host is a different origin with its own cookies. That fails safe; don't add CORS for the old host. A reload moves the customer to `<host>`.
6. Watch for 60 minutes. The owner decides go or no-go.
7. On go, delete `.github/workflows/keep-warm.yml` from `main`. It only keeps the Render Free API awake. If the cutover is rolled back to Render (§14.2), restore it.

**T+1 to T+14 days:** keep Render frozen and the redirect in place.

**From T+14 days (owner)**
- [ ] Decommission the Render service and its PostgreSQL, after archiving a final backup.
- [ ] Keep the Vercel redirect deployment running, for SEO.
- [ ] Revoke the Render and Vercel API tokens and delete their GitHub secrets.
- [ ] Rotate the secrets that lived on Render: the Firebase service-account key, the Turnstile secret and the Cloudinary secret.
- [ ] Remove `srikanagadharasweets.vercel.app` from the Firebase authorized domains and the Turnstile widget.
- [ ] Work through §15.

## 14. Rollback checklist

### 14.1 Bad release

- [ ] Check whether the migrations changed between the two releases. This is the `migrationsCompatible` check from the parked branches:
  ```sh
  git diff --quiet <previous sha> <current sha> -- server/prisma/migrations && echo unchanged
  ```
- [ ] **If they are unchanged,** use hPanel → **Deployments → Roll back**. It switches back instantly to one of the last 2 successful deployments, provided disk and inodes are under 80%.
- [ ] **If they changed,** roll back only after Database confirms the new migrations are additive, so the old code runs on the new schema. Never run down-migrations in production.
- [ ] `check-site.sh https://<host>` passes, and hPanel shows the old SHA as live.
- [ ] Fix forward:
  1. `git revert` on `main`.
  2. Wait for `verify`.
  3. Fast-forward `production`.

  Until then, push nothing to `production`, because the next push redeploys. Never force-push `production`.

### 14.2 Other situations

| Situation | Action |
|---|---|
| The bad release is older than the last 2 deployments | Revert as in §14.1 (one build). |
| A bad environment value | Fix it in hPanel. Saving redeploys. Then prove the fix with a request. |
| Every page answers 403 | The origin lock doesn't match. Set the Cloudflare rule and hPanel to the same new secret (§7.4, rotation). |
| Pages load but the API answers 429 or 503 to everyone | The Upstash budget is spent or Upstash is down, and the limiter fails closed. Check Upstash usage, then raise the budget or stop the flood (Cloudflare Security → Events). |
| Data corruption | See the steps below. |
| A failed cutover, between T0 and T+14 | See the steps below. |

**Data corruption.** Restore into a new database, and keep the old one for investigation:
1. Stop writes: put back the §7.5 block rule, or turn on the maintenance page.
2. In hPanel, create a new database and its user.
3. Stream the newest good backup into it from the owner's machine with `restore-db.sh`'s `-` mode, which removes the `DEFINER` clauses the non-SUPER hPanel user can't restore (DK-8). Plain SQL then crosses the encrypted SSH channel and is never written to disk. Confirm trust is 1 first (§9.2):
   ```sh
   bash scripts/hostinger/restore-db.sh <backup>.sql.gz.gpg - | ssh -p <ssh port> <user>@<ssh host> "mariadb --defaults-extra-file=/home/<user>/ops/<shop>/restore.cnf --default-character-set=utf8mb4 <new database>"
   ```
   `restore.cnf` holds the new user's login, mode 600. Delete it afterwards.
4. Point `DATABASE_URL` at the new database (saving redeploys), and run `check-site.sh`.
5. Writes made since that backup are lost. The owner decides what to re-enter.

**A failed cutover (T0 to T+14):**
1. Roll Vercel back to the previous production deployment. That removes the redirect.
2. Unfreeze Render.
3. Put the §7.5 block rule back on `<host>`.
4. Copy back any orders and enquiries written on Hostinger after go-live. The short watch window keeps them few.

## 15. Retire after cutover

| Item | Why | When |
|---|---|---|
| `scripts/release-production.mjs`, with `tests/release-smoke.test.mjs`, which imports it, and the `inspect-stage` and `release` jobs in `.github/workflows/security.yml`. `verify` stays. | Render and Vercel release orchestration. `security.yml` is a shared file, so the coordinating thread assigns one editor. | After cutover |
| `scripts/inspect-vercel-stage.mjs` | A Vercel-only staged-deployment check | With the `security.yml` edit |
| `.github/workflows/keep-warm.yml` | It pings the Render Free API so it doesn't sleep. | At go (T0 step 7) |
| `vercel.json` | Its headers move into Express (§6). Delete it from `main` in the switch change, and serve the old hostname from a redirect-only deployment (§13.2). | At the switch (T0 step 5) |
| GitHub secrets `RENDER_API_KEY`, `RENDER_SERVICE_ID`, `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` | No longer used. Revoke them at the providers too. | T+14 days |
| The Render and Vercel sections in `README.md`, `read.md` and `docs/ENVIRONMENT_VARIABLES.md` | They would drift from reality. | After cutover |
| The four parked release branches | They are Render- and Vercel-only. The owner archives them; agents never delete branches. | Owner's call |

## 16. Questions for Hostinger (the owner sends them)

1. Which Node 24.x minor version runs web apps and cron jobs? Is it 24.2 or newer? (B1, B6)
2. On Cloud Startup, can a cron job run a Node.js command every minute (`* * * * *`)? (B1, D3, M-H4)
3. Database: which engine and exact version (`SELECT VERSION();`), and what `max_user_connections` limit? Can hPanel create a second, DML-only user? Can hPanel database users create triggers, generated columns and CHECK constraints? (B2, H-4, M-H3)
4. Build: which install command runs, and does it install devDependencies? Can the build environment reach the site's database? (B7, §10)
5. Do pull request previews receive the site's environment variables, and can previews be turned off? (§4)
6. Proxy: how do requests reach the Node process (TCP port or socket), and is `PORT` set for it? Which exact hop addresses should we trust? Does the proxy add `X-Forwarded-For`? Does it pass custom request headers such as `X-SKS-Origin-Lock`, and `CF-Connecting-IP`, through unchanged? (D5, B4, H-1, H-2)
7. Isolation: do the websites in one account run as separate OS users? Can one site's process read another site's files, such as `hbuilds/config/.env`? (H-3, O3)
8. Web-root layout: where do `public_html`, `hbuilds/current` and `hbuilds/config/.env` live? Can LiteSpeed ever serve anything outside `public_html`? Is the `.htaccess` regenerated on each deploy? (H-3)
9. Can the temporary `*.hostingersite.com`-style hostname be disabled, or redirected to the custom domain? (H-2)
10. What is the NPROC limit on Cloud Startup, and how long are runtime logs kept? (§4, §11)
11. Can a Cloudflare Origin CA certificate be installed as custom SSL on Cloud Startup? How is the free SSL issued when Cloudflare proxies the domain? (§7.3)
12. Is SSH available on Cloud Startup? Which versions of `mariadb-dump`, `gpg` and `curl` are installed? (§9)
13. Does Hostinger health-check the app? If so, can the path be set to `/health/live`? (OL)
14. Does `hbuilds/current` switch atomically on deploy? Is the previous release kept on disk for instant rollback? (§8, §14)

## Sources

- Hostinger Node.js docs: [build settings](https://docs.hostinger.com/node.js/build-settings), [creating an app](https://docs.hostinger.com/node.js/creating-an-app), [overview](https://docs.hostinger.com/node.js/overview), [environment variables](https://docs.hostinger.com/node.js/environment-variables), [deployments](https://docs.hostinger.com/node.js/deployments)
- Hostinger limits and cron: [Node.js limits for Web and Cloud plans](https://www.hostinger.com/support/hostinger-node-js-limits-for-web-and-cloud-plans/), [cron jobs for Node.js websites](https://www.hostinger.com/support/how-to-run-cron-jobs-for-node-js-websites-at-hostinger/), [cron jobs](https://docs.hostinger.com/websites/cron-jobs), [how many cron jobs](https://www.hostinger.com/support/1583765-how-many-cron-jobs-can-you-set-up-in-hostinger/)
- Hostinger databases: [check the database version](https://www.hostinger.com/support/how-to-check-your-database-version-in-phpmyadmin-at-hostinger/), [database system used](https://www.hostinger.com/support/?p=1583)
- Cloudflare: [Transform Rules and their plan limits](https://developers.cloudflare.com/rules/transform/), [creating a request header rule](https://developers.cloudflare.com/rules/transform/request-header-modification/create-dashboard/), [rate limiting rules and free-plan limits](https://developers.cloudflare.com/waf/rate-limiting-rules/), [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/), [Origin CA certificates](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/), [Universal SSL limitations](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/), [Bot Fight Mode](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/)
- Upstash: [account and billing FAQ, budget and throttling](https://upstash.com/docs/common/account/faq), [pricing and limits](https://upstash.com/docs/redis/overall/pricing)
- curl: [`--aws-sigv4`](https://curl.se/docs/manpage.html#--aws-sigv4)
- Threat model: the Hostinger section of `docs/security-review.md` on `codex/security-hostinger` (`d647317`)
