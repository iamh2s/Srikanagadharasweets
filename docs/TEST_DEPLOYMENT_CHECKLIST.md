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
- [ ] Set `VITE_SITE_URL` to the storefront origin. Configure `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` from the same Firebase project as Render. Keep private backend credentials in Render.
- [ ] Check that the `/api/(.*)` route in `vercel.json` points to the matching Render service. Keep `VITE_LOCAL_FIREBASE_ADMIN` and `VITE_POSTGRES_CHECKOUT` off.
- [ ] Enable Google in Firebase Authentication and add the storefront hostname to Authorized domains. Verify the Super Admin is the intended verified Google user, provisioned in PostgreSQL, with the required authenticator factor enrolled.
- [ ] Allow the storefront hostname in the Cloudflare Turnstile widget configured on Render.

## After deployment approval and release

- [ ] Check Render `/health/ready` for HTTP 200 and both PostgreSQL and Redis ready in the runtime logs.
- [ ] From the Vercel origin, check `/api/v1/products`, `/api/v1/special-offers`, and anonymous `/api/v1/auth/me`.
- [ ] Complete a real customer Google sign-in. Reload and confirm the session persists, then sign out and confirm it clears.
- [ ] At `/adminofkanagadhara`, verify Turnstile, Google sign-in, the authenticator factor and the Super Admin role. Verify an ordinary customer is denied admin access.
- [ ] Treat hosted admin management, enquiries and payments as separate feature gates. The local browser checkout fixture does not establish that those hosted routes are available.
- [ ] If the release fails, redeploy the previous known-good Render and Vercel revisions. Keep existing database records and migration history intact.
