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

## Retest: Multiple Super Admin, release 1 (04d0998) · 5 December 2026

AGENT NAME: Independent security auditor (ethical hacker)
TASK: Retest the findings of the Multiple Super Admin review above for release 1. I retested on three exact commits of `codex/multiple-super-admins`: 4dcf971 (M-1, L-1, L-2), e971111 (M-2) and 04d0998 (R-1, M2-1 and R-3, which I raised during the first two retests). The review above stays unedited. This section replaces its retest status.
STATUS:

| Finding | Fixed in | Retest status |
| --- | --- | --- |
| M-1 Medium: pending invitations outlive their inviter's revocation | 4dcf971 | Fixed, retested: pass |
| M-2 Medium: every non-owner Super Admin can manage access | e971111 | Fixed by owner-only management (the owner's decision, without an MFA step-up), retested: pass |
| L-1 Low: Gmail addresses are not canonicalized | 4dcf971 | Fixed, retested: pass |
| L-2 Low: no limit on pending invitations | 4dcf971 | Fixed with a cap of 10, retested: pass |
| R-1 Low: the canonical mailbox key drops the domain | 04d0998 | Fixed, retested: pass |
| M2-1 Low: acceptance doesn't require an owner-issued invitation | 04d0998 | Fixed, retested: pass |
| R-3 Info: addresses whose mailbox name starts with `+` | 04d0998 | Fixed, retested: pass |
| R-2 Info: the owner's own mailbox can be invited by mistake | Not changed | The invitation can never be used. It only takes one of the 10 slots for 24 hours. |
| M2-2 Info: every Super Admin can read the access list | Not changed | Accepted. This matches the owner's decision. |
| M2-3 Low: provisioning can skip silently on Node older than 24.2 | Not changed | Open. Owner: DevOps. |

Step 1 (multiple Super Admins) is confirmed from a security standpoint. No Critical, High or Medium finding is open at 04d0998.

FILES MODIFIED: docs/security-review.md
IMPLEMENTATION SUMMARY: Verified in code at 04d0998 (server/infrastructure/superAdminManagement.ts, server/infrastructure/firebaseIdentity.ts, server/provisionAdmin.ts):
- **M-1.** Revoking an administrator revokes that administrator's pending invitations in the same transaction and writes one audit event for each. Acceptance checks the inviter inside the serialized transaction.
- **M-2.** Invite, reissue, revoke-invitation, revoke-account and restore-account all pass an `ownerOnly` guard. It answers `403 OWNER_REQUIRED` before input validation and before any Firebase directory lookup. Inside the transaction, `currentOwner` checks again for a recent sign-in, an active and unrevoked `SUPER_ADMIN`, the current session version and `isOwner`. The UI hides the controls from other administrators, and the server enforces the rule regardless.
- **M2-1.** Acceptance refuses unless the inviter is the active, unrevoked owner with role `SUPER_ADMIN`. When the owner reissues an invitation, `invitedBy` becomes the owner. That is the supported way to revive an older invitation.
- **L-1 and R-1.** `canonicalGmail` lowercases the address, removes dots and any `+tag` from the mailbox name, and keeps the domain. Duplicate checks compare it against every administrator and every invitation, and acceptance uses it to match pending invitations. The sign-in path accepts only a verified google.com identity whose directory email is an @gmail.com address. The inner acceptance function also refuses other domains.
- **R-3.** The input schema refuses a mailbox name that starts with `+`, so no key can be empty.
- **L-2.** At most 10 invitations can be pending. Creation and reissue both enforce the cap under the administrator lock and answer `409 ADMIN_INVITATION_LIMIT`.
- **Provisioning.** `provisionAdmin.ts` only verifies an existing owner, or creates one when none exists, and fails closed.
TESTS EXECUTED: Each round ran on a detached checkout of the exact commit:
- `npx tsc -b` and `npm run test:api`.
- `node --test server/orders.postgres.test.mjs` on a new disposable PostgreSQL database and disposable Redis.
- The reviewer's own probe suite, kept outside the repository, on its own schema. At 04d0998 it has 9 tests:
  - near-miss mailboxes and other domains cannot accept
  - an invitation pinned to an existing account refuses a dot-variant impostor
  - respelled duplicates of existing administrators are refused
  - the revocation cascade, an out-of-band un-revoke, explicit reissue and inviter restoration
  - a non-owner gets 403 on all five management routes, with no write and no directory lookup
  - an invitation from an active non-owner is refused
  - leading-`+` addresses get 400
  - 15 concurrent invitations against the cap
  - a reissue at the cap
- Mutation checks on the compiled build at e971111 and 04d0998. I undid one fix at a time and restored the file each time, verified with `cmp`.
TEST RESULTS:
- **4dcf971.** test:api: 25 passed, 1 skipped. TypeScript exit 0. PostgreSQL and Redis suite: 7 of 7. Probes: 6 of 6. Under concurrency, exactly 10 invitations ended pending, and the other requests got 409.
- **e971111.** test:api: 25 passed, 1 skipped. TypeScript exit 0. Suite: 7 of 7. Probes: 7 of 7.
  - With both owner checks removed, Backend's invitation test and the probe both fail.
  - With only the route guard removed, only the probe's no-lookup assertion fails, because the in-transaction check still refuses.
- **04d0998.** test:api: 26 passed, 1 skipped (it needs Redis). TypeScript exit 0. Suite: 7 of 7. Probes: 9 of 9. Undoing M2-1, R-1 or R-3 makes both Backend's tests and the probe fail.
SECURITY CONSIDERATIONS:
- **Respelled addresses.** A different Google account cannot claim an invitation through a respelled address:
  - acceptance requires a verified google.com identity whose provider email equals the account email
  - Gmail gives one account per mailbox name, regardless of dots and `+tags`
  - invitations to an account that already exists stay pinned to its UID
- **Exposure of c1d33d0.** c1d33d0 reached `main` with M-1 and M-2 open. Its release job failed at the Render deploy step, so production stayed on 83815b9. This comes from the coordinating thread's check of the CI run; I did not probe production.
  - Release 1 is the fast-forward 83815b9 → 04d0998.
  - Its migration, 20261205000100, is additive and was reviewed in the c1d33d0 round.
- **M2-3 Low.** On Node older than 24.2, `provisionAdmin.ts` falls back to comparing `process.argv[1]` with `import.meta.url`. From a symlinked release folder the two can differ, and provisioning is then skipped with exit 0. Run Node 24.2 or newer.
- **Test gap (Info).** Only the reviewer probe pins near-miss acceptance, the cap under concurrency and the refusal before the directory lookup. QA may adopt those cases.
UNRESOLVED ISSUES:
- M2-3 (Low, DevOps) is open.
- R-2 (Info) is unchanged.
- The reviewer did not run the browser suite (`test:checkout:browser`); Tester covers it.
- The reviewer did not test the deployed environment.
BRANCH: codex/security-release-1-record (this record, from `main` 04d0998). Candidate: codex/multiple-super-admins.
COMMIT HASH:
- Candidates: 4dcf9718af99e18a8c41dfb2caf62b23daa18d8f, e97111181eb99fe6f7cfca9baadce25e7aa67053 and 04d09985c88d61202e4928daf1af7fbab2b8ab69.
- First reviewed: c1d33d0aa82634954ed0c7c62a3bf9982052e528.
- Production base: 83815b9ee4556440cb01f0899afd5de4d3c619cd.
- Record: this documentation commit.
RECOMMENDED NEXT ACTION: After release 1 deploys, the owner confirms that the Super Admin list shows only the owner and that no invitation is pending.
SKILLS USED: agent-skills:security-and-hardening; agent-skills:code-review-and-quality (mutation checks); ponytail (full).
