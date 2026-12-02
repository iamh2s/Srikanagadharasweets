# Project Drawbacks

This document records current operational and maintainability drawbacks based on the analyzed source. It does not imply a target architecture or migration decision.

## Runtime and mode complexity

The application supports preview, Firebase local, PostgreSQL foundation, SQLite catalog, and test-payment configurations. This provides flexible development, but it also creates many mode combinations that must remain synchronized across the frontend, Express server, environment schema, scripts, and documentation.

Evidence:

- Mode validation in [server/config/environment.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/config/environment.ts:1)
- Multiple application modes in [server/index.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/index.ts:44)

## Dual catalog and order storage

Catalog and order behavior are split between SQLite preview storage and PostgreSQL foundation storage. Some UI behavior can therefore differ between preview and foundation deployments.

Impact:

- Different persistence semantics
- Different setup and test procedures
- Increased risk that a preview-only fix does not apply to foundation
- More files and route branches must be maintained

## Separate session implementations

Customer and super-admin foundation sessions use Redis/Prisma-backed identity, while the local password admin session uses an in-process `Map`. The local implementation is intentionally loopback-only, but it is not horizontally scalable and sessions disappear with process restart.

Evidence: [server/adminSession.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/adminSession.ts:25)

## Legacy payment routes remain

Legacy Razorpay test routes coexist with the foundation payment implementation. Their behavior is a migration seam and should not be used as a general payment reference.

Evidence:

- [server/razorpayTest.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/razorpayTest.ts:144)
- [server/infrastructure/commercePayments.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/infrastructure/commercePayments.ts:133)

## Large page and route modules

Several page components and Express modules combine presentation, state, validation, route composition, and service integration. This raises the cost of localized changes and makes unit ownership less explicit.

Notable examples:

- `src/pages/CustomerCommerce.tsx`
- `src/pages/AdminPage.tsx`
- `server/app.ts`
- `server/infrastructure/commercePayments.ts`

## Environment-dependent behavior

Several features are enabled by environment variables, including local Firebase admin, order test data, payment test data, PostgreSQL catalog, Redis, Firebase credentials, and Razorpay credentials.

Drawbacks:

- Incorrect `.env` combinations can silently change behavior
- Operational documentation must stay synchronized with Zod validation
- Reusing test credentials in a production-like environment may cause unintended test transactions

## Infrastructure coupling in application code

Foundation route modules depend directly on Prisma and provider-specific payment types. This simplifies the current implementation but makes provider or persistence replacement more invasive.

## Generated output and local artifacts

The repository excludes `dist`, `dist-firebase`, generated Prisma output, and environment files. These exclusions reduce source churn but require correct build and provisioning steps before runtime.

## Testing coverage is mode-specific

The test scripts cover API, catalog, admin, payment, PostgreSQL orders, browser checkout, and saved bag flows. Browser and PostgreSQL tests require external configuration and executable/browser availability, so they are more expensive to run than unit-style tests.

Evidence: [package.json](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/package.json:5)

## Security and operational documentation dependence

The project depends heavily on ignored environment files and local credential setup. A secure developer machine is required to avoid accidental secret reuse, but the setup documentation should continue to avoid placing values in source control.
