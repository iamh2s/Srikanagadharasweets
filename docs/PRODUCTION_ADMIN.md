# Production administrator workspace

## Status

The deployed sign-in reached the authorized Super Admin confirmation card because the workspace callback required the local-only Vite flag. The management router also required the loopback-only API flag. The new frontend requests the workspace capability after restoring a verified Super Admin session. The backend uses the existing Firebase, Redis, PostgreSQL administrator, exact-origin and CSRF checks. New management requests use PostgreSQL and the existing API rate limiter.

The previous CI/CD repair finished and deployed `9d2b86b` to both hosts. Deploying this dashboard candidate, applying its production migration, importing catalog data and changing production flags require explicit approval. [Previous successful release](https://github.com/iamh2s/Srikanagadharasweets/actions/runs/47264836911)

## Runtime configuration

| Location | Setting | Approved release proposal |
| --- | --- | --- |
| Render | `APP_MODE`, `POSTGRES_ADMIN_ENABLED`, `LOCAL_FIREBASE_ADMIN` | `foundation`, `1`, `0` |
| Render | `CATALOG_SOURCE` | Keep `bundled` through dashboard deployment and catalog review. Switch to `postgres` only at the approved cutover. |
| Render | `DATABASE_URL`, existing Prisma migration connection, `REDIS_URL` | Existing production connections. Obtain a verified pre-change backup or recovery point. |
| Render | `FIREBASE_PROJECT_ID`, `SUPER_ADMIN_UID`, Firebase Admin credentials, `AUTH_ORIGIN`, Turnstile keys | Keep the verified production configuration. |
| Render | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Existing private settings. Verify uploads with an approved asset after release. |
| Render and Vercel | Checkout test flags | Keep test checkout disabled. |
| Vercel | Firebase web configuration, `VITE_LOCAL_FIREBASE_ADMIN`, `VITE_CATALOG_API_ENABLED` | Keep existing Firebase settings, leave the local admin flag off, and verify `VITE_CATALOG_API_ENABLED=1` for catalog cutover. The dashboard always uses protected API reads. |
| Operator terminal | `CATALOG_RECONCILE_DATABASE_URL`, `CLOUDINARY_CLOUD_NAME` | Separate session settings for the catalog tool. Use a read-only database account for production inspection and a reviewed write-capable connection for the separately approved catalog import. |

The new migration adds inventory visibility and a video reference to products, an administrator-only order archival timestamp, an optional Cloudinary URL on offer media, and tables for enquiries and administrator audit events. Existing order, payment, catalogue, identity and offer records are preserved. The new readiness probe verifies those columns and tables when the management flag is on. Existing storefront and identity API contracts stay compatible with the previous frontend.

## Catalog baseline and cutover

The [public catalog snapshot](catalog/production-baseline-2026-12-04.json) was captured from the production API after the previous rollout. Its SHA-256 is `af57d6fbd2c281786bf66a79113adde16a474ecfbf8319b62b602de9bea24be6`. The verified snapshot contains 5 categories, 16 products, 48 stable SKUs and variant prices, bestseller settings and manifest-resolved product images. No product video URLs were present in that API snapshot. A fresh disposable database dry-run proposed 16 inserts. After the test import, a second comparison matched 16 of 16 products and all 48 variant values, with zero missing rows or conflicts.

1. Record the currently deployed frontend and backend revisions and confirm the PostgreSQL recovery point. Review its restoration procedure separately from an application rollback.
2. Recapture the catalog into a new file with `node server/dist/server/reconcileCatalog.js --capture <new-snapshot.json>`. Review differences against the dated baseline and approve the intended inputs.
3. After separate migration approval, apply the additive schema before using the new Prisma client. Run `node server/dist/server/reconcileCatalog.js --snapshot <reviewed-snapshot.json>` using the intended database for read-only comparison. Review every conflict and any additional existing product or category. The tool stops on discrepancies and lists affected IDs and fields. This dry run has been exercised on disposable PostgreSQL. Hosted parity is still pending.
4. After catalog import approval, use `--snapshot <reviewed-snapshot.json> --confirm-sha256 <approved-sha256>` for catalog initialization. The tool inserts missing records inside a single transaction and refuses conflicting records. Secure the operator connection and run the dry-run comparison again before enabling PostgreSQL as the public source.
5. Verify product IDs, routes, media, bestseller placement and all 48 prices after cutover. If a release check fails, return `CATALOG_SOURCE` to `bundled` and verify the previous public catalog. Preserve the additive schema and any operator edits.

## Implementation and evidence

- Frontend workspace, inventory, reporting and API adapters live in `src/pages/AdminPage.tsx`, `src/pages/FirebaseAccount.tsx`, `src/pages/AdminInventory.tsx`, `src/pages/AdminReporting.tsx`, `src/pages/ModulePages.tsx`, `src/App.tsx` and `src/data/catalogClient.ts`.
- The new services are `server/infrastructure/adminCatalog.ts`, `server/infrastructure/adminMedia.ts`, `server/infrastructure/postgresAdmin.ts` and `server/infrastructure/postgresEnquiries.ts`. The Express bootstrap, Prisma model and existing offer, catalog, inquiry and readiness services integrate those routes.
- `server/reconcileCatalog.ts` owns the reviewed snapshot workflow. The local importer, example configuration and database guide retain the owner's 55433 port fix.
- `server/productionAdmin.postgres.test.mjs`, `server/checkout.browser.test.mjs` and `.github/workflows/security.yml` add end-to-end admin coverage. The independent review checked route middleware, media DNS and TLS restrictions, partial catalog rows and revocation during uploads.
- In a local production-mode startup with the feature enabled, readiness, products and CAPTCHA configuration returned HTTP 200, unauthenticated admin workspace returned HTTP 403, and test pincode and payment endpoints returned HTTP 404.

The final local run passed all 47 tests with zero failures or skips. This includes the Chrome dashboard and simulated checkout, the disposable PostgreSQL and Redis sessions and migrations, production builds, SEO checks and release-script regressions. TypeScript, actionlint, artifact scanning and the dependency audit passed. The `pg` adapter emitted a nonblocking query deprecation warning in the disposable integration run.

## Dashboard status and payment records

On the initial production release, PostgreSQL contained no products, categories, orders, payment attempts or audit events. The bundled public catalog is separate from the managed catalog. The reviewed snapshot importer can initialize the database after approval. Enabling the PostgreSQL public catalog is a separate cutover.

The workspace reports the active storefront catalog source and checkout mode. When the storefront uses the bundled source, Overview reports its product count and Products shows a read-only list of the current public products and their three variant prices. The managed list continues to represent PostgreSQL records. The workspace header identifies persistent PostgreSQL workspaces and local previews separately. Order and payment panels reflect actual persisted records. Successful administrator sign-in, logout and session revocation append audit events after the corresponding security action. Earlier sessions do not generate historical entries.

The local Razorpay Test Mode credentials returned HTTP 200 from the provider order-list API. Automated checkout and payment verification use disposable databases and simulated captures. Production payment and order creation routes remain gated. Accepting real payments requires the separate checkout launch decision and a verified production payment configuration.

## Operations and rollback

Use the existing controlled release workflow after approval. Verify Render migration and HTTP readiness first, then promote the matching Vercel frontend. Open the production administrator page and complete Turnstile and Google sign-in as the provisioned owner. Confirm Products, Categories, Offers, Orders, Inventory, Inquiries, Analytics and Audit log. Check that a customer gets HTTP 403 for the management capability. Verify one authorized media upload with an approved image before using the production workflow. The existing manifest assets are reused and never re-uploaded by catalog reconciliation.

If the dashboard release needs rollback, restore the last healthy Vercel frontend and Render service. The current release script pauses automatic Render rollback when migration files differ. The operator must review compatibility before selecting the previous deployment. Turn `POSTGRES_ADMIN_ENABLED` off and leave the additive migration in place. If catalog cutover occurred, restore `CATALOG_SOURCE=bundled`. Verify readiness, authorization and the public catalog. Use database recovery only for an approved incident that requires data recovery.

Product image URLs support an existing approved Cloudinary reference or a bounded download from a public HTTPS source. The media downloader pins a public IPv4 address after DNS validation, rejects redirects and validates bytes before sending normalized WebP to Cloudinary. File inputs retain the existing 2 MB image and 16 MB video limits. Published offer assets persist their Cloudinary reference, and draft media is served only through the authenticated dashboard. Equal bytes use a deterministic Cloudinary public ID. If an upload succeeds before the database transaction fails, the same content can reuse that asset. Clean up unused Cloudinary assets only after verifying product, offer, manifest and historical references and receiving separate approval.

Orders expose the existing payment and derived order state. Archive actions affect administrator visibility and retain order and payment history. The existing schema has no fulfillment workflow or live-payment provenance. The dashboard reports persistent counts and enquiry demand and does not count simulated, unpaid or unclassified payments as revenue. Interactive live Cloudinary uploads and the newly deployed dashboard are pending approval and production verification.

## Updating the public catalog

With `CATALOG_SOURCE=postgres` on Render, the public categories, products and detail endpoints read from the same PostgreSQL catalog maintained in the admin workspace. The storefront reads the public APIs by default. `VITE_CATALOG_API_ENABLED=0` opts a static preview out of catalog API reads. The public endpoints return only published products and offers. Admin saves notify other tabs in the same browser. Open storefronts also refresh on navigation, focus, and every 30 seconds while visible. Saved cart lines use the current prices and availability. Existing customer and admin-only records remain behind their respective access checks.

Test the import parity and public endpoints before switching the Render source. Verify product creation, edits, archive and restore, category labels and stable URLs, offer publication and archiving from disposable data. Rollback restores the previous app revision and Render catalog source together.

## Administrator and customer sessions

Open `/adminofkanagadhara` for administrator sign-in and `/account` for customer sign-in. Production admin sign-in requires Turnstile, a recently verified Google identity, and an active Super Admin record. Admin and customer sessions have distinct host-only cookies. The admin cookie uses SameSite Strict. Logout ends the selected session and revocation ends all sessions for the selected Firebase identity. Administrators sign in again after the session-cookie transition.

Use Products to create, update, archive and restore managed products. Add a category there or in Categories before creating the first product. When the public source is bundled, the read-only storefront catalog shows the currently published product names and prices. Public catalog changes require the approved PostgreSQL catalog cutover.

### Categories

Categories lists each category with the picture the shop shows for it, its name and its product count.

- **Add category** and **Edit** open a dialog with the name and a Picture part. Choose a JPEG, PNG or WebP picture up to 2 MB. The browser refuses other files with "Use a JPEG, PNG or WebP picture up to 2 MB." and the server checks the file again. **Remove picture** appears only when an admin picture is set, and the shop then shows its standard picture again. **Save category** saves the name first, then the picture. If the name saves but the picture doesn't, the dialog stays open with the chosen file. Try again to send only the picture.
- A rename keeps the category's web address (`/sweets/{slug}`).
- **Delete** asks for confirmation. A category that still has active products can't be deleted: move or archive those products first. A deleted category disappears from the shop and from the admin lists. Adding the same name again brings it back with its picture.
- Pictures are cropped to a circle from the centre. Shoppers see every change within about a minute.
- In the local preview, only names can be changed, and only in that browser.

Order history supports internal notes, archives and restoration. Orders originate from the authorized checkout flow and payment state comes from gateway verification. Enquiries can be recorded, edited, archived and restored. Inventory supports setting and removing stock by dispatch date, with active reservations protected. The audit log records administrative actions and remains append-only. The order note migration adds one nullable field.

The production checkout page explains that website orders and payments are unavailable and links to the shop contact page and saved bag. The existing local test checkout uses disposable data and test payments.

The Vite build exposes an explicit list of web settings. Use server environment variables for Firebase Admin credentials, Turnstile secret, payment secrets, database and Redis URLs. Firebase web configuration and Turnstile's site key are public identifiers required by their browser SDKs. Razorpay Checkout uses a publishable key ID in test mode.
