# Independent security baseline · 20 November 2026

## Catalog candidate review

An independent auditor inspected the public, read-only Express routes, TypeScript data source, query validation, JSON error handling, loopback listener, Vite proxy, rate limiting, lockfile and tests. The first candidate lockfile audit reported four affected transitive packages including Critical proxy-addr (GHSA-jqcg-44mw-7w3h) and High body-parser (GHSA-27r3-jxmh-p828). The other affected packages were ip-address and qs. The catalog routes do not enable a body parser and the app uses Express's default untrusted proxy configuration.

The backend engineer updated the transitive resolutions. Independent re-audit of lock blob a1918ec3a1d1292439417ef0ff2e827e0894fb97 returned exit 0 and zero advisories across 276 dependencies. Installed remediation versions were proxy-addr 2.0.8, body-parser 2.4.0, ip-address 10.7.6 and qs 6.17.1. For a future public or multi-instance deployment, specify and test trusted proxy configuration and a shared rate-limit store. Review applies to the local catalog milestone.

Reviewer: Security Auditor subagent. Scope: existing storefront source and npm lockfile. No confirmed Critical or High issue emerged from those checks. Production security approval is pending an actual server implementation, deployment configuration and independently reviewed candidate.

| Area | Evidence | Required follow-up |
| --- | --- | --- |
| Access control, authentication and session design | No server login or order API found. Browser storage holds cart/wishlist selections. | Test owner-scoped account, guest and admin access, session rotation, logout, HttpOnly/Secure/SameSite cookies, CSRF protection and explicit allowed origins. |
| Input and injection | shoppingStorage.ts validates saved product IDs, weights and positive safe integer quantities. TS/TSX scan found no matches for selected raw HTML rendering, eval, cookie access, fetch, Axios or WebSocket patterns. | Validate bounded request bodies, allowlisted MongoDB fields/operators, contextual rendering and uniform errors at actual endpoints. |
| Order and payment integrity | App.tsx calculates display totals. ShoppingOverlays.tsx constructs an editable inquiry. storeContact.ts encodes mail body and subject. | Reprice, check ownership and stock, verify provider signatures and amounts on server, deduplicate events and reconcile before marking paid. |
| Secrets and cryptography | VITE_STORE_CONTACT_EMAIL is a public destination. Git history and deployed TLS/headers were unavailable for inspection. | Review staged files and history when available. Keep server secrets out of Vite, fixtures and logs. Inspect deployment CSP, HTTPS, session configuration and backups. |
| Components and supply chain | npm audit against the official registry returned exit 0 and zero advisories across 200 dependencies in the current lockfile. | Repeat on the approved candidate and any new server dependencies. Review package provenance and install scripts when dependencies change. |
| Logging, availability and external requests | Hosted controls, monitoring, rate limits and future server-side outbound calls have no runtime evidence. | Review redaction, order audit events, rate limiting, request timeouts and permitted destinations. Test degraded provider behavior on test infrastructure. |

Audit command: `npm.cmd audit --package-lock-only --json --registry=https://registry.npmjs.org --fetch-retries=0 --fetch-timeout=15000`. Dynamic security testing was not executed. This baseline covers selected OWASP risk areas; a candidate-specific OWASP Top 10 review is due in phase 6.

For each future finding capture severity, affected control, base/candidate SHA, observed evidence, impact, owner, remediation and independent retest. Escalate Critical and High findings to the owner and Astra High with sensitive details redacted. Record outstanding risks explicitly in the merge recommendation.


## Customer pages and admin UI review, 20 November 2026

AGENT NAME: Independent security auditor
TASK: Review customer and admin preview storage and write boundaries.
STATUS: Source review complete.
FILES MODIFIED: None by reviewer. Coordinator recorded this report.
IMPLEMENTATION SUMMARY: Admin catalog edits and sample queue updates use component state. The Express service exposes public catalog GET operations. Checkout stores a local demo summary and cannot mark a payment as paid.
TESTS EXECUTED: Independent read-only source inspection and targeted write/sink review.
TEST RESULTS: No confirmed Critical or High issue within the reviewed scope. Dynamic security tests: Not executed.
SECURITY CONSIDERATIONS: Manually saved demo addresses are readable by anyone sharing the browser profile. The address book and privacy notice disclose this. Use fictional addresses.
UNRESOLVED ISSUES: Real identity, private account storage, server-authorized admin writes, payment verification and order fulfillment require backend work.
BRANCH: codex/backend
COMMIT HASH: Not available for uncommitted UI. Base 561da10.
RECOMMENDED NEXT ACTION: Review the preview before approving transactional backend work.

