# Backend audit and production hardening

## Scope and release gate

Audit date 3 December 2026. The baseline was `12693851ffcb5c25a24271e3c799e84d7d9960ca` on `main`. Tests used loopback PostgreSQL 17, Redis 8, SQLite, headless Chrome and synthetic customer, administrator and payment fixtures. GitHub Actions uses PostgreSQL 17 and Redis 7. Local builds used the same Node version as Actions, 24.22.1. The Render process version requires confirmation in its deploy log. The release workflow records the candidate SHA, deployment and smoke results. A successful readiness response alone cannot establish which SHA serves traffic.

## Findings

| Severity | Finding and supporting evidence | Remediation and retest |
| --- | --- | --- |
| High, test tooling | The PostgreSQL offer test registered unconditional table-wide deletion before checking for a fresh database. A refusal could still run this cleanup on pre-existing fixture records. | Removed both deletes. A nonempty disposable database rejected the test and retained its sentinel. The disposable container owns teardown. |
| Medium | Both offer repositories served media from unpublished offers. The shared redirect also consulted the CDN mapping before checking whether the route could serve that media. The public response had a one-year immutable lifetime. | Check publication and resource type before delivery or redirection. Draft media uses a protected administrator route with private, no-store caching. Publishing can upload retained draft media. Previously distributed public URLs and client copies can persist. |
| Medium | Redis command timeouts and connection failures in authentication produced an internal error even though persistence was unavailable. | Return 503 and Retry-After for recognized dependency failures. Include a sanitized diagnostic code. Verify that a failed session issue produces no session cookie. |
| Medium | A green CI job could skip the joint PostgreSQL/Redis identity test because its step lacked the disposable Redis URL. | Pass the Redis fixture URL to the PostgreSQL step. Exercise customer sync, session issue, rotation, expiry metadata and revocation against real stores. |
| Medium, release | The original release stopped at the service-ID preflight. After the owner updated that secret, the next run stopped at an unauthenticated GitHub head lookup with HTTP 403. Neither attempt reached host deployment. | Use the job's read-only repository token for the branch check and exclude it from the Vercel child environment. The exact-commit and service identity gates remain active. |
| Medium, release | The production artifact scanner classified the deployed browser's Firebase web key as a GCP secret. | At build time allow only the exact configured public web key, in static JavaScript, under the GCP and generic API-key detectors. The GCP-only exception reproduced a second finding from the generic detector on the already-published application bundle. The synthetic two-key regression accepted the configured key and detected the other key. History and all other secret rules retain their normal scope. |
| Low | Location validation and missing-list responses omitted the request ID and the latter permitted public caching. Ordinary requests lacked safe route/status/duration diagnostics. | Return the same request ID in the error body and response header, disable caching of these errors, and log production request completion with route templates, method, status, severity and elapsed time. Omit raw URLs, bodies, headers, IDs from paths and identity values. |
| Low | Offer detail loaded and mapped the entire public list to find one row. | Use the existing indexed single-record lookup, check publication, and bound IDs to the PostgreSQL integer range. Draft and archived offers remain unavailable through this route. |

No schema or migration changes. No changes to role assignment, authentication methods, UI, live-payment settings or existing customer records.

## API inventory and exercised boundaries

62 distinct method/path combinations across all configured modes. This counts the parameterized location route once, includes both health probes, and excludes implicit OPTIONS/HEAD. The production foundation with identity configured mounts 21. An independent loopback sweep exercised one contract per route, covering 14 HTTP 200, 1 HTTP 400, 9 HTTP 401, 32 HTTP 403 and 6 HTTP 404 responses. Each case checked the status and request ID. Some tests intentionally stop at an authorization boundary. A route hit does not establish coverage of every input, concurrency scenario or failure permutation.

The table uses paths under `/api/v1` except the two health endpoints.

| Surface | Registered method and paths |
| --- | --- |
| Infrastructure and public catalog | GET /health/live, /health/ready, /locations/:level, /categories, /products, /products/:slug, /special-offers, /special-offers/:id, /catalog-images/:id, /catalog-videos/:id, /special-offer-media/:id |
| Identity | GET /auth/captcha, /auth/me, /auth/admin, /auth/checkout-profile. PUT /auth/checkout-profile. POST /auth/session, /auth/session/revoke, /auth/logout |
| Customer orders and delivery | GET /orders, /orders/:id, /pincodes/:pincode, /delivery/slots. POST /orders, /checkout/preview |
| Cart and inquiries | GET /cart, /inquiries/captcha. POST /cart/items, /inquiries. PATCH and DELETE /cart/items/:lineId |
| Payment pilot | GET /payments/test/status, /payments/attempts/:id/status. POST /payments/attempts, /payments/verify, /webhooks/razorpay |
| Local management | GET /admin/analytics, /admin/audit, /admin/orders, /admin/inquiries, /admin/offers, /admin/offer-media/:id. POST /admin/products, /admin/offers. PATCH /admin/products/:id, /admin/offers/:id, /admin/inquiries/:id. DELETE /admin/orders, /admin/orders/:id, /admin/inquiries, /admin/inquiries/:id, /admin/products/:id, /admin/offers/:id |
| Payment review and refunds | GET /admin/payment-review, /admin/refunds. POST /admin/payment-review/:id/reconcile, /admin/refunds, /admin/refunds/:id/check |
| Legacy fixture login | GET, POST and DELETE /admin/session. GET /admin/session/status. This router is opt-in for fixtures. |

## Data, authentication and operational checks

