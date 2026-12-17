// Customer data deletion, the parts with no database (docs/customer-data-deletion-spec.md §4, §5, test 3, 18 and 20).
// npm run build:api && node --test server/customerErasure.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adminDisplayName, maskEmail, maskPhone, normaliseEmail, normalisePhone, parseIdentifier, scrubbedAddress,
  erasureLedgerKey, syncErasureLedger } from './dist/server/infrastructure/customerErasure.js'

test('Gmail folds dots, +tags and googlemail.com on either side; other domains are only lower-cased', () => {
  for (const value of ['J.o.h.n+orders@GoogleMail.com', 'john@gmail.com', ' JOHN+x@gmail.com ', 'j.ohn@googlemail.com']) {
    assert.equal(normaliseEmail(value), 'john@gmail.com')
  }
  assert.notEqual(normaliseEmail('a.b@example.com'), normaliseEmail('ab@example.com'))
  assert.notEqual(normaliseEmail('x+1@example.com'), normaliseEmail('x@example.com'))
  assert.equal(normaliseEmail('A.B@Example.COM'), 'a.b@example.com')
  for (const value of ['not-an-email', '@gmail.com', 'a@', '', null, undefined, 42]) assert.equal(normaliseEmail(value), null)
})

test('phones keep their 10 digits after an optional +91 or 0, and must start with 6 to 9', () => {
  for (const value of ['+919876543210', '09876543210', '9876543210', '+91 98765 43210', '98765-43210']) {
    assert.equal(normalisePhone(value), '9876543210')
  }
  for (const value of ['+15551234567', '5876543210', '919876543210', '+9198765432', '', null, undefined]) {
    assert.equal(normalisePhone(value), null)
  }
})

test('one identifier is an email or a phone, nothing else', () => {
  assert.deepEqual(parseIdentifier(' Priya.R+shop@GMAIL.com '), { kind: 'email', value: 'priyar@gmail.com' })
  assert.deepEqual(parseIdentifier('+91 98765 43210'), { kind: 'phone', value: '9876543210' })
  for (const value of ['', 'priya', '12345', 'x'.repeat(300) + '@example.com', ['a@b.co'], { email: 'a@b.co' }, null]) {
    assert.equal(parseIdentifier(value), null)
  }
})

test('masks show two letters of the mailbox and the last four digits, never more', () => {
  assert.equal(maskEmail('priya@gmail.com'), 'pr***@gmail.com')
  assert.equal(maskEmail('p@x.in'), 'p***@x.in')
  assert.equal(maskEmail(null), null)
  assert.equal(maskPhone('+919876544321'), '******4321')
  assert.equal(maskPhone('9876544321'), '******4321')
  assert.equal(maskPhone(null), null)
})

test('the list names an administrator, never by uid or email (auditor L5)', () => {
  assert.equal(adminDisplayName({ displayName: 'Asha', isOwner: false }), 'Asha')
  assert.equal(adminDisplayName({ displayName: null, isOwner: true }), 'Store owner')
  assert.equal(adminDisplayName({ displayName: null, isOwner: false }), 'Super Admin')
  assert.equal(adminDisplayName({ displayName: '   ', isOwner: false }), 'Super Admin')
  assert.equal(adminDisplayName(undefined), 'Former administrator')
})

