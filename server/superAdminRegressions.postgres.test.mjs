// QA regressions for Super Admin access: near-miss mailboxes and domains (audit L-1), the pending-invitation cap under
// concurrent invitations and reissues (audit L-2), and a deterministic owner-bootstrap race. Uses throwaway schemas:
// npm run build:api && SKS_ORDER_TEST_DATABASE_URL=<disposable sks_order_test_*> node --test server/superAdminRegressions.postgres.test.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import express from 'express'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { provisionVerifiedOwner } from './dist/server/provisionAdmin.js'
import { firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { superAdminRoutes } from './dist/server/infrastructure/superAdminManagement.js'

// Database setup and every engine-specific statement live in this block, up to uncommittedOwner, so a MySQL or
// MariaDB port changes only this part.
const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const migrations = new URL('./prisma/migrations/', import.meta.url)
const revisions = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
const cleanup = []
after(async () => { for (const step of cleanup.reverse()) await step() })
const connect = async schema => {
  const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await client.connect()
  return client
}

// Every migration applied and no administrators yet.
async function freshSchema() {
  const schema = 'qa_super_admin_' + randomUUID().replaceAll('-', '')
  const client = await connect(schema)
  let db
  // Registered before any DDL and closed in finally, so a failed fixture never leaks a connection; the runner's --test-force-exit is only a backstop.
  cleanup.push(async () => {
    try {
      await db?.$disconnect()
      await client.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
    } finally { await client.end() }
  })
  await client.query('CREATE SCHEMA "' + schema + '"')
  for (const revision of revisions) await client.query(await readFile(new URL(revision + '/migration.sql', migrations), 'utf8'))
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }, { schema }) })
  return { schema, client, db }
}