## Admin preview sign-in review

AGENT NAME: Independent security reviewer  
TASK: Review password handling, session lifecycle, CSRF checks, proxy settings, and admin screen access.  
STATUS: Reviewed working tree. No Critical or High findings in this scope.  
FILES MODIFIED: docs/security-review.md  
IMPLEMENTATION SUMMARY: Inspected server/adminSession.ts, its mounting in server/app.ts, src/pages/AdminPage.tsx, scripts/start-admin-local.ps1, and vite.config.ts. The local launcher prompts privately and binds the API to loopback. Session creation uses 32 random bytes. The server stores token digests, checks expiry, revokes on logout, and disables login when credentials are missing. Mutations require a custom header and reject conflicting origins. The proxy preserves Host.  
TESTS EXECUTED: node --test server/adminSession.test.mjs  
TEST RESULTS: Four tests passed, covering sign-in and revocation, request restrictions and throttling, missing configuration, and production cookie attributes.  
SECURITY CONSIDERATIONS: Low-severity stale admin preview after logout in another tab was reported to the implementation owner. Static retest confirmed the revised component rechecks the server on focus and pageshow and closes the workspace on failure. Browser cross-tab retest by auditor: Not executed.  
UNRESOLVED ISSUES: Sessions and rate limits are process-local. The panel edits sample data only.  
BRANCH: codex/backend  
COMMIT HASH: Not available for working changes. Base 561da10bbdd4446ef8ec0c21671568cf549f7be5.  
RECOMMENDED NEXT ACTION: Include the session checks whenever a real admin data or mutation endpoint is introduced.
# Non-payment hardening follow-up

- **Finding** Critical dependency advisory GHSA-ghv9-86vm-4v8m in Prisma's transitive Windows process-spawning path.
- **Owner** Dependency maintenance.
- **Base commit** `76ebcff3d7249a546a878a8be30b922f948aade9`. The candidate is the local working tree.
- **Remediation and retest** The lockfile resolves `cross-spawn` to 7.1.2 via an npm override. Both the production-only and full lockfile audits reported zero vulnerabilities. The API build regenerated the Prisma client successfully. The CI workflow runs migrations against disposable PostgreSQL databases.
- **Open verification** Confirm the enforced storefront CSP on staging with the deployed Firebase settings. Run the CI secret scans and integration suites, verify runtime monitoring and backup restoration, and record independent review against the release commit.

## Multiple Super Admin candidate review · 5 December 2026

