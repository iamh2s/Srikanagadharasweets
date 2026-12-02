# Super Admin security

The Super Admin slot requires a verified Firebase Google sign-in, the configured UID, an active PostgreSQL administrator record for the same UID, and a recent Firebase sign-in. Production mode also requires a Firebase second-factor claim. The browser can complete a sign-in challenge with an existing TOTP authenticator. Enable and enroll the second factor in the owner-controlled Firebase environment before production testing.

There is no admin self-registration endpoint. The provisioning command fills the initial slot. It refuses to replace or reactivate an existing administrator. An authorized database operation can revoke the slot, and subsequent protected requests will deny access. Reprovisioning or changing the owner requires a separate operational process.

The session cookie is HttpOnly, SameSite=Lax, and Secure in production, with a host-only prefix. Authentication mutations require an exact configured browser origin and a custom header. Mutations on a signed-in session also require a session-derived CSRF token. Redis limits sign-in attempts per client network. Future admin modules must add permission checks at each protected route. The current auth probe exposes only the dashboard permission. Configure trusted proxies and run independent review before launch.

## Release verification and monitoring

Run the Security checks workflow for the release commit. Ask the independent reviewer to record the commit SHA, checks run, findings, and retest evidence in `docs/security-review.md`.

- On staging, verify the enforced CSP response header on public and account pages. Exercise Firebase Google popup and email sign-in, admin screens, offer media, and analytics in a browser with the staging configuration.
- Confirm that two test customers cannot see each other's orders or saved profiles. Verify admin MFA, session revocation, CSRF protection, and denial of customer access to admin routes.
- Send requests through the actual ingress to two API replicas. Confirm independent buckets for distinct clients, shared counters across replicas, and rejection when Redis becomes unavailable. Confirm that readiness reports the outage and returns to healthy after recovery.
- Collect JSON events `admin_sign_in_denied`, `admin_sign_in_succeeded`, `admin_sessions_revoked`, and `api_listener_error`. Alert on repeated admin denials, unexpected admin access, and sustained readiness failures. Confirm alert delivery in staging with fixture accounts. Authentication events include a server-generated request ID for correlation and omit account identifiers, tokens, and request bodies.
