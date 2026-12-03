# Firebase authentication

Customers and administrators sign in with Google. Firebase Web Auth retains its identity in memory until it exchanges the ID token. The API uses Firebase Admin to verify the ID token with revocation checking, then issues its own opaque HttpOnly cookie. Application sessions are stored by digest in Redis. Firebase ID tokens and application session identifiers are kept out of browser storage.

The current policy allows one active application session per Firebase UID. A new login rotates the session and invalidates the previous one. Customer sessions expire after 30 minutes idle or 12 hours absolute. Super Admin sessions expire after 15 minutes idle or 4 hours absolute. Each protected read rechecks the Firebase account and PostgreSQL account state. All-device logout removes the active Redis session mapping and revokes Firebase refresh tokens.

The browser checks the idle deadline reported by the API and shows the sign-in panel once the session expires. Background account status checks do not extend the deadline.

## Configure a test project

1. Enable Google in Firebase Authentication and add every storefront hostname used for testing and production to Firebase's authorized domains. For local Firebase mode, authorize `127.0.0.1` and use the exact `AUTH_ORIGIN` host and port.
2. In the foundation server environment set `FIREBASE_PROJECT_ID`, `AUTH_ORIGIN` to the exact storefront origin, and `SUPER_ADMIN_UID` to the intended Firebase UID. Provide Application Default Credentials through your approved credential mechanism. Store service-account files outside the repository.
3. Set `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` in the frontend environment. These are the Firebase web app settings. The project must match the server.
4. Point the local Vite proxy at foundation mode with `$env:SKS_API_PROXY_TARGET = 'http://127.0.0.1:3002'` before starting the frontend. Keep the browser on the exact host and port in `AUTH_ORIGIN`.
5. Build the API, migrate the disposable database, then run `node --env-file=.env.foundation --run db:provision-admin` from the worktree. This owner-controlled command checks the Google identity before filling the slot.

Customers select Continue with Google under `/account`. The configured Super Admin selects Continue with Google under `/admin` to open the management dashboard. Set LOCAL_FIREBASE_ADMIN=1 in .env.foundation and VITE_LOCAL_FIREBASE_ADMIN=1 in .env.firebase.local to enable the local dashboard with the existing SQLite catalog, orders and enquiries. The server only allows this workspace on loopback in development.

The local Firebase frontend settings can live in `.env.firebase.local`. Vite only loads that file in Firebase mode. To build the Firebase variant, run `npx vite build --mode firebase --outDir dist-firebase` for the Firebase variant after preparing the matching backend. The separate output directory keeps the SQLite preview build available. Set `VITE_FIREBASE_ANALYTICS=1` in Firebase mode to enable the optional browser Analytics SDK. Use the Firebase Console to enable the required sign-in providers and authorize the frontend domain.

## Google sign-in troubleshooting

- Google sign-in requires the Google provider to be enabled in Firebase Authentication and the current site hostname to be authorized. Add `127.0.0.1` for local development and the production HTTPS hostname before deployment.
- The application displays guidance for blocked popups, unauthorized domains, network failures and other Firebase errors. Verify the frontend and server use the same Firebase project if token verification fails.
- The browser reuses one Firebase Auth instance for Google sign-in. Firebase identity stays in memory; the server issues the application session cookie after verifying the ID token.

## Start and stop the local Firebase admin

Start Docker Desktop. In the worktree, configure the local database settings and
authorized Google UID in .env.foundation. For Firebase Admin, set
GOOGLE_APPLICATION_CREDENTIALS in that file to the absolute path of a private
service-account JSON file outside the repo, or configure Application Default
Credentials separately.

Run `npm run firebase:local`. It starts the local containers, builds the API,
applies pending migrations, provisions the configured Google UID, and starts the
API and Vite. Open http://127.0.0.1:5175/admin.

Press Ctrl+C to stop the frontend and API. To stop PostgreSQL and Redis while
preserving data, run
`docker compose --env-file .env.foundation -f compose.foundation.yml stop`.

## Diagnose a Render sign-in failure

Use the API response request ID to search Render runtime logs. An unexpected sign-in failure records `auth_session_failed` with the request ID, HTTP status, a stage and an allowlisted error code. The value `UNKNOWN` means the underlying code was absent or outside the allowlist. Logs omit exception messages, stacks, identity details, credentials, and request fields. Reproduce a past failure after deploying this instrumentation to obtain a new event.

| Stage | What to inspect |
| --- | --- |
| sign_in_rate_limit | Redis availability and permission to execute the session limiter commands |
| firebase_verify_token | Application Default Credentials, Firebase project, token verification and revocation lookup permissions |
| postgres_admin_lookup, postgres_admin_login | The active Super Admin row and database access |
| captcha_verify | Turnstile service connectivity and the configured widget |
| postgres_customer_sync | Customer schema, database permissions, and unique constraints |
| redis_session_remove, redis_session_issue | Redis connectivity, session write permissions, and transaction support |
| set_session_cookie | Session response serialization and cookie issuance |