AGENT NAME: Independent security auditor
TASK: Review Super Admin invitations, acceptance, revocation, session invalidation, owner protection, bootstrap provisioning and the management UI.
STATUS: Source review complete. No Critical or High findings. Two Medium findings need an owner decision or backend remediation before merge.
FILES MODIFIED: docs/security-review.md
IMPLEMENTATION SUMMARY: Inspected `git diff main...HEAD` plus uncommitted changes to server/provisionAdmin.ts, server/orders.postgres.test.mjs and docs/SUPER_ADMIN_MANAGEMENT.md. Scope: superAdminManagement.ts, firebaseIdentity.ts, identity.ts, postgresAdmin.ts, the 20261205000100 migration, provisionAdmin.ts, checkFirebaseAdmin.ts and SuperAdminManagement.tsx.
TESTS EXECUTED: `npm run test:api`; `npx tsc -b`; `npm audit --package-lock-only` against the official registry (lock blob 22ff45cccaa6ce8663c108befc66ae3ef1e218c5). PostgreSQL and Redis suites (`test:orders:postgres`, `test:checkout:browser`): Not executed. No disposable database or Redis URL was configured. Dynamic testing against a deployed environment: Not executed.
TEST RESULTS: test:api 25 passed, 0 failed, 1 skipped. TypeScript build exit 0. Audit: 0 vulnerabilities.
SECURITY CONSIDERATIONS:
- Verified controls: every route sits behind `adminOnly`, which applies the session, CSRF and Origin checks. Changes require a Google sign-in from the last 5 minutes. A table lock serializes changes and re-checks the acting administrator's session version inside the transaction. Revoking an account increments `sessionVersion` and sets `authNotBefore`, so existing Redis sessions and older ID tokens are rejected on the next request. Acceptance requires a `google.com` sign-in with a verified email that matches the Firebase Google provider email, a sign-in after the invitation was issued, and an unused, unexpired, unrevoked invitation consumed under a conditional update. A database trigger and a unique partial index protect the owner row. Bodies are limited to 1 KB and strict schemas reject unknown fields. Photo URLs are restricted to `lh*.googleusercontent.com`. React escapes all rendered text.
- **M-1 Medium: pending invitations outlive their inviter's revocation.** Evidence: `acceptAdminInvitation` in server/infrastructure/superAdminManagement.ts does not check that `invite.invitedBy` is still an active administrator. The account-revoke handler leaves invitations issued by the revoked administrator in place. Impact: a compromised administrator can issue invitations to Gmail accounts the attacker controls. If the owner then revokes that administrator, the attacker can still accept those invitations for up to 24 hours and regain admin access. Remediation: in the same transaction as the revocation, revoke the target's pending invitations, and reject acceptance when the inviter is inactive. Add a regression test. Owner: Backend. Retest: Pending.
- **M-2 Medium (owner decision): every non-owner Super Admin can manage access, and administrator MFA is off.** Evidence: the only accounts protected from revocation are the owner and the caller's own account. `requireMfa` is not passed in server/index.ts (removed in 01563c6). Impact: one phished Gmail session (within the 5-minute re-authentication window) can create more administrators and revoke other non-owner administrators. Only the owner can recover, and only one owner exists. Remediation options: limit invitation, revocation and restoration to the owner (or a separate "access manager" flag), and/or require Firebase MFA or a passkey step-up for access changes. Owner: Project owner to decide; Backend to implement. Retest: Pending.
- **L-1 Low: Gmail addresses are not canonicalized.** `john.doe@gmail.com` and `johndoe@gmail.com` are the same mailbox but are treated as different emails. An invitation sent to a variant that differs from the Firebase account's email can never be accepted, and the duplicate check misses it. This is a usability issue, not privilege escalation, because acceptance compares the address the directory reports. Remediation: canonicalize Gmail addresses (remove dots and any `+tag`) for duplicate checks, or warn when the address differs from the Firebase account's email. Owner: Backend.
- **L-2 Low: no limit on administrators or pending invitations.** Remediation: cap pending invitations, for example at 10, and alert the owner when an invitation is created. Owner: Backend.
- Note on the uncommitted provisionAdmin.ts: it now uses `createMany skipDuplicates` together with the unique owner index instead of a table lock. It never replaces or reactivates an owner and fails closed with `OWNER_UID_MISMATCH` or `OWNER_INACTIVE`. Running it at startup means that whoever controls `SUPER_ADMIN_UID` becomes owner of an empty database. Before relying on startup provisioning, keep that variable under deployment-secret controls and confirm the runtime supports `import.meta.main` (Node ≥ 22.18 / 24.2; local Node 26.13.1).
UNRESOLVED ISSUES: M-1 and M-2 are open. The PostgreSQL migration, concurrent bootstrap and invitation/Redis revocation tests have not been run by this reviewer.
BRANCH: codex/multiple-super-admins
COMMIT HASH: Base 83815b9ee4556440cb01f0899afd5de4d3c619cd. Candidate c1d33d0aa82634954ed0c7c62a3bf9982052e528 plus uncommitted working-tree changes.
RECOMMENDED NEXT ACTION: Backend fixes M-1. The owner decides M-2 (owner-only management and/or MFA step-up). Integration runs the PostgreSQL and Redis suites on disposable infrastructure. The auditor then retests the committed candidate before the owner authorizes merge.
