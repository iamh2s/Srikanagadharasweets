// The startup owner check is a consistency alarm: only an owner row that contradicts SUPER_ADMIN_UID stops startup.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { provision } from './dist/server/provisionAdmin.js'

const env = {
  APP_MODE: 'foundation', NODE_ENV: 'test', DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/sks_fixture', REDIS_URL: 'redis://127.0.0.1:1',
  FIREBASE_PROJECT_ID: 'fixture-project', SUPER_ADMIN_UID: 'fixture-owner', AUTH_ORIGIN: 'https://fixture.example',
}
const googleOwner = { disabled: false, emailVerified: true, providerData: [{ providerId: 'google.com' }], displayName: 'Fixture Owner' }
const coded = code => Object.assign(new Error('fixture failure'), { code })
const owner = (overrides = {}) => ({ firebaseUid: 'fixture-owner', isOwner: true, role: 'SUPER_ADMIN', active: true, revokedAt: null, ...overrides })

// A Prisma stand-in holding administrator rows; orders.postgres.test.mjs covers the real queries.
function database(rows, failure) {
  const db = {
    disconnected: false,
    administrator: {
      findFirst: async () => { if (failure) throw failure; return rows.find(row => row.isOwner) ?? null },
      createMany: async ({ data: [row] }) => rows.some(existing => existing.firebaseUid === row.firebaseUid)
        ? { count: 0 } : (rows.push(owner(row)), { count: 1 }),
    },
    $disconnect: async () => { db.disconnected = true },
  }
  return db
}

async function run(t, { lookup = async () => googleOwner, db = database([owner()]), deadlineMs, source = env } = {}) {
  const lines = []
  t.mock.method(console, 'info', line => lines.push(['info', JSON.parse(line)]))
  t.mock.method(console, 'error', line => lines.push(['error', JSON.parse(line)]))
  const proceed = await provision(source, lookup, () => db, deadlineMs)
  return { proceed, lines, db }
}
const event = (ok, stage, code, blocking) => ({ event: 'super_admin_provision', ok, stage, code, blocking })

test('a verified or newly created owner lets startup continue', async t => {
  const verified = await run(t)
  assert.equal(verified.proceed, true)
  assert.deepEqual(verified.lines, [['info', event(true, 'postgres_owner_provisioning', 'OWNER_VERIFIED', false)]])
  assert.equal(verified.db.disconnected, true)
  const created = await run(t, { db: database([]) })
  assert.equal(created.proceed, true)
  assert.equal(created.lines[0][1].code, 'OWNER_CREATED')
})

test('an owner row whose UID differs from SUPER_ADMIN_UID stops startup', async t => {
  const result = await run(t, { db: database([owner({ firebaseUid: 'someone-else' })]) })
  assert.equal(result.proceed, false)
  assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_provisioning', 'OWNER_UID_MISMATCH', true)]])
  assert.equal(result.db.disconnected, true)
})

test('a repair that fails part way keeps the mismatch blocking startup', async t => {
  // orders.postgres.test.mjs covers the repair itself; here the transaction fails with a transient error.
  const db = Object.assign(database([owner({ firebaseUid: 'someone-else' })]), { $transaction: async () => { throw coded('P1001') } })
  const result = await run(t, { db, source: { ...env, OWNER_UID_REPAIR: env.SUPER_ADMIN_UID } })
  assert.equal(result.proceed, false)
  assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_repair', 'OWNER_UID_MISMATCH', true)]])
  assert.equal(result.db.disconnected, true)
})

test('a repair still running at the deadline reports the known mismatch and blocks startup', async t => {
  const db = Object.assign(database([owner({ firebaseUid: 'someone-else' })]), { $transaction: () => new Promise(() => {}) })
  const result = await run(t, { db, deadlineMs: 50, source: { ...env, OWNER_UID_REPAIR: env.SUPER_ADMIN_UID } })
  assert.equal(result.proceed, false)
  assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_repair', 'OWNER_UID_MISMATCH', true)]])
})

test('an inactive or revoked owner row stops startup', async t => {
  for (const row of [owner({ active: false }), owner({ revokedAt: new Date(0) })]) {
    const result = await run(t, { db: database([row]) })
    assert.equal(result.proceed, false)
    assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_provisioning', 'OWNER_INACTIVE', true)]])
  }
})