- The client exchanges a Firebase token for an opaque session cookie. The server checks token revocation, recent verified Google authentication for administrators, the configured UID, the active PostgreSQL singleton role and a host/action-bound Turnstile result. It issues the cookie after the checks and Redis write. Cookie flags, origin/CSRF enforcement, session ownership, idle and absolute expiry, rotation, revocation and logout have regression coverage. The current server bootstrap supplies no OTP or passkey requirement.
- PostgreSQL order creation locks stock, derives totals in integer paise and scopes reads by customer. Tests cover simultaneous reservations, retries, signed simulated captures, amount mismatches, late capture, duplicate webhooks and reconciliation. The refund regression checks two simultaneous requests with one key, one gateway submission, the refund cap, status refresh and the remaining balance.
- Readiness queries PostgreSQL and pings Redis. Liveness does not depend on either service. Connection limits and timeouts are configured in the foundation adapter. The API limits active work and closes its listener and stores during shutdown. A real production failover, pool saturation, or long-duration memory soak was outside the observed results.
- In production the delivery and payment pilots are disabled. A 404 from the pincode endpoint in that configuration means the route is unmounted. The loopback fixture accepts valid six-digit nonzero-leading pincodes, and malformed values return 400. Real service-area data and live payment processing need a separate launch decision.
- Production management writes backed only by the local catalog remain gated. Permission to reach the administrator dashboard does not activate that local store in production.

## Performance

The same 1,006-offer in-memory SQLite fixture served 10 warmup requests followed by 80 serial requests for one offer, using Node 24 on loopback. Before the lookup change median latency was 4.44 ms and p95 was 6.29 ms. Afterward median latency was 1.29 ms and p95 was 2.94 ms. These are local single-client measurements. No hosted latency or cold-start improvement was measured.

## Verification and release

Local checks passed for 26 API/security tests, five saved-bag tests, five real-store integration tests, and one Chrome checkout test using a simulated gateway. Four prerender/SEO cases also ran. The integration suite verified HTTP 503 during PostgreSQL and Redis outages, HTTP 200 liveness, and HTTP 200 readiness after reconnecting Redis. All nine existing migrations applied to fresh disposable databases. Dependency audit reported zero vulnerabilities. The Git history, candidate patch and built-storefront Gitleaks scans reported no findings, and actionlint passed. A stopped Docker engine initially refused the Redis connection. One parallel Vite fixture run timed out. Docker was restarted, the fixtures recreated, and the regular npm suite rerun successfully in sequence.

The original GitHub run passed its verification job. Both release attempts on that baseline stopped before Render deployment. Public read-only checks returned HTTP 200 for Render readiness and the Vercel administrator HTML, product API, anonymous session and CAPTCHA configuration. These checks do not authenticate a person. GitHub subsequently verified all checks on candidate 47f60f2. Its release stopped at the Vercel artifact scan before a Render deployment. The subsequent scanner fix retains all other finding classes and reports only the detector and artifact type on failure. The new release requires a green verification job, matching Render SHA and foundation readiness, then a matching Vercel deployment and API smoke tests.

The following items require separate evidence before production sign-off: a personal Google login and interactive CAPTCHA on the deployed release, an owner-authorized hosted admin-row check if login fails, provider dashboards for exact live revisions when release API preflight fails, and a real sandbox payment/webhook for external provider integration. No production credentials, secrets or user records were used as test fixtures. PostgreSQL and Redis failover under sustained load, exhaustive payload/role/fault combinations, multi-browser sign-in and Render cold-start measurements remain unverified.

## Staged deployment investigation, 4 December 2026

All 41 checks passed for `a8ab867`. Render served that commit and passed readiness. The generated Vercel URL then returned HTTP 302 to Vercel's authentication endpoint, carrying the original administrator page as its return URL. The client used redirect-error mode, which classified this response as a network failure. Promotion stopped and the release restored Render to `a0c00ce`; its readiness check returned HTTP 200. A read-only Actions run verified the protected deployment and the redirect without recording its query string. The corrected gate recognizes this exact staged response. Production must serve the administrator document directly with its security policy and pass the products, offers, CAPTCHA and anonymous-session checks.

[Read-only diagnostic](https://github.com/iamh2s/Srikanagadharasweets/actions/runs/47263041284) · [Rollback evidence](https://github.com/iamh2s/Srikanagadharasweets/actions/runs/47149148736)

The next run passed all 43 tests and verified Render readiness on `bdfcfc8`. The staged redirect was recognized. The separate Vercel CLI promotion failed. An authenticated project read with `rollbackInfo=true` then showed no recorded promotion and confirmed the production domain still pointed at `f5a0b01`. The release now requests promotion through Vercel's project-scoped promotion endpoint after the same verified CLI upload and staging checks. It distinguishes explicit provider rejection from an uncertain network outcome, then independently checks the production alias and storefront APIs.

[Promotion-state evidence](https://github.com/iamh2s/Srikanagadharasweets/actions/runs/47264581333) · [Vercel promotion API](https://vercel.com/docs/rest-api/reference/endpoints/projects/points-all-production-domains-for-a-project-to-the-given-deploy)

## Rollback

Use the release logs to identify the previous live frontend and backend deployment IDs. Restore the previous Vercel production deployment, then the previous Render deployment after checking migration compatibility. Verify Render readiness and same-origin storefront API responses. The workflow checks for an unexpected or in-progress deployment before attempting recovery. Preserve the database and Redis contents. The operator should check both dashboards before manually intervening after an ambiguous promotion.

[Baseline Actions run](https://github.com/iamh2s/Srikanagadharasweets/actions/runs/47090248231) ? [Release checklist](TEST_DEPLOYMENT_CHECKLIST.md)