// A second session holds an uncommitted owner row until end() commits or rolls it back.
async function uncommittedOwner({ schema, client }, uid) {
  const rival = await connect(schema)
  cleanup.push(() => rival.end())
  await rival.query('BEGIN')
  await rival.query('INSERT INTO "Administrator" ("firebaseUid", "isOwner") VALUES ($1, true)', [uid])
  const { rows: [{ pid }] } = await rival.query('SELECT pg_backend_pid() AS pid')
  return {
    // True once another session waits on this transaction.
    blocking: async () => (await client.query(
      'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked,
    end: outcome => rival.query(outcome),
  }
}

// All top-level setup finishes before the first test: node:test runs the root after hook once registered tests end.
const { db } = await freshSchema()
const accounts = new Map()
const directory = {
  async byEmail(email) { return [...accounts.values()].find(account => account.email === email) ?? null },
  async byUid(uid) { return accounts.get(uid) ?? null },
}
const identity = firebaseIdentity(db, null, 'qa-fixture', directory)
// Stands in for adminOnly: every request acts as the owner with a fresh sign-in.
const app = express()
app.use((req, res, next) => {
  Object.assign(res.locals, { adminUid: 'qa-owner', adminAuthTime: Math.floor(Date.now() / 1000), adminSessionVersion: 0, requestId: randomUUID() })
  next()
})
app.use(superAdminRoutes(db, directory))
const server = app.listen(0, '127.0.0.1')
await once(server, 'listening')
cleanup.push(() => new Promise(resolve => server.close(resolve)))
await db.administrator.create({ data: { firebaseUid: 'qa-owner', isOwner: true } })

const base = 'http://127.0.0.1:' + server.address().port
const call = (method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const invite = email => call('POST', '/administrators', { email })
const invitation = email => db.adminInvitation.findUnique({ where: { email } })
// The production acceptance path: Gmail, provider and directory checks, then the invitation match.
const signIn = (uid, email) => {
  accounts.set(uid, { uid, email })
  return identity.acceptAdminInvitation({ uid, email, provider: 'google.com', emailVerified: true,
    authTime: Math.floor(Date.now() / 1000) }, randomUUID())
}

test('near-miss mailboxes and domains cannot accept a Gmail invitation (audit L-1)', async () => {
  assert.equal((await invite('victim.name@gmail.com')).status, 201)
  const nearMisses = ['victimname2@gmail.com', 'victim.nam@gmail.com', 'xvictimname@gmail.com',
    'victimname@example.com', 'victimname@notgmail.com', 'victimname@gmail.com.example.com']
  for (const [index, email] of nearMisses.entries()) assert.equal(await signIn('near-' + index, email), false, email)
  assert.equal(await db.administrator.count(), 1)
  assert.equal((await invitation('victim.name@gmail.com')).acceptedAt, null)
  assert.equal(await signIn('victim-uid', 'victimname@gmail.com'), true)
  assert.equal((await invitation('victim.name@gmail.com')).expectedUid, 'victim-uid')
})

// The domain in the mailbox key (audit R-1) already stops these at acceptance, so only this test catches a weaker Gmail check.
test('the owner cannot invite a near-miss domain or a mailbox that starts with + (audits L-1, R-3)', async () => {
  for (const email of ['victimname@notgmail.com', 'victimname@gmail.com.example.com', '+victimname@gmail.com']) {
    const response = await invite(email)
    assert.equal(response.status, 400, email)
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', email)
  }
})

test('an invitation pinned to a Google account refuses another account with a dot variant (audit L-1)', async () => {
  accounts.set('pinned-a', { uid: 'pinned-a', email: 'pinned.user@gmail.com' })
  assert.equal((await invite('pinned.user@gmail.com')).status, 201)
  assert.equal((await invitation('pinned.user@gmail.com')).expectedUid, 'pinned-a')
  assert.equal(await signIn('impostor-b', 'pinneduser@gmail.com'), false)
  assert.equal(await signIn('pinned-a', 'pinned.user@gmail.com'), true)
})

test('concurrent invitations and reissues never exceed 10 pending (audit L-2)', async () => {
  const revoked = []
  for (const index of [0, 1, 2]) {
    const email = 'qa.reissue' + index + '@gmail.com'
    assert.equal((await invite(email)).status, 201)
    const { id } = await invitation(email)
    assert.equal((await call('PATCH', '/administrators/invitation/' + id, { action: 'revoke' })).status, 204)
    revoked.push(id)
  }
  const pending = () => db.adminInvitation.count({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } })
  // Leave one free slot, so every concurrent request races for it at once.
  for (let index = await pending(); index < 9; index++) assert.equal((await invite('qa.filler' + index + '@gmail.com')).status, 201)
  assert.equal(await pending(), 9)
  const responses = await Promise.all([
    ...Array.from({ length: 12 }, (_, index) => invite('qa.racer' + index + '@gmail.com')),
    ...revoked.map(id => call('PATCH', '/administrators/invitation/' + id, { action: 'restore' })),
  ])
  const statuses = String(responses.map(response => response.status))
  assert.equal(responses.filter(response => response.status === 201 || response.status === 204).length, 1, statuses)
  const refused = responses.filter(response => response.status === 409)
  assert.equal(refused.length, responses.length - 1, statuses)
  for (const response of refused) assert.equal((await response.json()).error.code, 'ADMIN_INVITATION_LIMIT')
  assert.equal(await pending(), 10)
})

test('owner bootstrap waits on an uncommitted rival owner and ends with exactly one owner', { timeout: 60_000 }, async () => {
  const uid = 'qa-verified-owner'
  for (const [rivalUid, outcome, expected] of [
    ['qa-rival-owner', 'COMMIT', { ok: false, code: 'OWNER_UID_MISMATCH' }],
    ['qa-rival-owner', 'ROLLBACK', { ok: true, code: 'OWNER_CREATED' }],
    [uid, 'COMMIT', { ok: true, code: 'OWNER_VERIFIED' }],
  ]) {
    const fresh = await freshSchema()
    // The rival's owner row stays uncommitted, so provisioning finds no owner and must wait on the one-owner index.
    const rival = await uncommittedOwner(fresh, rivalUid)
    let settled = false
    const provisioning = provisionVerifiedOwner(fresh.db, uid).finally(() => { settled = true })
    while (!settled && !(await rival.blocking())) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(settled, false, 'provisioning finished while the rival owner was uncommitted')
    await rival.end(outcome)
    assert.deepEqual(await provisioning, expected, rivalUid + ' ' + outcome)
    assert.deepEqual(await fresh.db.administrator.findMany({ select: { firebaseUid: true, isOwner: true } }),
      [{ firebaseUid: outcome === 'COMMIT' ? rivalUid : uid, isOwner: true }])
  }
})
