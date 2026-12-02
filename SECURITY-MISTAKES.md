# Security Mistakes and Security Notes

## Summary

No high-confidence exploitable vulnerability was found in the reviewed project behavior. Local environment credential risks have been remediated: the weak admin password and configured database/payment credential values were removed or replaced, and the admin password minimum is now 12 characters.

The following controls are already present:

- Helmet and `nosniff` headers
- API rate limiting
- Exact-origin and custom-header checks
- CSRF validation for state-changing customer and admin actions
- HttpOnly application cookies
- `__Host-` cookie naming in secure mode
- Timing-safe credential comparison
- Zod environment and request validation
- Loopback-only foundation ports
- PostgreSQL and Redis bound to `127.0.0.1`
- Environment files excluded by `.gitignore`

## Security findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | 🟡 MEDIUM | .env.admin-local | 2 | Weak admin password; remediated by rotating it and enforcing a 12-character minimum | 10/10 |
| 2 | 🟡 MEDIUM | .env.foundation | 15-16, 62-63 | Secret-like PostgreSQL and Razorpay test credentials; PostgreSQL rotated and Razorpay values removed | 9/10 |
| 3 | 🟡 MEDIUM | .env.admin-local | 8-9 | Razorpay test key material; remediated by removing configured values | 9/10 |

`FIREBASE_PROJECT_ID` and `VITE_FIREBASE_*` values are Firebase web configuration values. The Firebase API key is public client configuration, not a Firebase Admin secret.

## 1. Weak local admin password

The local password admin flow permits a 4-character password only when `ADMIN_LOCAL_SHORT_PASSWORD=1`, otherwise its local minimum is 8 characters. The current environment sets the configured password to `1234`.

Source: [.env.admin-local](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.env.admin-local:2)

Implementation: [server/adminSession.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/adminSession.ts:28)

Risk:

- The password is easy to guess if loopback access is shared or the local server is accidentally exposed
- Environment validation should enforce a strong default even in development

Recommended action:

- Replace the password with a unique high-entropy local value
- Keep `ADMIN_LOCAL_SHORT_PASSWORD=0`
- Rotate the value after any workspace or machine sharing
- Continue enforcing loopback binding

## 2. Secret-like local database and payment credentials

The foundation environment contains a configured PostgreSQL password and Razorpay test credentials. The environment file is ignored by Git, and PostgreSQL is loopback-bound, but local credential values can still be exposed through screenshots, backups, shell history, or accidental sharing.

Sources:

- [.env.foundation](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.env.foundation:15)
- [.env.foundation](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.env.foundation:62)
- [compose.foundation.yml](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/compose.foundation.yml:7)

Recommended action:

- Treat the values as rotateable credentials
- Keep them in ignored local environment files or a secret manager
- Use separate test and production providers
- Never place secret values in `VITE_*` variables
- URL-encode database passwords and keep `DATABASE_URL` consistent with the Compose password

## 3. Razorpay credentials in an alternate local environment file

The admin-local environment also contains Razorpay test key material. Test credentials are less severe than production credentials, but they should still be unique and not pasted into documentation or commits.

Source: [.env.admin-local](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/.env.admin-local:8)

Recommended action:

- Prefer one authoritative ignored environment file for each runtime
- Rotate any test credentials shared outside the machine
- Use environment schema validation to reject placeholder secret values

## Positive security controls

### API protections

Helmet is enabled in [server/app.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/app.ts:116), and API rate limiting is registered there as well.

### Identity and sessions

Customer/admin identity verifies Firebase accounts and maintains server-side sessions. Mutating endpoints require same-origin headers and CSRF tokens. See [server/security/identity.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/security/identity.ts:52).

### Environment guardrails

The Zod environment schema rejects unsafe mode combinations and requires foundation services and credentials where needed. See [server/config/environment.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/config/environment.ts:1).

### Payment ownership

Payment attempts verify order ownership and amount/receipt provider values. See [server/infrastructure/commercePayments.ts](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/server/infrastructure/commercePayments.ts:133).

### Loopback foundation services

PostgreSQL and Redis ports are restricted to `127.0.0.1` in [compose.foundation.yml](/C:/Users/harih/OneDrive/%EB%AC%B8%EC%84%9C/SRI%20KANAGADHARA%20SWEETS/Sri-Kanagadhara-sweets/.worktrees/backend-phase1/compose.foundation.yml:1).

## Source-control checklist

- Confirm `.env`, `.env.*`, keys, and PEM files are ignored
- Keep `.env.example` free of real values
- Run secret scanning before publishing
- Rotate credentials if an ignored file is copied or uploaded
- Never use Firebase web config values as substitutes for server Admin credentials
