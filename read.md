# Sri Kanagadhara Sweets local development

Run commands from the backend-phase1 worktree with Docker Desktop running and the project dependencies installed.

## Start and stop

Run `npm run firebase:local`. The launcher starts PostgreSQL and Redis, builds the API, applies pending migrations, provisions the configured Google Super Admin, and starts the API and Vite.

Open http://127.0.0.1:5175/account to sign in. The configured Google admin opens the dashboard at /admin. Other accounts receive customer access.

Press Ctrl+C in the launcher terminal to stop Vite and the API. Stop the containers with `docker compose --env-file .env.foundation -f compose.foundation.yml stop`. This retains the database volume.

## Checkout and admin orders

The local store uses the bundled catalog and SQLite order records. In .env.foundation use APP_MODE=foundation, NODE_ENV=development, HOST=127.0.0.1, PORT=3002, AUTH_ORIGIN=http://127.0.0.1:5175, LOCAL_FIREBASE_ADMIN=1 and COMMERCE_TEST_DATA=1. Keep the PostgreSQL order and payment pilot flags off for this configuration. In .env.firebase.local set VITE_LOCAL_FIREBASE_ADMIN=1 and leave VITE_POSTGRES_CHECKOUT off.

Provide a current Razorpay test key pair as RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.foundation. Restart after changing backend settings. Keep secrets out of VITE_ variables and source control. The local SDK and webhook verification use test mode.

Add an item, enter sample delivery details, choose a slot, and complete Razorpay test checkout. The server calculates the price, verifies the signature, and checks the provider capture. A captured payment appears in /admin/orders. Pending and dismissed payments do not count toward revenue.

## Troubleshooting

- GET /health/ready on port 3002 checks PostgreSQL and Redis. Use the frontend on port 5175 for browser API requests.
- GET /api/v1/payments/test/status returns whether a test key pair is configured. A false value means checkout cannot start. A 404 on this route or on the delivery lookup indicates the wrong backend or workspace flags.
- A 403 from /api/v1/admin/orders while signed out is expected. Sign in with the provisioned Google account. A 404 indicates the local admin routes are disabled.
- Orders, inquiries and audit history in this workspace come from server/data/catalog.sqlite unless CATALOG_DB_PATH overrides it. Start from the same worktree to see the same records.
- Run `npm test` for API, payment and authentication regressions plus saved-bag tests. The payment tests use a simulated gateway.