test('a missing owner whose creation is refused is logged and startup continues', async t => {
  // SUPER_ADMIN_UID already holds a non-owner row, so the bootstrap insert is skipped. Owner-only routes then refuse everyone.
  const result = await run(t, { db: database([owner({ isOwner: false })]) })
  assert.equal(result.proceed, true)
  assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_provisioning', 'OWNER_MISSING', false)]])
})

test('a transient database error is logged and startup continues', async t => {
  const result = await run(t, { db: database([owner()], coded('P1001')) })
  assert.equal(result.proceed, true)
  assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_provisioning', 'P1001', false)]])
  assert.equal(result.db.disconnected, true)
})

test('configuration, Firebase account and Firebase errors are logged and startup continues', async t => {
  const lines = []
  t.mock.method(console, 'error', line => lines.push(JSON.parse(line)))
  const missingOwner = { ...env }
  delete missingOwner.SUPER_ADMIN_UID
  assert.equal(await provision(missingOwner, async () => googleOwner, () => assert.fail('no database')), true)
  assert.equal(await provision(env, async () => ({ ...googleOwner, emailVerified: false }), () => assert.fail('no database')), true)
  assert.equal(await provision(env, async () => { throw coded('app/invalid-credential') }, () => assert.fail('no database')), true)
  assert.equal(await provision(env, async () => { throw new Error('unlisted') }, () => assert.fail('no database')), true)
  assert.deepEqual(lines, [
    event(false, 'configuration', 'CONFIGURATION_INVALID', false),
    event(false, 'firebase_owner_lookup', 'FIREBASE_OWNER_INELIGIBLE', false),
    event(false, 'firebase_owner_lookup', 'app/invalid-credential', false),
    event(false, 'firebase_owner_lookup', 'UNKNOWN', false),
  ])
})

test('a check that outlives the deadline is logged once as PROVISION_TIMEOUT and startup continues', async t => {
  let answer
  const result = await run(t, { lookup: () => new Promise(resolve => { answer = resolve }), deadlineMs: 20 })
  assert.equal(result.proceed, true)
  assert.deepEqual(result.lines, [['error', event(false, 'firebase_owner_lookup', 'PROVISION_TIMEOUT', false)]])
  // A late answer, even one that would block, changes nothing.
  result.db.administrator.findFirst = async () => owner({ firebaseUid: 'someone-else' })
  answer(googleOwner)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(result.lines.length, 1)
})

test('a blocking owner result stays blocking when disconnecting fails or hangs (PP-1)', async t => {
  const mismatch = () => database([owner({ firebaseUid: 'someone-else' })])
  const failing = Object.assign(mismatch(), { $disconnect: async () => { throw coded('P1017') } })
  const hanging = Object.assign(mismatch(), { $disconnect: () => new Promise(() => {}) })
  for (const db of [failing, hanging]) {
    const result = await run(t, { db, deadlineMs: 50 })
    assert.equal(result.proceed, false)
    assert.deepEqual(result.lines, [['error', event(false, 'postgres_owner_provisioning', 'OWNER_UID_MISMATCH', true)]])
  }
})

test('the command exits 0 at the 10 s deadline even while a Firebase socket hangs', { timeout: 90_000 }, async t => {
  // A server that accepts connections and never answers stands in for a stalled Google endpoint.
  const sockets = new Set()
  // The child's forced exit resets its sockets, which is expected here.
  const silent = createServer(socket => sockets.add(socket.on('error', () => {}))).listen(0, '127.0.0.1')
  await once(silent, 'listening')
  t.after(() => { for (const socket of sockets) socket.destroy(); silent.close() })
  const script = fileURLToPath(new URL('./dist/server/provisionAdmin.js', import.meta.url))
  const started = Date.now()
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:' + silent.address().port },
  })
  t.after(() => child.kill())
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const [status] = await once(child, 'exit')
  assert.equal(status, 0, stderr)
  assert.match(stderr, /^\{"event":"super_admin_provision","ok":false,"stage":"firebase_owner_lookup","code":"PROVISION_TIMEOUT","blocking":false\}$/m)
  // Module loading comes before the deadline starts; without the forced exit the child would wait on the socket for good.
  assert.ok(Date.now() - started < 60_000)
})
