# Checkout testing

Run `npm test` for preview and foundation API regressions, and `npm run test:seo` for build and prerendered metadata checks.

The PostgreSQL integration test uses a freshly migrated disposable loopback database named `sks_order_test_<suffix>`. Point `SKS_ORDER_TEST_DATABASE_URL` at that database and run `npm run test:orders:postgres`. It exercises concurrent reservations, expiry, owner-scoped reads, captures and reconciliation with a simulated gateway.

## Browser pilot

Build the pilot storefront into an isolated folder with fixture public values. In PowerShell:

```powershell
$env:VITE_POSTGRES_CHECKOUT = '1'
$env:VITE_FIREBASE_API_KEY = 'fixture-browser-key'
$env:VITE_FIREBASE_AUTH_DOMAIN = 'fixture.invalid'
$env:VITE_FIREBASE_PROJECT_ID = 'fixture-pilot'
$env:VITE_FIREBASE_APP_ID = 'fixture-browser-app'
node node_modules/vite/bin/vite.js build --outDir server/data/checkout-browser-dist
npm run build:api
npm run test:checkout:browser
```

Set `SKS_TEST_CHROME` to a Chrome executable and `SKS_ORDER_TEST_DATABASE_URL` to a separate freshly migrated disposable loopback database. The test opens a temporary Chrome profile at a 390 px viewport, exchanges a fixture identity for an application cookie, reserves stock, verifies a simulated Razorpay capture, reloads confirmation and reconciles a second payment through the Super Admin screen. It uses a real PostgreSQL database with local Firebase, Redis session and Razorpay stand-ins.

Staging sign-off still needs Google and email sign-in against a dedicated Firebase test project, real Redis session storage and expiry, Razorpay Test Mode payment completion, and signed webhook delivery through an approved HTTPS test endpoint.
