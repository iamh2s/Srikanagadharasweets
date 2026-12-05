// hPanel entry file (start command: node scripts/hostinger/start.mjs). Runs on every start and
// restart: refuses to start the API on the wrong Node, outside production, under a Render
// environment, or with a required variable missing. Logs names only, never values.
const required = ['DATABASE_URL', 'REDIS_URL', 'AUTH_ORIGIN', 'FIREBASE_PROJECT_ID', 'SUPER_ADMIN_UID',
  'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'TRUSTED_PROXY_IPS', 'ORIGIN_LOCK_SECRET', 'STOREFRONT_DIST']

const problems = []
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 24 || (major === 24 && minor < 2)) problems.push(`node ${process.versions.node} is older than 24.2`)
if (process.env.NODE_ENV !== 'production') problems.push('NODE_ENV is not production')
if (process.env.RENDER !== undefined) problems.push('RENDER is set')
const missing = required.filter(name => !process.env[name]?.trim())
if (missing.length) problems.push(`missing ${missing.join(', ')}`)

if (problems.length) {
  console.error(JSON.stringify({ event: 'preflight_failed', problems }))
  process.exit(1)
}
console.log(JSON.stringify({ event: 'preflight_ok', node: process.versions.node }))
await import('../../server/dist/server/index.js')
