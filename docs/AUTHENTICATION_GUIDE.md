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
