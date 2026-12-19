# Backend environment configuration

The default `preview` mode continues to use the current local catalog and test checkout. The API entry point rejects preview mode when `NODE_ENV=production`. `foundation` mode uses an in-memory catalog for public reads and enables PostgreSQL/Redis readiness. Preview admin and payment routes are disabled in foundation mode.

| Name | Purpose |
|---|---|
| `APP_MODE` | `preview` or `foundation`. Defaults to `preview`. |
| `NODE_ENV` | `development`, `test`, or `production`. The foundation service definitions are for disposable development. |
| `HOST`, `PORT` | Listener. Default `127.0.0.1:3001`. The example uses port `3002` to coexist with the preview. |
| `DATABASE_URL` | Pooled PostgreSQL connection for the API. Required in foundation mode. |
| `DIRECT_URL` | Optional direct PostgreSQL connection for Prisma Migrate. If absent, the CLI uses `DATABASE_URL`. |
| `REDIS_URL` | Redis connection for readiness. Required in foundation mode. Use `rediss://` where the environment requires TLS. |
| `FOUNDATION_PG_PASSWORD` | Disposable PostgreSQL password used by Compose. Keep it consistent with the URL-encoded password in `DATABASE_URL`. |

Keep real credentials out of source control, the Vite environment, and logs. Invalid runtime configuration reports variable names only.

## Super Admin sign-in CAPTCHA

Create a Cloudflare Turnstile widget for the hostname in `AUTH_ORIGIN`. Set `TURNSTILE_SITE_KEY` and the private `TURNSTILE_SECRET_KEY` in the **API environment**, then restart the API. The Super Admin and customer sign-in pages read the public site key from `GET /api/v1/auth/captcha`, show the box above the sign-in buttons and send its token with the sign-in. The server requires the token for both. Use a separate widget for staging. Production Firebase identity requires both keys at startup to protect admin sign-in. Local development leaves CAPTCHA off when both settings are omitted. To enable the local widget, configure both keys and allow the local hostname in the widget settings. The server checks the returned hostname and the `login` action, so use hostname-matching credentials for a live browser test.

For local development with Docker and a supported Node.js version, copy `.env.example` to `.env.foundation`, replace the placeholder, and run:

```powershell
npm ci
docker compose --env-file .env.foundation -f compose.foundation.yml up -d --wait
node --env-file=.env.foundation --run db:migrate
npm run build:api
node --env-file=.env.foundation server/dist/server/index.js
```

Check `http://127.0.0.1:3002/health/live` and `/health/ready`. The ready endpoint returns 503 until both the PostgreSQL schema and Redis are available. Run migrations as a separate command before deploying application instances. PostgreSQL retains data in the Compose volume, so reuse this stack only for disposable development.

Production API replicas share Redis rate-limit counters. Limiter storage failures reject API requests. Local development uses in-memory counters. Direct connections are the default. Set TRUSTED_PROXY_IPS to a comma-separated list of exact addresses of controlled proxy hops only after verifying the ingress chain. Restrict access to the backend and have the edge normalize forwarding headers. The Vercel storefront routes do not proxy API traffic.

The API applies its per-client quota to all `/api` requests and accepts up to 64 open API responses per process. Excess concurrency returns HTTP 503 with a retry hint. Enquiry submissions require the Turnstile `inquiry` action when the server has Turnstile configured, and have a separate limit of 10 per 15 minutes. Only submissions that pass validation and the security check count toward it. Sign-ins are limited to 10 refused attempts per 15 minutes per address.

## Production credentials and customer data

- Inject credentials from the hosting platform's managed secret store. Use separate staging and production Firebase projects, PostgreSQL roles, Redis credentials, and secret-store grants. Prefer a workload identity or platform-provided service identity for Firebase. Limit the API principal to its runtime tables and Firebase Auth operations, and grant schema changes to a separate migration principal.
- The Security checks workflow scans Git history and the storefront build with redacted output. Treat a confirmed leak as a credential exposure. Rotate or revoke the credential at its provider, replace the injected value, and check that the old value no longer works.
- Agree on how long to retain saved checkout profiles, order delivery addresses, logs, and backups before storing real customer data. Document the owner, retention period, and deletion process for each. Apply approved expiry to saved profiles separately from order records that have fulfillment or recordkeeping requirements.
- Keep database backups encrypted and restrict restore access. Restore a backup into an isolated environment before release and on the operator's schedule. Verify schema and representative record counts, check the elapsed recovery time, and destroy the restored copy through the backup operator's approved process.

