# Multiple Super Admins

## Access and invitations

Open **Super Admin Management** from the protected dashboard. Use **Add Super Admin** and confirm the recipient’s Gmail address. Invitations last 24 hours. The recipient opens the admin sign-in page, completes Turnstile and signs in with the invited Google account. The dashboard accepts a pending invitation during that successful Google sign-in. Share the existing admin sign-in address with your invitee. The app saves the invitation without sending an email.

The backend resolves existing Firebase accounts by verified Gmail and pins the invitation to their Firebase UID. A first-time account is bound only after token verification and a matching verified Google directory account. PostgreSQL stores one invitation per normalized address and one administrator per UID. Acceptance writes the administrator and audit event in the same transaction as consumption.

Gmail ignores dots and `+tags`, so duplicate checks and acceptance compare that canonical mailbox. At most 10 invitations can be pending at once; the API answers `409 ADMIN_INVITATION_LIMIT` until one is revoked, accepted or expires. Revoking an administrator also revokes the pending invitations they sent, in the same transaction, and acceptance fails while the inviter is inactive.

Only the store owner manages access. Decision M-2, recorded 5 December 2026 by the master agent on the owner's delegation, and reversible: inviting, reissuing and revoking invitations, and revoking or restoring administrators, are owner-only. Other Super Admins keep every other admin power but receive `403 OWNER_REQUIRED` on those routes, and the management screen hides those controls for them. The server refuses a non-owner before any directory lookup and checks again inside the management transaction. MFA or passkey step-up for access changes is not in scope.

Inviting, revoking, restoring and reissuing require an active administrator session created from Google authentication within five minutes. The backend checks the actor again inside the management transaction. These requests require the existing exact origin, CSRF token and Redis rate limit. Existing Turnstile checks also apply to new administrator sessions.

The original owner and the signed-in administrator have protected controls. The database protects the original owner’s account and core authorization fields. Revocation increments the account’s session version in PostgreSQL. On every protected request, the server checks the Firebase account, Redis session and PostgreSQL role, status and version. Restoration requires fresh Google authentication after the restoration. Existing customer sign-in uses its separate authorization path.

## Management API

`GET /api/v1/admin/administrators` returns administrator accounts, unaccepted invitations, the 50 most recent administrator access events and `canManage`, which is true only for the owner. `POST /api/v1/admin/administrators` accepts `{ "email": "recipient@gmail.com" }`. `PATCH /api/v1/admin/administrators/account/:id` and `/api/v1/admin/administrators/invitation/:id` accept `{ "action": "revoke" }` or `{ "action": "restore" }`. Restoring an invitation reissues it for 24 hours. An expired or revoked invitation remains bound to the original verified Firebase UID if one was recorded.

The server uses Firebase Admin for ID token verification and user lookup. Its credentials stay on the backend. [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens) ? [Firebase user lookup](https://firebase.google.com/docs/auth/admin/manage-users)

## Deployment

Keep the existing `SUPER_ADMIN_UID` as the bootstrap owner. Keep the existing `DATABASE_URL`, `REDIS_URL`, Firebase Admin credentials, `FIREBASE_PROJECT_ID`, `AUTH_ORIGIN` and Turnstile settings. Enable the dashboard using the existing `POSTGRES_ADMIN_ENABLED=1` setting. Additional administrators are configured through the dashboard.

1. Verify a PostgreSQL recovery point and run the migration against a disposable database with the previous administrator schema.
2. Confirm the original UID is provisioned and run the approved Render rollout. Apply `npm run db:migrate` before starting the new API. The new migration retains the original row and UID, marks it as owner, removes the singleton check, and adds invitation and session metadata. Existing migrations remain in their current order.
3. Check Render readiness and run `npm run auth:check-firebase -- --check-admin-access` from an authenticated operator environment. Verify the original owner can sign in and the management API rejects a guest.
4. Promote the matching frontend on Vercel through the approved release workflow. Verify invitation and revocation with a designated test administrator and confirm the intended audit entries.

The Render Start Command is `npm run db:migrate && npm run db:provision-admin && exec npm run start:api`, so every start runs the owner check. The check reads the configured owner's Google identity and PostgreSQL record, and it writes only to bootstrap a database that has no owner.

Admin rights are read from the database on every request, so the check is a consistency alarm, not enforcement. It stops startup only when the owner row contradicts `SUPER_ADMIN_UID`, with code `OWNER_UID_MISMATCH` or `OWNER_INACTIVE`, or when a repair of the row is refused (see below). The `super_admin_provision` log line then shows `blocking: true`. Keep the service stopped and plan an owner-approved fix of the row or of `SUPER_ADMIN_UID`.

Every other result logs `ok: false` with the stage, a safe code and `blocking: false`, and the API starts. That includes `OWNER_MISSING`, which fails safe because owner-only routes then refuse everyone, and it includes configuration, Firebase and database errors. A check that takes longer than 10 seconds logs `PROVISION_TIMEOUT`, and the API starts.

### Recovering from OWNER_UID_MISMATCH

`OWNER_UID_MISMATCH` means the owner row holds an earlier Firebase UID than `SUPER_ADMIN_UID`. If `SUPER_ADMIN_UID` is the right account, the next start can replace the row's UID once:

1. In the Firebase console, open **Authentication > Users** and confirm that `SUPER_ADMIN_UID` is the UID of the owner's Google account. The check refuses a disabled or unverified account and one without Google sign-in.
2. In the API service's environment, set `OWNER_UID_REPAIR` to the same value as `SUPER_ADMIN_UID`, then deploy.
3. Look for `"code":"OWNER_UID_REPAIRED"` in the `super_admin_provision` log line. The API then starts.
4. Delete `OWNER_UID_REPAIR` from the environment. It does nothing once the row matches, but don't leave it set.

The repair runs in one transaction. It switches the owner-protection trigger off and writes the new UID to the owner row. It ends the earlier owner's sessions, clears that account's email and photo, and switches the trigger back on. It also revokes that account's passkeys and the pending invitations the earlier UID sent and records **Administrator owner identity replaced** in the access log, with no UID or email. Other administrators keep their access.

If anything fails, the transaction rolls back, nothing changes and startup stays blocked:
- `OWNER_REPAIR_CONFLICT`: another administrator row already holds `SUPER_ADMIN_UID`. Plan an owner-approved fix of that row first.
- `OWNER_REPAIR_DENIED`: the API's database user does not own the `Administrator` table, so it cannot switch the trigger. Run the repair start as the user that ran the migrations.
- `OWNER_UID_MISMATCH` with stage `postgres_owner_repair`: the repair failed for another reason. For example, another connection held a lock on the `Administrator` table for more than 3 seconds. Check the database, then deploy again.

A repair still running after 10 seconds logs `OWNER_UID_MISMATCH` with stage `postgres_owner_repair`, the command exits and the transaction rolls back, so startup stays blocked. Deploy again and check the log. The repair is for PostgreSQL only; the MySQL branch needs its own port before the cutover.

## Rollback

Restore the last approved Vercel and Render application deployments after verifying API and migration compatibility. Leave the additive migration, owner row and administrator records in PostgreSQL. The previous production binary uses the original administrator row at ID 1, which the migration preserves. Additional accounts require the new application code. Before reintroducing the new code, review outstanding invitations and access changes made during the rollout. Keep the migration applied and verify the original owner and readiness after rollback.