test('a scrubbed address keeps state and PIN, and the invoice part only at ₹50,000 or more (I3)', () => {
  const address = { recipient: 'Kavya', contact: '+919000000001', email: 'kavya@example.com', street: '4 Lake Road',
    city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', country: 'IN', giftMessage: 'Happy Diwali' }
  const buyer = { name: 'Priya Raman', street: '12 Car Street', city: 'Chennai', state: 'Tamil Nadu', pin: '600001' }
  assert.deepEqual(scrubbedAddress(address, false, buyer), { erased: true, state: 'Tamil Nadu', pincode: '625001' })
  const delivery = { street: '4 Lake Road', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001' }
  const forBuyer = scrubbedAddress(address, true, buyer)
  assert.deepEqual(forBuyer, { erased: true, state: 'Tamil Nadu', pincode: '625001', invoice: { delivery, buyer } })
  const forReceiver = scrubbedAddress(address, true)
  assert.deepEqual(forReceiver, { erased: true, state: 'Tamil Nadu', pincode: '625001', invoice: { delivery } })
  for (const kept of [forBuyer, forReceiver]) assert.doesNotMatch(JSON.stringify(kept), /Kavya|9000000001|kavya@|Diwali/)
  // Idempotent, so the ledger can re-apply it; a later buyer erasure adds the buyer to a receiver-scrubbed order.
  assert.deepEqual(scrubbedAddress(forBuyer, true, buyer), forBuyer)
  assert.deepEqual(scrubbedAddress(forReceiver, true), forReceiver)
  assert.deepEqual(scrubbedAddress(forReceiver, true, buyer), forBuyer)
})

test('the ledger waiting line names the error class when it has no code, never its message (auditor L-a)', async () => {
  let down = true
  const lines = []
  const redis = { async sMembers() { if (down) { down = false; throw new TypeError('customer:0d6c secret@example.com') } return [] } }
  const db = { customerErasure: { async findMany() { return [] } } }
  assert.equal(await syncErasureLedger(db, redis, line => lines.push(line)), 0)
  assert.deepEqual(lines, ['erasure_ledger waiting TypeError', 'erasure_ledger reapplied=0'])
})

test('the ledger export is ids only, and loading the newest one re-applies erasures after a restore into an empty Redis', async () => {
  const { exportLedger, loadLedger } = await import('./dist/server/erasureLedger.js')
  const sets = new Map()
  const redis = {
    async sMembers(key) { return [...(sets.get(key) ?? [])] },
    async sAdd(key, members) { const set = sets.get(key) ?? new Set(); sets.set(key, set); members.forEach(m => set.add(m)); return members.length },
    async del(key) { return Number(sets.delete(key)) },
  }
  const ids = ['enquiry:6f1c0f7e-4b1a-4c55-9d1e-2a8f0b9c1d23', 'customer:0b2d7c1e-8f3a-4e6b-a1c2-3d4e5f6a7b8c', 'order:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d']
  // An empty ledger exports nothing and loads nothing.
  const logged = []
  assert.equal(await exportLedger(redis, line => logged.push(line)), '')
  assert.equal(await loadLedger(redis, ''), 0)
  assert.equal(sets.size, 0)
  await redis.sAdd(erasureLedgerKey, [...ids, 'stray'])
  assert.equal(await exportLedger(redis, line => logged.push(line)), [...ids].sort().join('\n') + '\n')
  assert.deepEqual(logged, ['erasure_ledger export skipped=1'])

  // A restore: the database has an erased enquiry back and no CustomerErasure rows, and Redis starts empty. (Customer
  // and order ids re-apply through the same sync; the PostgreSQL suite covers them.)
  const enquiries = [ids[0], 'enquiry:1d2c3b4a-5f6e-4d7c-8b9a-0f1e2d3c4b5a']
  await redis.del(erasureLedgerKey)
  await redis.sAdd(erasureLedgerKey, enquiries)
  const exported = await exportLedger(redis, line => logged.push(line))
  assert.equal(logged.length, 1, 'a clean ledger logs nothing')
  const restored = new Set([ids[0].split(':')[1]])
  const tx = { customerEnquiry: { async deleteMany({ where: { id } }) { return { count: Number(restored.delete(id)) } } } }
  const db = { customerErasure: { async findMany() { return [] } }, async $transaction(work) { return work(tx) } }
  await redis.del(erasureLedgerKey)
  const lines = []
  assert.equal(await syncErasureLedger(db, redis, line => lines.push(line)), 0)
  assert.equal(restored.size, 1, 'without the export nothing is erased again')
  assert.equal(await loadLedger(redis, exported.replaceAll('\n', '\r\n')), 2)
  assert.equal(await loadLedger(redis, exported), 2)
  assert.equal(await syncErasureLedger(db, redis, line => lines.push(line)), 1)
  assert.deepEqual(lines, ['erasure_ledger reapplied=0', 'erasure_ledger reapplied=1'])
  assert.equal(restored.size, 0)

  // A damaged file loads nothing and names only the line.
  for (const text of ['customer:not-a-uuid\n', ids[0] + '\nperson@example.test\n', 'gift:' + ids[0].split(':')[1] + '\n', ids[0] + ':x\n']) {
    await redis.del(erasureLedgerKey)
    await assert.rejects(loadLedger(redis, text), error => /^Line \d+ is not a ledger id\.$/.test(error.message))
    assert.deepEqual(await redis.sMembers(erasureLedgerKey), [])
  }
})

test('the ledger command takes the Redis address from its systemd credential, else REDIS_URL, and only redis:// or rediss://', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { redisAddress } = await import('./dist/server/erasureLedger.js')
  const dir = await mkdtemp(join(tmpdir(), 'sks-ledger-'))
  await writeFile(join(dir, 'redis_url'), 'rediss://default:pw@cache.example.invalid:6379\n')
  assert.equal(redisAddress({ CREDENTIALS_DIRECTORY: dir, REDIS_URL: 'redis://127.0.0.1:1' }), 'rediss://default:pw@cache.example.invalid:6379')
  assert.equal(redisAddress({ REDIS_URL: 'redis://127.0.0.1:6379/2' }), 'redis://127.0.0.1:6379/2')
  for (const env of [{}, { REDIS_URL: '' }, { REDIS_URL: 'http://127.0.0.1:6379' }, { REDIS_URL: 'not a url' }, { REDIS_URL: 'unix:///run/redis.sock' }]) {
    assert.throws(() => redisAddress(env), error => /^(No Redis address|The Redis address must be)/.test(error.message) && !error.message.includes('127.0.0.1'))
  }
})
