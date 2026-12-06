// scripts/hostinger/start.mjs: owner provisioning runs before the API, and only exit 0 lets the API start (DK-13).
// Runs a copy of start.mjs against a fake provisionAdmin and a fake API in a temporary tree; no real server or values.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const names = ['DATABASE_URL', 'REDIS_URL', 'AUTH_ORIGIN', 'FIREBASE_PROJECT_ID', 'SUPER_ADMIN_UID',
  'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'TRUSTED_PROXY_IPS', 'ORIGIN_LOCK_SECRET', 'STOREFRONT_DIST']

function run(t, { provision, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'sks-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts/hostinger'), { recursive: true })
  mkdirSync(join(root, 'server/dist/server'), { recursive: true })
  copyFileSync('scripts/hostinger/start.mjs', join(root, 'scripts/hostinger/start.mjs'))
  writeFileSync(join(root, 'server/dist/server/index.js'), "console.log('fake_api_started')\n")
  if (provision !== undefined) writeFileSync(join(root, 'server/dist/server/provisionAdmin.js'), provision)
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'RENDER' && !names.includes(name)))
  const result = spawnSync(process.execPath, [join(root, 'scripts/hostinger/start.mjs')], {
    encoding: 'utf8', env: { ...base, NODE_ENV: 'production', ...Object.fromEntries(names.map(name => [name, 'fixture'])), ...env },
  })
  return { status: result.status, out: result.stdout, err: result.stderr }
}
const provisionExiting = code => `console.log(JSON.stringify({ event: 'super_admin_provision', ok: ${code === 0} }))\nprocess.exit(${code})\n`

test('exit 0 from provisioning starts the API after its log line', t => {
  const { status, out } = run(t, { provision: provisionExiting(0) })
  assert.equal(status, 0)
  assert.match(out, /preflight_ok[\s\S]*"event":"super_admin_provision","ok":true[\s\S]*fake_api_started/)
})

test('a non-zero exit or a missing build stops startup with a name-only line', t => {
  for (const provision of [provisionExiting(1), provisionExiting(3), undefined]) {
    const { status, out, err } = run(t, { provision })
    assert.equal(status, 1)
    assert.doesNotMatch(out, /fake_api_started/)
    assert.match(err, /"event":"owner_provision_failed","exit":\d+/)
    assert.doesNotMatch(err, /fixture/)
  }
})

test('a failed preflight never runs provisioning', t => {
  const { status, out, err } = run(t, { provision: "console.log('provision_ran')\n", env: { RENDER: 'true' } })
  assert.equal(status, 1)
  assert.match(err, /preflight_failed/)
  assert.doesNotMatch(out, /provision_ran|fake_api_started/)
})
