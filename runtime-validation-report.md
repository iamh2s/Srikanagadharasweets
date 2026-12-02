# Runtime Validation Report

**Generated**: 2026-12-01T12:26:25+05:30
**Target**: `C:\Users\harih\OneDrive\문서\SRI KANAGADHARA SWEETS\Sri-Kanagadhara-sweets\.worktrees\backend-phase1`

## Summary

| Step | Status | Exit Code | Details |
|------|--------|-----------|---------|
| Tool capability | PASS | 0 | Docker daemon available; Node.js available |
| Production build | PASS | 0 | Frontend and API builds completed |
| Canonical tests | PASS | 0 | 21 tests passed |
| SEO tests | PASS | 0 | 3 tests passed |
| PostgreSQL integration | PASS | 0 | Fresh disposable database; 1 test passed |
| Special-offer persistence | PASS | 0 | Fresh disposable PostgreSQL database; migration and CRUD/media persistence passed |
| Chromium browser pilot | PASS | 0 | 1 multi-step checkout/admin test passed |
| Offers browser flow | PASS | 0 | Homepage carousel opened offer details; image loaded; 0 console errors |
| Live startup | PASS | 0 | API on 3002; Vite on 5175 |
| Live health | PASS | 0 | `/health/live` and `/health/ready` returned 200 |

**Overall**: PASS

## Post-Validation UI Corrections

The following browser and identity corrections were applied after the initial validation pass:

| Issue | Resolution |
|-------|------------|
| Admin sign-out remained on the admin sign-in or dashboard surface | Firebase admin logout now replaces the route with `/` after the server logout succeeds |
| Browser showed an "Changes may not be saved" warning on admin navigation and reload | Removed the admin-only `beforeunload` handler |
| Browser console reported form fields missing `id` or `name` attributes | Added stable `name` attributes to admin, reporting, checkout, support, and navigation form controls |
| Headless Chromium logged WebGL shader initialization errors | Added WebGL capability detection and silent optional-fallback handling for the liquid-metal shortcut |
| Apple sign-in remained in the customer identity flow | Removed Apple OAuth UI and Apple provider acceptance |

Live Chromium console recheck across `/`, `/account`, and `/admin`: no console errors or warnings detected.

## Environment

```text
docker: AVAILABLE — Docker daemon and Compose responded successfully
node: AVAILABLE — Node.js v26.13.1
playwright: AVAILABLE — Chromium and headless shell installed for Playwright
infra-tier: PRIMARY(Docker-based) — PostgreSQL 17 and Redis 8 were started through compose.foundation.yml
browser-tier: PRIMARY(Playwright/Chromium) — Chrome headless browser pilot completed
```

## Startup

- Startup command: `npm run firebase:local`
- API readiness: `/health/live` returned 200
- Foundation readiness: `/health/ready` returned 200
- Frontend readiness: Vite reported ready on `http://127.0.0.1:5175/`
- API readiness: Express reported foundation mode on `http://127.0.0.1:3002`

## Test Evidence

### Canonical suite

- Command: `npm test`
- Exit code: 0
- API/foundation tests: 15 passed
- Saved-bag tests: 5 passed
- Total: 21 passed, 0 failed

### Production build

- Command: `npm run build`
- Exit code: 0
- Frontend build: passed
- API TypeScript/Prisma build: passed
- Existing warning: Vite reported main bundle chunks above 500 kB

### SEO suite

- Command: `npm run test:seo`
- Exit code: 0
- Passed:
  - Sitemap URLs have distinct indexable HTML, canonical URLs, and descriptions
  - Product and local business details render before JavaScript
  - Aliases resolve to preferred URLs and private pages remain outside the sitemap

### PostgreSQL integration

- Command: `npm run test:orders:postgres`
- Exit code: 0
- Database: Fresh disposable `sks_order_test_*` PostgreSQL database
- Passed: Stock holds serialize correctly and verified Razorpay captures are applied once

### Special and combo offers

- Production build and Prisma schema validation: passed
- Migration: `202612010001_special_offers` applied to the local foundation database; migration status is up to date
- PostgreSQL store test: 1 passed in a fresh disposable database; verified seeded records, price calculations, persistence across store instances, media lookup, update, and archive
- API offer management test: included in the canonical suite; publishing, discount calculation, image/video media, and archive passed
- Browser flow: clicked the first offer in the homepage polaroid carousel and verified `/special-offers?offer=2`, detail text, and loaded image
- Browser console: 0 JavaScript errors during the verified offer-detail flow
- Admin browser sign-in was not exercised; authenticated CRUD is covered by the API integration test

### Chromium browser pilot

- Command: `node --test server/checkout.browser.test.mjs`
- Exit code: 0
- Browser: Playwright Chromium
- Passed: Checkout and admin review queue in a multi-step browser flow
- Verified boundaries: Disposable PostgreSQL, fixture identity, in-memory catalog, simulated payment provider

## Live API Probes

| Route | Result |
|------|--------|
| `/health/live` | 200 |
| `/health/ready` | 200 |
| `/api/v1/categories` | 200 |
| `/api/v1/special-offers` | 200; two published starter offers |
| `/api/v1/payments/test/status` | 200 |
| `/api/v1/pincodes/600001` | 200 |
| `/api/v1/delivery/pincodes/600001` | 404 due to incorrect route name; the actual documented mount is `/api/v1/pincodes/:pincode` |

## Live Frontend Probes

| Route | Result |
|------|--------|
| `/` | 200 |
| `/account` | 200 |
| `/admin` | 200 |
| `/special-offers?offer=2` | 200; full combo details rendered |

## Issues Found and Resolution

| # | Severity | Description | Resolution |
|---|----------|-------------|------------|
| 1 | MEDIUM | Port 5175 and 3002 were occupied by stale project listeners | Stopped the identified listeners by PID and restarted cleanly |
| 2 | MEDIUM | Rotating the local PostgreSQL password left the existing role password mismatched | Updated the `sks_dev` role password from the current local environment value |
| 3 | LOW | The first PostgreSQL rerun reused a non-fresh pilot database | Created a fresh database and reran successfully |
| 4 | LOW | Vite reported bundles larger than 500 kB | Recorded as an existing build warning; no source bug found |

## Remaining Staging Gaps

- Real Google and email sign-in against a dedicated Firebase test project
- Real Redis session expiry in staging
- Razorpay Test Mode completion
- Signed webhook delivery through an approved HTTPS test endpoint
