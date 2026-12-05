# Render and Vercel test deployment checklist

## Before approving a deploy

- [ ] Review the root repository's diff. Stage only the intended backend, dependency, test, and documentation files. The nested repository has its own working tree and should stay out of the deployment commit.
- [ ] Confirm the test database and Redis instances. Verify backups before applying migrations to an existing database.
- [ ] If either service auto-deploys from the target branch, pause auto-deploy before pushing a verification commit unless the push itself is approved for deployment.

## Render web service

| Setting | Value |
| --- | --- |
| Root directory | Repository root containing package.json and server/ |
| Build command | `npm ci --include=dev && npm run build:api` |
| Pre-deploy command | `npm run db:migrate` |
| Start command | `npm run start:api` |
| Health check path | `/health/ready` |

If pre-deploy commands are unavailable for the service, run the migration from an authorized Render job or shell with the same database settings before releasing the service. For a new database, run `npm run db:provision-admin` once after migrations if the admin slot has not already been provisioned. Confirm the intended database and Firebase project before either command.

- [ ] Set `APP_MODE=foundation`, `NODE_ENV=production`, and `HOST=0.0.0.0`. Let Render supply `PORT`.
- [ ] Set `DATABASE_URL` and `REDIS_URL` to addresses reachable from the Render service. For same-region Render datastores, use the internal URLs. Set `DIRECT_URL` only when migrations need a separate direct PostgreSQL connection to the same database.
- [ ] Set `AUTH_ORIGIN=https://srikanagadharasweets.vercel.app` for the existing storefront. For a separate test deployment, use its exact HTTPS origin with no trailing slash and authorize that hostname in Firebase and Turnstile.
- [ ] Set `FIREBASE_PROJECT_ID`, `SUPER_ADMIN_UID`, `TURNSTILE_SITE_KEY`, and `TURNSTILE_SECRET_KEY`. If using a Render secret file named `firebase-admin.json` for Application Default Credentials, set `GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/firebase-admin.json`.
- [ ] Keep `LOCAL_FIREBASE_ADMIN`, `ORDER_TEST_DATA`, `PAYMENT_TEST_DATA`, and `COMMERCE_TEST_DATA` off. Leave `FIREBASE_AUTH_EMULATOR_HOST` unset. Preserve the intended `CATALOG_SOURCE`.
- [ ] Leave `TRUSTED_PROXY_IPS` unset unless the platform ingress and header normalization have been verified. When configured, use only exact addresses of controlled proxy peers.

## Vercel and sign-in providers

- [ ] Use the repository root, the Vite preset, install command `npm ci --include=dev`, build command `npm run build`, and output directory `dist`.
- [ ] Set `VITE_SITE_URL=https://srikanagadharasweets.vercel.app` in Vercel's Production environment before the next production build from `main`. Since 976b98b, every production build stops unless it is the storefront's own `https://` origin; this includes the release job's `vercel build --prod`. On Hostinger, every shop's build sets `VITE_SITE_URL=https://<shop>.shakshagroupllp.in` (docs/HOSTINGER_DEPLOYMENT.md §4, §5). Configure `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` from the same Firebase project as Render. Keep private backend credentials in Render.
- [ ] Check that the `/api/(.*)` route in `vercel.json` points to the matching Render service. Keep `VITE_LOCAL_FIREBASE_ADMIN` and `VITE_POSTGRES_CHECKOUT` off.
- [ ] Enable Google in Firebase Authentication and add the storefront hostname to Authorized domains. Verify the Super Admin is the intended verified Google user, provisioned in PostgreSQL.
- [ ] Allow the storefront hostname in the Cloudflare Turnstile widget configured on Render.

## After deployment approval and release

- [ ] Check Render `/health/ready` for HTTP 200 and both PostgreSQL and Redis ready in the runtime logs.
- [ ] From the Vercel origin, check `/api/v1/products`, `/api/v1/special-offers`, and anonymous `/api/v1/auth/me`.
- [ ] Complete a real customer Google sign-in. Reload and confirm the session persists, then sign out and confirm it clears.
- [ ] At `/adminofkanagadhara`, verify Turnstile, Google sign-in and the Super Admin role. Verify an ordinary customer is denied admin access.
- [ ] Treat hosted admin management, enquiries and payments as separate feature gates. The local browser checkout fixture does not establish that those hosted routes are available.
- [ ] If the release fails, redeploy the previous known-good Render and Vercel revisions. Keep existing database records and migration history intact.

## Automated production releases

The Security checks workflow runs on each main push. A release begins only after the tests, production builds, dependency audit and secret scans pass for that commit. Pull requests run verification without deployment access. Release jobs serialize and skip a commit that is no longer the head of main. A workflow rerun can reuse a ready deployment for the same commit.

Production uses these GitHub Actions repository secret names.

- RENDER_API_KEY and RENDER_SERVICE_ID identify the existing Render API service. The API identity needs permission to read, update automatic deploy settings, deploy, and roll back that service.
- VERCEL_TOKEN, VERCEL_ORG_ID and VERCEL_PROJECT_ID identify the existing Vercel project. The token needs permission to read the project and deployment, pull production build settings, deploy, promote, and roll back.

Vercel Git deployments are disabled in vercel.json. The release verifies that Render automatic deployment is off and disables it through the API if it has drifted. Keep the Render migration command and production service settings configured separately. Preserve manual deployment pauses outside the workflow.

The pipeline builds and scans the Vercel production artifact from the verified checkout. The scanner recognizes the exact public Firebase web key from production settings only in the built JavaScript. Other credential checks still apply. It deploys the exact SHA to Render first and waits for that SHA and foundation readiness, which checks PostgreSQL and Redis. It then uploads the matching Vercel build without assigning the production domain, verifies deployment metadata, promotes it, and checks the public storefront, product API, CAPTCHA settings, and signed-out session endpoint. If Vercel Deployment Protection blocks unauthenticated checks of the staged URL, public HTTP verification runs after promotion with automatic rollback on failure.

The workflow records the previous deployment on each host. If a release fails, it only rolls back a deployment it can identify as the candidate. If Prisma migration files differ from the earlier backend revision, the workflow stops before automatically rolling back the backend. Review database compatibility manually. Database records and migration history remain intact. A failed or ambiguous rollback requires dashboard verification before retrying.
