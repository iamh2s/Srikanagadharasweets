// hPanel entry file (start command: node scripts/hostinger/start.mjs). Runs on every start and
// restart: refuses to start the API on the wrong Node, outside production, under a Render
// environment, or with a required variable missing. Then it provisions or verifies the owner, as the
// Render start command does, and stops if that fails. Logs names only, never values.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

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

// DK-13: provisionAdmin logs its own super_admin_provision line and owns the exit policy and its deadline.
// Exit 0 continues; anything else, including a missing build, stops startup before the API listens.
const provision = spawnSync(process.execPath, [fileURLToPath(new URL('../../server/dist/server/provisionAdmin.js', import.meta.url))],
  { stdio: 'inherit' })
if (provision.status !== 0) {
  console.error(JSON.stringify({ event: 'owner_provision_failed', exit: provision.status, signal: provision.signal,
    spawn: provision.error?.code }))
  process.exit(1)
}
await import('../../server/dist/server/index.js')