In Render, use `APP_MODE=foundation`, `NODE_ENV=production`, `HOST=0.0.0.0`, Render's assigned `PORT`, reachable `DATABASE_URL` and `REDIS_URL`, and the exact HTTPS storefront origin in `AUTH_ORIGIN`. Set `FIREBASE_PROJECT_ID` to the same project as the Vercel frontend's `VITE_FIREBASE_PROJECT_ID`. Set `SUPER_ADMIN_UID` to the existing authorized Google identity. Configure the matching `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. Keep the Firebase emulator and local-only commerce settings off.

Provide the Firebase service account through Application Default Credentials. For a Render secret file named `firebase-admin.json`, set `GOOGLE_APPLICATION_CREDENTIALS=/etc/secrets/firebase-admin.json`. The service account needs Firebase Auth user lookup permission in the configured project for revocation checking, and user update permission for all-device logout. Keep the service-account file and its contents out of Git and Vercel.

Once built, run `npm run auth:check-firebase` from the Render service shell. It obtains an ADC access token and reads the configured admin account without printing either. To also compare the frontend project, provide the public Vercel project ID as `VITE_FIREBASE_PROJECT_ID` for that command. It reports only a fixed stage, status, and allowlisted code. A successful check verifies the deployed runtime's credential and account lookup access. Verify token exchange separately with a browser sign-in.

### Diagnose ADMIN_ACCESS_DENIED

The admin response stays generic. Search runtime logs for `admin_sign_in_denied` with the request ID to find its fixed `reason`. The server distinguishes an unauthorized Google identity, a UID mismatch, an absent or conflicting PostgreSQL administrator, inactive or revoked access, a missing MFA claim, and authentication older than five minutes.

Run `npm run auth:check-firebase -- --check-admin-access` for a read-only check of TOTP enrollment and the PostgreSQL admin slot. On a service without a Shell, the temporary Start Command `npm run auth:check-firebase -- --check-admin-access || true; exec npm run start:api` writes only sanitized results to runtime logs. Restore the previous Start Command afterward. On production the app still requires a successful MFA challenge for Super Admin access.

If the check reports `ADMINISTRATOR_MISSING` and the intended verified Firebase identity is confirmed, `npm run db:provision-admin` can create the singleton administrator. Its insert skips duplicates and never replaces or reactivates an existing row. Stop on `ADMINISTRATOR_CONFLICT`, `ADMINISTRATOR_INACTIVE` or `ADMINISTRATOR_REVOKED`. To run an approved one-time check and provision on Render Free, preserve the service?s existing migration policy and use a temporary command such as `npm run db:migrate && npm run db:provision-admin && exec npm run start:api`. Restore the previous Start Command after verification.

## Administrator passkeys

In foundation production, administrator sessions require a WebAuthn assertion after a successful Turnstile challenge and a recent verified Google sign-in. The RP ID is the hostname of `AUTH_ORIGIN`. Passkeys registered for a local or preview hostname cannot be used on the production hostname. The browser requires a secure context. Choose Windows Hello on a supported Windows browser when the device prompt appears.

Apply Prisma migrations and verify readiness before releasing the matching frontend. Existing administrator sessions are rejected by the passkey policy until their holder signs in through the new flow. Customer sessions keep their existing policy.

### Operator approval and recovery

An operator with independent access to the hosting environment must confirm the intended owner through an established administrative channel before approving a passkey. Use a fresh 32-byte random value represented as 64 lowercase hex characters. Give the raw value only to the verified owner via an approved private channel. Set `ADMIN_PASSKEY_APPROVAL_SHA256` to the lowercase hexadecimal SHA-256 of the raw text in the operator environment. Run `npm run auth:admin-passkey -- approve` after migrating. The command independently checks Firebase and the provisioned PostgreSQL administrator. It prints status only. Remove the temporary approval variable after the command runs.

The owner opens **Enroll a passkey** on the Super Admin page, enters the one-time approval, completes CAPTCHA and Google sign-in, and follows Windows Hello. Approval expires after ten minutes and the WebAuthn challenge expires after three minutes. Enrollment grants no session. The owner completes a fresh sign-in to authenticate with the new passkey.

For loss or suspected compromise, run `npm run auth:admin-passkey -- revoke-all` from the independently authorized operator environment. This marks existing passkeys revoked, invalidates pending registration approvals and challenges, and rejects sessions linked to revoked credentials. Once the owner is verified again, issue a fresh approval. If a Render service has no Shell, use a temporary Start Command with the existing migration gate and the operator command ahead of `npm run start:api`. After use restore the original Start Command and remove the approval variable. Check runtime logs for the fixed operator status. Never put the raw approval into logs, shell arguments, or Git.

If an old Firebase TOTP factor is still enrolled for the owner, verify the passkey login before removing only that factor through the independently authorized Firebase workflow. Retire any obsolete local enrollment helper.
