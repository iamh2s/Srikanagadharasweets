// Customer data deletion (docs/customer-data-deletion-spec.md §10, tests 1–20) on throwaway schemas and a disposable Redis:
// npm run build:api && SKS_ORDER_TEST_DATABASE_URL=<sks_order_test_*> SKS_RATE_LIMIT_TEST_REDIS_URL=redis://127.0.0.1:<port> \
//   node --test --test-concurrency=1 server/customerErasure.postgres.test.mjs
// The MySQL twin is not on this branch; its run of the same cases belongs to the Hostinger port.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { createClient } from 'redis'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { foundationSpecialOfferStore } from './dist/server/infrastructure/foundationSpecialOffers.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import { QUOTE_OPT_IN_LABEL, whatsAppSender } from './dist/server/infrastructure/whatsapp.js'
import { customerOwner, knownEnquiryKey, knownKey, knownNumbers } from './dist/server/infrastructure/whatsappVerify.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { customerErasureRoutes, erasureFollowUp, erasureLedgerKey, erasurePreview, erasureStartup, erasureSweep, syncErasureLedger }
  from './dist/server/infrastructure/customerErasure.js'

const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
assert.equal(redisUrl.hostname, '127.0.0.1')
const redis = createClient({ url: redisUrl.href })
await redis.connect()
const migrations = new URL('./prisma/migrations/', import.meta.url)
const revisions = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
const cleanup = []
after(async () => { for (const step of cleanup.reverse()) await step(); redis.destroy() })
const origin = 'https://store.example.invalid'
const seconds = () => Math.floor(Date.now() / 1000)
const sha = text => createHash('sha256').update(text).digest('hex')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function freshSchema() {
  const schema = 'qa_erasure_' + randomUUID().replaceAll('-', '')
  const client = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await client.connect()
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
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, options: '-c search_path=' + schema }, { schema }) })
  return { schema, client, db }
}

// Firebase stand-in: logs every call; `fail` makes calls throw, `missing` uids answer user-not-found.
function fakeAuth() {
  const auth = { calls: [], fail: false, missing: new Set(), deleted: new Set() }
  const act = name => async uid => {
    auth.calls.push(name + ':' + uid)
    if (auth.fail) throw Object.assign(new Error('unavailable'), { code: 'auth/internal-error' })
    if (auth.missing.has(uid)) throw Object.assign(new Error('missing'), { code: 'auth/user-not-found' })
    if (name === 'delete') auth.deleted.add(uid)
  }
  return Object.assign(auth, { revokeRefreshTokens: act('revoke'), deleteUser: act('delete') })
}

async function harness({ ledger = redis, firebase = fakeAuth(), starting, followUpMs } = {}) {
  const { schema, client, db } = await freshSchema()
  const watch = { touched: false }
  // The erasure routes get a database that reports any use, so a body refused by size is shown to read nothing.
  const watched = new Proxy(db, { get(target, key) {
    watch.touched = true
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const store = foundationSpecialOfferStore(db)
  const catalog = catalogDatabase(':memory:', store)
  const session = identityRoutes({ ...firebaseIdentity(db, redis, 'fixture-erasure', undefined, true),
    async allowSignIn() { return true },
    async verify(token) {
      const [kind, uid] = token.split('|')
      return { uid, provider: kind === 'phone' ? 'phone' : 'google.com', phone: kind === 'phone' ? '+919800000001' : undefined,
        email: kind === 'phone' ? undefined : uid + '@example.com', emailVerified: true, authTime: seconds(), mfa: false }
    },
    async account(uid) { return firebase.deleted.has(uid) ? null : { disabled: false, validAfter: 0 } },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', async verify(token) { return token === 'fixture' } } })
  const erasures = customerErasureRoutes(watched, ledger, firebase, session.adminOnly, undefined, followUpMs)
  const server = createApp(240, catalog, false, undefined, async () => true, session.router, undefined, undefined, undefined,
    undefined, false, session.customerOnly, undefined, false, undefined,
    { admin: postgresAdminRoutes(db, store, session.adminOnly, undefined, undefined, undefined, erasures), enquiries: postgresEnquiries(db, false, true), origin, customerUid: session.customerUid },
    undefined, undefined, starting).listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  const base = 'http://127.0.0.1:' + server.address().port
  const h = { schema, client, db, firebase, watch, base }

  h.signIn = async (uid, intent = 'admin', kind = 'google') => {
    const r = await fetch(base + '/api/v1/auth/session', { method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent, idToken: kind + '|' + uid + '|fixture-token', captchaToken: 'fixture' }) })
    if (r.status !== 200) return r.status
    return { Cookie: r.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await r.json()).data.csrfToken, Origin: origin, 'X-SKS-Auth': '1' }
  }
  // A new Super Admin with its own session, so each one starts with fresh rate limits.
  h.admin = async (fields = {}) => {
    const uid = fields.firebaseUid ?? 'admin-' + randomUUID()
    await db.administrator.create({ data: { firebaseUid: uid, ...fields } })
    return Object.assign(await h.signIn(uid), { uid })
  }
  h.call = (path, { method = 'POST', headers = {}, body, raw, key } = {}) => fetch(base + '/api/v1/admin/customer-erasures' + path, {
    method, headers: { ...headers, ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) })
  h.preview = async (headers, identifier) => {
    const r = await h.call('/preview', { headers, body: { identifier } })
    assert.equal(r.status, 200)
    return (await r.json()).data
  }
  // Ticks every unblocked item unless picks are given.
  h.erase = async (headers, identifier, preview, picks = {}, key = randomUUID()) => h.call('', { headers, key, body: {
    identifier, previewHash: preview.previewHash, confirm: 'DELETE',
    customerRefs: picks.customerRefs ?? preview.customers.filter(item => !item.blocked).map(item => item.ref),
    enquiryIds: picks.enquiryIds ?? preview.enquiries.filter(item => !item.blocked).map(item => item.id),
    orderIds: picks.orderIds ?? preview.giftOrders.filter(item => !item.blocked).map(item => item.id) } })

  h.customer = async ({ uid = 'customer-' + randomUUID(), name = 'Priya Raman', email = null, phone = null, details = null, erasedAt = null } = {}) => {
    const { rows: [row] } = await client.query(`INSERT INTO "Customer" ("id", "firebaseUid", "name", "email", "phone", "checkoutDetails", "erasedAt", "updatedAt")
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, now()) RETURNING "id"`, [uid, name, email, phone, details && JSON.stringify(details), erasedAt])
    return { id: row.id, uid }
  }
  h.address = customerId => client.query(`INSERT INTO "CustomerAddress" ("id", "customerId", "recipient", "addressLine1", "city", "state", "postalCode")
    VALUES (gen_random_uuid(), $1, 'Priya Raman', '12 Car Street', 'Madurai', 'Tamil Nadu', '625001')`, [customerId])
  // held: days from now to heldUntil; the order was made three days ago.
  h.order = async (customerId, { total = 100_000, address = {}, paymentState = 'UNPAID', quoteState = null, held = -1, dispatched = false,
    adminNote = null, tracking = null, courier = null, optIn = null, cancelBack = null } = {}) => {
    const deliveryAddress = { recipient: 'Priya Raman', contact: '+919876543210', email: 'priya.r@gmail.com', street: '12 Car Street',
      city: 'Madurai', state: 'Tamil Nadu', pincode: '625001', country: 'IN', ...address }
    const { rows: [row] } = await client.query(`INSERT INTO "CommerceOrder" ("id", "customerId", "idempotencyKey", "intentHash", "dispatchDate", "deliverySlot",
        "deliveryAddress", "subtotalPaise", "deliveryPaise", "totalPaise", "heldUntil", "expiresAt", "createdAt", "paymentState", "paidAt", "quoteState",
        "quoteEndReason", "dispatchedAt", "courierName", "trackingNumber", "adminNote", "whatsappOptInAt", "whatsappOptInLabel",
        "cancelledAt", "cancelReason", "cancelRefundPaise")
      VALUES (gen_random_uuid(), $1, gen_random_uuid(), repeat('a', 64), current_date, 'morning', $2, $3, 0, $3, now() + $4::int * interval '1 day',
        now() + $4::int * interval '1 day' + interval '1 hour', now() - interval '3 days', $5::"OrderPaymentState", CASE WHEN $5 = 'PAID' THEN now() - interval '2 days' END,
        $6::text, CASE WHEN $6::text = 'CANCELLED' THEN 'CUSTOMER_CANCELLED' END, CASE WHEN $7 THEN now() - interval '1 day' END, $8, $9, $10,
        CASE WHEN $11::text IS NOT NULL THEN now() - interval '3 days' END, $11::text,
        CASE WHEN $12::int IS NOT NULL THEN now() END, CASE WHEN $12::int IS NOT NULL THEN 'customer_asked' END, $12::int)
      RETURNING "id"`, [customerId, JSON.stringify(deliveryAddress), total, held, paymentState, quoteState, dispatched, courier, tracking, adminNote, optIn, cancelBack])
    return row.id
  }
  h.enquiry = async ({ email = 'priya.r@gmail.com', phone = null } = {}) => {
    const id = randomUUID()
    await client.query(`INSERT INTO "CustomerEnquiry" ("id", "name", "email", "phone", "subject", "message", "location", "source")
      VALUES ($1, 'Priya Raman', $2, $3, 'Wedding order', 'Please call Priya about 40 boxes', '{"city":"Madurai"}', 'contact')`, [id, email, phone])
    return id
  }
  h.capture = (orderId, reason, amount = 50_000) => client.query(`INSERT INTO "CommerceCapture" ("providerPaymentId", "orderId", "amountPaise", "currency",
    "providerCreatedAt", "reason") VALUES ($1, $2, $3, 'INR', now(), $4) RETURNING "providerPaymentId"`, ['pay_' + randomUUID().slice(0, 12), orderId, amount, reason])
    .then(result => result.rows[0].providerPaymentId)
  h.refund = (orderId, state, amount = 50_000, paymentId = null) => client.query(`INSERT INTO "CommerceRefund" ("id", "idempotencyKey", "orderId",
    "providerPaymentId", "providerRefundId", "amountPaise", "reason", "requestedBy", "state", "updatedAt")
    VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, CASE WHEN $3::text = 'UNCONFIRMED' THEN NULL ELSE 'rfnd_' || substr(md5(random()::text), 1, 12) END,
      $4, 'fixture', 'admin-fixture', $3::text::"CommerceRefundState", now())`, [orderId, paymentId, state, amount])
  h.notification = (orderId, channel, state, lease = null) => client.query(`INSERT INTO "CommerceNotification" ("id", "orderId", "channel", "state",
    "attempts", "nextAttemptAt", "leaseUntil", "claimToken", "providerMessageId", "sentAt")
    VALUES (gen_random_uuid(), $1, $2, $3::text, 1, now(), CASE WHEN $3::text = 'SENDING' THEN now() + $4::int * interval '1 minute' END,
      CASE WHEN $3::text = 'SENDING' THEN gen_random_uuid() END, CASE WHEN $3::text = 'SENT' THEN 'wamid.fixture' END, CASE WHEN $3::text = 'SENT' THEN now() END)`,
  [orderId, channel, state, lease])
  h.quote = (orderId, state = 'PAID') => client.query(`INSERT INTO "DeliveryQuote" ("id", "orderId", "version", "idempotencyKey", "intentHash", "deliveryPaise",
    "totalPaise", "sendKind", "sendAt", "referenceId", "linkId", "shortUrl", "expireBy", "state", "createdBy")
    VALUES (gen_random_uuid(), $1, 1, gen_random_uuid(), repeat('b', 64), 0, 100000, 'SOON', now(), 'ref_' || substr(md5(random()::text), 1, 12),
      'plink_' || substr(md5(random()::text), 1, 12), 'https://rzp.io/i/priya-fixture', now() + interval '1 day', $2, 'admin-fixture')`, [orderId, state])
  h.rows = async (sql, ...values) => (await client.query(sql, values)).rows
  h.erasures = () => h.rows('SELECT * FROM "CustomerErasure" ORDER BY "createdAt"')
  // Every row of every table in this schema as text, for the "nothing left" scans.
  h.dump = async () => {
    const tables = await h.rows(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`, schema)
    let text = ''
    for (const { name } of tables) text += (await h.rows(`SELECT t::text AS row FROM "${name}" t`)).map(row => row.row).join('\n') + '\n'
    return text
  }
  return h
}

const details = { name: 'Priya Raman', email: 'priya.r@gmail.com', contact: '9876543210', street: '12 Car Street', city: 'Madurai',
  state: 'Tamil Nadu', pin: '625001' }
// A signed-in customer with everything §3.1 lists: addresses, a sent order with a note, tracking, a quote link and
// WhatsApp rows, an expired and a cancelled order, payments, and an enquiry.
async function richCustomer(h, uid = 'customer-' + randomUUID()) {
  const customer = await h.customer({ uid, email: 'Priya.R@gmail.com', phone: '+919876543210', details })
  await h.address(customer.id)
  await h.address(customer.id)
  const sent = await h.order(customer.id, { paymentState: 'PAID', dispatched: true, courier: 'DTDC', tracking: 'TRK-PRIYA-123',
    adminNote: 'Call Priya before delivery', optIn: QUOTE_OPT_IN_LABEL })
  await h.quote(sent)
  const payment = await h.capture(sent, 'APPLIED', 100_000)
  await h.refund(sent, 'PROCESSED', 10_000, payment)
  await h.notification(sent, 'WA_DISPATCH', 'SENT')
  const expired = await h.order(customer.id, { held: -2 })
  const cancelled = await h.order(customer.id, { quoteState: 'CANCELLED', held: -1 })
  const enquiry = await h.enquiry()
  return { ...customer, orders: [sent, expired, cancelled], enquiry }
}
const personal = /Priya|priya|9876543210|Car Street|Call Priya|TRK-PRIYA|rzp\.io|40 boxes|Madurai/

test('1. every route needs a Super Admin session, a recent sign-in, the origin header and the CSRF token', async () => {
  const h = await harness()
  const staff = await h.admin()
  const shopper = await h.signIn('shopper-' + randomUUID(), 'customer')
  const body = { identifier: 'nobody@example.com' }
  const { 'X-SKS-Auth': _header, ...noHeader } = staff
  const refusals = [[{}, 'ADMIN_ACCESS_DENIED'], [shopper, 'ADMIN_ACCESS_DENIED'], [noHeader, 'CSRF_DENIED'],
    [{ ...staff, Origin: 'https://other.example.invalid' }, 'CSRF_DENIED'], [{ ...staff, 'X-CSRF-Token': 'f'.repeat(64) }, 'CSRF_DENIED']]
  for (const [headers, code] of refusals) {
    const r = await h.call('/preview', { headers, body })
    assert.equal(r.status, 403)
    assert.equal((await r.json()).error.code, code)
  }
  assert.equal((await h.call('/preview', { headers: staff, body })).status, 200)
  // A sign-in older than 5 minutes: every route asks for a new one.
  const key = 'sks:auth:session:' + sha(staff.Cookie.split('=')[1])
  await redis.set(key, JSON.stringify({ ...JSON.parse(await redis.get(key)), authTime: seconds() - 600 }), { KEEPTTL: true })
  for (const [path, method, sent] of [['/preview', 'POST', body], ['', 'POST', {}], ['', 'GET'], ['/' + randomUUID() + '/retry', 'POST']]) {
    const r = await h.call(path, { method, headers: staff, body: sent, key: randomUUID() })
    assert.equal(r.status, 403)
    assert.equal((await r.json()).error.code, 'REAUTH_REQUIRED')
  }
})

test('2. no full contact detail leaves the server, and nothing logs, stores or hashes the identifier', async () => {
  const lines = []
  const originals = Object.fromEntries(['log', 'info', 'warn', 'error'].map(level => [level, console[level]]))
  for (const level of Object.keys(originals)) console[level] = (...args) => { lines.push(args.map(String).join(' ')); originals[level](...args) }
  try {
    const h = await harness()
    const staff = await h.admin()
    await richCustomer(h)
    const identifier = 'priya.r@gmail.com'
    const preview = await h.preview(staff, identifier)
    const text = JSON.stringify(preview)
    assert.doesNotMatch(text, /priya\.r@|priyar@|9876543210|Priya Raman|Car Street/)
    assert.equal(preview.customers[0].maskedEmail, 'pr***@gmail.com')
    assert.equal(preview.customers[0].maskedPhone, '******3210')
    // A database error in preview and in erase answers through the shared handler, which logs codes only.
    await h.client.query('ALTER TABLE "CustomerEnquiry" RENAME TO "CustomerEnquiryAway"')
    assert.ok((await h.call('/preview', { headers: staff, body: { identifier } })).status >= 500)
    await h.client.query('ALTER TABLE "CustomerEnquiryAway" RENAME TO "CustomerEnquiry"')
    await h.client.query('ALTER TABLE "CustomerErasureGate" RENAME TO "CustomerErasureGateAway"')
    assert.ok((await h.erase(staff, identifier, preview)).status >= 500)
    await h.client.query('ALTER TABLE "CustomerErasureGateAway" RENAME TO "CustomerErasureGate"')
    const erased = await h.erase(staff, identifier, preview)
    assert.equal(erased.status, 200)
    const answer = (await erased.json()).data
    const list = (await (await h.call('', { method: 'GET', headers: staff })).json()).data
    const retry = (await (await h.call('/' + answer.ref + '/retry', { headers: staff })).json()).data
    const stored = await h.dump()
    const keys = await redis.keys('*')
    const values = (await Promise.all(keys.map(async key => (await redis.type(key)) === 'string' ? redis.get(key)
      : (await redis.type(key)) === 'set' ? (await redis.sMembers(key)).join(' ') : ''))).join(' ')
    const forbidden = [identifier, 'priyar@gmail.com', 'pr***@gmail.com', '******3210', '9876543210', sha(identifier), sha('priyar@gmail.com'), sha('9876543210')]
    for (const value of forbidden) {
      assert.ok(!lines.some(line => line.includes(value)), 'log holds ' + value)
      assert.ok(!stored.includes(value), 'database holds ' + value)
      assert.ok(!keys.join(' ').includes(value) && !values.includes(value), 'Redis holds ' + value)
      assert.ok(!JSON.stringify([list, retry]).includes(value))
    }
    assert.deepEqual(Object.keys(list[0]).sort(), ['admin', 'createdAt', 'customers', 'enquiries', 'followUpState', 'id', 'orders'])
    assert.deepEqual(Object.keys(retry), ['followUp'])
  } finally {
    Object.assign(console, originals)
  }
})

test('3. matching folds Gmail only, normalizes both sides, and finds gift receivers apart from buyers', async () => {
  const h = await harness()
  const refs = async identifier => {
    const data = await erasurePreview(h.db, identifier)
    return { customers: data.customers.map(item => item.ref).sort(), giftOrders: data.giftOrders.map(item => item.id), enquiries: data.enquiries.map(item => item.id) }
  }
  const dotted = await h.customer({ email: 'J.o.h.n+shop@GoogleMail.com' })
  const plain = await h.customer({ email: 'mary@gmail.com' })
  const other = await h.customer({ email: 'a.b@example.com' })
  const tagged = await h.customer({ email: 'x@example.com' })
  const phone = await h.customer({ phone: '+919876543210' })
  const viaDetails = await h.customer({ details: { ...details, email: 'Dee@Example.com', contact: '9123456789' } })
  const twinA = await h.customer({ email: 'twin@example.com' })
  const twinB = await h.customer({ details: { ...details, email: 'TWIN@example.com', contact: '9000000002' } })
  await h.customer({ email: 'gone@example.com', erasedAt: new Date() })
  const buyer = await h.customer({ email: 'buyer@example.com' })
  const gift = await h.order(buyer.id, { address: { contact: '+919000000001', email: 'kavya@example.com', recipient: 'Kavya' } })
  const enquiry = await h.enquiry({ email: 'Mary@Gmail.com', phone: '+919876543210' })

  for (const identifier of ['john@gmail.com', 'JOHN@googlemail.com']) assert.deepEqual((await refs(identifier)).customers, [dotted.id])
  for (const identifier of ['M.A.R.Y+cake@GoogleMail.COM', 'mary@gmail.com']) assert.deepEqual((await refs(identifier)).customers, [plain.id])
  assert.deepEqual((await refs('m.ary@gmail.com')).enquiries, [enquiry])
  assert.deepEqual((await refs('ab@example.com')).customers, [])
  assert.deepEqual((await refs('A.B@EXAMPLE.COM')).customers, [other.id])
  assert.deepEqual((await refs('x+1@example.com')).customers, [])
  assert.deepEqual((await refs('X@example.com')).customers, [tagged.id])
  for (const identifier of ['9876543210', '+919876543210', '09876543210']) {
    assert.deepEqual(await refs(identifier), { customers: [phone.id], giftOrders: [], enquiries: [enquiry] })
  }
  assert.deepEqual((await refs('dee@example.com')).customers, [viaDetails.id])
  assert.deepEqual((await refs('+91 91234 56789')).customers, [viaDetails.id])
  assert.deepEqual((await refs('twin@example.com')).customers, [twinA.id, twinB.id].sort())
  assert.deepEqual((await refs('gone@example.com')).customers, [])
  assert.deepEqual(await refs('9000000001'), { customers: [], giftOrders: [gift], enquiries: [] })
  assert.deepEqual(await refs('kavya@example.com'), { customers: [], giftOrders: [gift], enquiries: [] })
  // A gift with both phones: the receiver's own field finds it, and the masked phone is the receiver's.
  const both = await h.order(buyer.id, { address: { receiverContact: '+919000000033', giftMessage: '' } })
  assert.deepEqual(await refs('90000 00033'), { customers: [], giftOrders: [both], enquiries: [] })
  assert.equal((await erasurePreview(h.db, '9000000033')).giftOrders[0].maskedPhone, '******0033')
})

test('4. an erasure leaves no seeded name, email, phone, street, note, tracking or link anywhere', async () => {
  const h = await harness()
  const staff = await h.admin()
  const person = await richCustomer(h)
  await h.notification(person.orders[0], 'WA_CLOSED', 'QUEUED')
  assert.match(await h.dump(), personal)
  const preview = await h.preview(staff, 'priya.r@gmail.com')
  assert.equal(preview.customers.length, 1)
  assert.equal(preview.enquiries.length, 1)
  const r = await h.erase(staff, 'priya.r@gmail.com', preview)
  assert.equal(r.status, 200)
  const answer = (await r.json()).data
  assert.deepEqual({ ...answer, ref: undefined }, { ref: undefined, customers: 1, enquiries: 1, orders: 3, followUp: 'done' })
  const [customer] = await h.rows('SELECT * FROM "Customer" WHERE "id" = $1', person.id)
  assert.deepEqual([customer.name, customer.email, customer.phone, customer.checkoutDetails, customer.status, customer.firebaseUid],
    [null, null, null, null, 'DISABLED', 'erased:' + person.id])
  assert.ok(customer.erasedAt)
  assert.equal((await h.rows('SELECT 1 FROM "CustomerAddress"')).length, 0)
  assert.equal((await h.rows('SELECT 1 FROM "CustomerEnquiry"')).length, 0)
  for (const order of await h.rows('SELECT * FROM "CommerceOrder"')) {
    assert.deepEqual(order.deliveryAddress, { erased: true, state: 'Tamil Nadu', pincode: '625001' })
    assert.equal(order.adminNote, null)
  }
  assert.deepEqual((await h.rows('SELECT "shortUrl", "linkId" IS NOT NULL AS "kept" FROM "DeliveryQuote"')), [{ shortUrl: null, kept: true }])
  assert.doesNotMatch(await h.dump(), personal)
  const [audit] = await h.rows(`SELECT * FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_DATA_ERASED'`)
  assert.equal(audit.reference, answer.ref)
  assert.equal(audit.detail, 'customers=1 orders=3 giftOrders=0 addresses=2 enquiries=1 notifications=1')
  assert.equal(audit.actor, staff.uid)
  assert.equal((await h.rows(`SELECT 1 FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_ERASURE_PREVIEWED' AND "detail" = 'matches=1 enquiries=1 blocked=0'`)).length, 1)
  assert.equal((await h.rows(`SELECT 1 FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_ERASURE_FOLLOWUP_DONE' AND "reference" = $1`, answer.ref)).length, 1)
})

test('5. money, lines, payments, refunds, opt-ins and dispatch fields stay byte for byte; tracking numbers go', async () => {
  const h = await harness()
  const staff = await h.admin()
  const person = await richCustomer(h)
  // R19: an offer box on the sent order; its line holds nothing personal and stays as it is.
  await h.rows(`INSERT INTO "CommerceOrderOfferLine" ("orderId", "offerId", "title", "quantity", "unitPricePaise", "lineTotalPaise")
    SELECT $1, "id", "title", 1, 75000, 75000 FROM "SpecialOffer" WHERE "seedKey" = 'assorted-sweets'`, person.orders[0])
  const kept = () => h.rows(`SELECT to_jsonb(o) - 'deliveryAddress' - 'adminNote' - 'trackingNumber' AS row FROM "CommerceOrder" o ORDER BY "id"`)
  const money = () => Promise.all(['CommerceOrderLine', 'CommerceOrderOfferLine', 'CommercePayment', 'CommercePaymentEvent', 'CommerceRefund', 'CommerceCapture']
    .map(table => h.rows(`SELECT to_jsonb(t) AS row FROM "${table}" t ORDER BY 1`)))
  // An open delivery code goes with the address it was sent to.
  await h.rows(`INSERT INTO "DeliveryCode" ("orderId", "mac", "sentAt", "expiresAt") VALUES ($1, repeat('0', 64), now(), now() + interval '3 days')`, person.orders[0])
  const before = [await kept(), await money()]
  const r = await h.erase(staff, 'priya.r@gmail.com', await h.preview(staff, 'priya.r@gmail.com'))
  assert.equal(r.status, 200)
  assert.deepEqual([await kept(), await money(), (await h.rows('SELECT 1 FROM "DeliveryCode"')).length], [...before, 0])
  const [sent] = await h.rows('SELECT "courierName", "dispatchedAt" IS NOT NULL AS "dispatched", "whatsappOptInAt" IS NOT NULL AS "optIn" FROM "CommerceOrder" WHERE "id" = $1', person.orders[0])
  assert.deepEqual(sent, { courierName: 'DTDC', dispatched: true, optIn: true })
  assert.deepEqual(await h.rows('SELECT DISTINCT "trackingNumber" FROM "CommerceOrder"'), [{ trackingNumber: null }])
})

test('6. open orders, payments in review and admin accounts block; the cases just outside them pass', async () => {
  const h = await harness()
  const cases = [
    ['OPEN_ORDER', { quoteState: 'AWAITING_QUOTE', held: 1 }], ['OPEN_ORDER', { quoteState: 'QUOTED', held: 1 }], ['OPEN_ORDER', { held: 1 }],
    ['OPEN_ORDER', { paymentState: 'PAID' }], ['PAYMENT_IN_REVIEW', { paymentState: 'PAYMENT_REVIEW' }],
    ['PAYMENT_IN_REVIEW', { refund: 'UNCONFIRMED' }], ['PAYMENT_IN_REVIEW', { refund: 'PENDING' }], ['PAYMENT_IN_REVIEW', { capture: 'UNVERIFIED' }],
    ['PAYMENT_IN_REVIEW', { capture: 'DUPLICATE_CAPTURE' }], ['PAYMENT_IN_REVIEW', { capture: 'QUOTE_SUPERSEDED', refunded: ['FAILED'] }],
    ['PAYMENT_IN_REVIEW', { capture: 'MULTIPLE_CAPTURES', refunded: ['PROCESSED'], part: true }],
    // A cancelled paid order is closed once its money went back; a failed refund is still owed.
    [null, { paymentState: 'PAID', cancelBack: 50_000, refund: 'PROCESSED' }], [null, { paymentState: 'PAID', cancelBack: 0 }],
    ['PAYMENT_IN_REVIEW', { paymentState: 'PAID', cancelBack: 50_000, refund: 'FAILED' }],
    // A paid courier charge that is due back, already back, or kept because the parcel went.
    ['PAYMENT_IN_REVIEW', { paymentState: 'PAID', cancelBack: 0, charge: {} }], [null, { paymentState: 'PAID', cancelBack: 0, charge: { deliveryRefundedAt: new Date() } }],
    [null, { paymentState: 'PAID', dispatched: true, charge: {} }],
    [null, { quoteState: 'CANCELLED' }], [null, { quoteState: 'QUOTED', held: -1 }], [null, { paymentState: 'PAID', dispatched: true }],
    [null, { paymentState: 'PAID', dispatched: true, capture: 'APPLIED' }],
    [null, { paymentState: 'PAID', dispatched: true, capture: 'DUPLICATE_CAPTURE', refunded: ['PROCESSED', 'FAILED'] }],
  ]
  for (const [index, [code, setup]] of cases.entries()) {
    const email = 'case' + index + '@example.com'
    const person = await h.customer({ email })
    const id = await h.order(person.id, setup)
    if (setup.refund) await h.refund(id, setup.refund)
    if (setup.charge) await h.db.commerceOrder.update({ where: { id }, data: { deliveryChargeStatus: 'PAID', deliveryChargePaise: 10300, deliveryPaidAt: new Date(0), ...setup.charge } })
    if (setup.capture) {
      const payment = await h.capture(id, setup.capture, 50_000)
      for (const state of setup.refunded ?? []) await h.refund(id, state, setup.part ? 20_000 : 50_000, payment)
    }
    const preview = await erasurePreview(h.db, email)
    const number = id.slice(0, 8).toUpperCase()
    assert.deepEqual(preview.customers[0].blocked, code && { code, orders: [number] }, 'case ' + index)
    if (!code) continue
    const r = await h.erase(await h.admin(), email, preview, { customerRefs: [person.id] })
    assert.equal(r.status, 409, 'case ' + index)
    assert.equal((await r.json()).error.code, code)
  }
  // ADMIN_ACCOUNT: a customer row of an admin's uid, an admin's email, or a live invitation's email blocks every match.
  const staff = await h.admin({ email: 'owner.shop@gmail.com', isOwner: true })
  const own = await h.customer({ uid: staff.uid, email: 'self@example.com' })
  await h.enquiry({ email: 'self@example.com' })
  await h.customer({ email: 'ownershop@gmail.com' })
  await h.db.adminInvitation.create({ data: { email: 'invited@gmail.com', invitedBy: staff.uid, expiresAt: new Date(Date.now() + 86_400_000) } })
  await h.customer({ email: 'invited@gmail.com' })
  await h.db.adminInvitation.create({ data: { email: 'lapsed@gmail.com', invitedBy: staff.uid, createdAt: new Date(Date.now() - 86_400_000),
    expiresAt: new Date(Date.now() - 1000) } })
  await h.customer({ email: 'lapsed@gmail.com' })
  for (const identifier of ['self@example.com', 'owner.shop+x@googlemail.com', 'invited@gmail.com']) {
    const preview = await erasurePreview(h.db, identifier)
    const items = [...preview.customers, ...preview.enquiries, ...preview.giftOrders]
    assert.ok(items.length && items.every(item => item.blocked?.code === 'ADMIN_ACCOUNT'), identifier)
  }
  const r = await h.erase(staff, 'self@example.com', await erasurePreview(h.db, 'self@example.com'), { customerRefs: [own.id] })
  assert.equal((await r.json()).error.code, 'ADMIN_ACCOUNT')
  assert.equal((await erasurePreview(h.db, 'lapsed@gmail.com')).customers[0].blocked, null)
})

test('7. a change after the preview is refused; a replay returns the stored answer; a reused key with another hash is 409', async () => {
  const h = await harness()
  const staff = await h.admin()
  await richCustomer(h)
  const preview = await h.preview(staff, 'priya.r@gmail.com')
  await h.enquiry()
  const changed = await h.erase(staff, 'priya.r@gmail.com', preview)
  assert.equal(changed.status, 409)
  assert.equal((await changed.json()).error.code, 'PREVIEW_CHANGED')
  const fresh = await h.preview(staff, 'priya.r@gmail.com')
  const key = randomUUID()
  const first = await h.erase(staff, 'priya.r@gmail.com', fresh, {}, key)
  assert.equal(first.status, 200)
  const replay = await h.erase(staff, 'priya.r@gmail.com', fresh, {}, key)
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json().then(body => body.data), await first.json().then(body => body.data))
  assert.equal((await h.rows(`SELECT 1 FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_DATA_ERASED'`)).length, 1)
  const conflict = await h.erase(staff, 'priya.r@gmail.com', { ...fresh, previewHash: 'c'.repeat(64) }, {}, key)
  assert.equal(conflict.status, 409)
  assert.equal((await conflict.json()).error.code, 'IDEMPOTENCY_CONFLICT')
})

test('8. unsent WhatsApp rows end FAILED ERASED, sent ones stay, and a sender holding a row of an erased order sends nothing', async () => {
  const h = await harness()
  const staff = await h.admin()
  const person = await h.customer({ email: 'priya.r@gmail.com' })
  const quoted = await h.order(person.id, { paymentState: 'PAID', dispatched: true, optIn: QUOTE_OPT_IN_LABEL })
  const confirmed = await h.order(person.id, { paymentState: 'PAID', dispatched: true, optIn: 'wa-v1' })
  await h.notification(quoted, 'WA_QUOTE_1', 'SENT')
  await h.notification(quoted, 'WA_DISPATCH', 'QUEUED')
  await h.notification(quoted, 'WA_CLOSED', 'SENDING', -5)
  await h.notification(quoted, 'WA_QUOTE_2', 'SENDING', 5)
  await h.notification(quoted, 'WA_SHOP_NEW', 'QUEUED')
  await h.notification(confirmed, 'WHATSAPP', 'SENDING', 5)
  const r = await h.erase(staff, 'priya.r@gmail.com', await h.preview(staff, 'priya.r@gmail.com'))
  assert.equal(r.status, 200)
  const states = async () => Object.fromEntries((await h.rows('SELECT "channel", "state", "lastError" FROM "CommerceNotification"'))
    .map(row => [row.channel, row.state + ':' + row.lastError]))
  assert.deepEqual(await states(), { WA_QUOTE_1: 'SENT:null', WA_DISPATCH: 'FAILED:ERASED', WA_CLOSED: 'FAILED:ERASED',
    WA_QUOTE_2: 'SENDING:null', WA_SHOP_NEW: 'QUEUED:null', WHATSAPP: 'SENDING:null' })
  // The rows inside their lease: once it passes, both senders (R8 and R16) re-read the order and send nothing.
  await h.client.query(`UPDATE "CommerceNotification" SET "leaseUntil" = now() - interval '1 minute', "nextAttemptAt" = now() WHERE "state" = 'SENDING'`)
  await h.client.query(`UPDATE "CommerceNotification" SET "nextAttemptAt" = now() + interval '1 day' WHERE "channel" = 'WA_SHOP_NEW'`)
  const posts = []
  const sender = whatsAppSender(h.db, { phoneNumberId: '1', templateName: 'order_confirmed', language: 'en', token: 'fixture' },
    async (...args) => { posts.push(args); return new Response(JSON.stringify({ messages: [{ id: 'wamid.x' }] })) },
    { quote: 'quote_ready', dispatch: 'order_sent', closed: 'order_closed' })
  await sender.run()
  assert.equal(posts.length, 0)
  assert.deepEqual(await states(), { WA_QUOTE_1: 'SENT:null', WA_DISPATCH: 'FAILED:ERASED', WA_CLOSED: 'FAILED:ERASED',
    WA_QUOTE_2: 'FAILED:ERASED', WA_SHOP_NEW: 'QUEUED:null', WHATSAPP: 'FAILED:ERASED' })
})

test('9. Firebase: success and user-not-found finish; errors retry to FAILED after 20 tries; Retry recovers; admins are never deleted', async () => {
  const firebase = fakeAuth()
  const h = await harness({ firebase })
  const staff = await h.admin()
  const one = await h.customer({ email: 'one@example.com' })
  assert.equal((await (await h.erase(staff, 'one@example.com', await h.preview(staff, 'one@example.com'))).json()).data.followUp, 'done')
  assert.deepEqual(firebase.calls, ['revoke:' + one.uid, 'delete:' + one.uid])
  assert.deepEqual(await h.rows('SELECT "firebaseUid", "sessionsCleared", "authDeleted" FROM "CustomerErasureAccount"'),
    [{ firebaseUid: null, sessionsCleared: true, authDeleted: true }])
  const two = await h.customer({ email: 'two@example.com' })
  firebase.missing.add(two.uid)
  assert.equal((await (await h.erase(staff, 'two@example.com', await h.preview(staff, 'two@example.com'))).json()).data.followUp, 'done')

  const three = await h.customer({ email: 'three@example.com' })
  firebase.fail = true
  const answer = (await (await h.erase(staff, 'three@example.com', await h.preview(staff, 'three@example.com'))).json()).data
  assert.equal(answer.followUp, 'pending')
  const state = async () => (await h.rows('SELECT "followUpState", "attempts" FROM "CustomerErasure" WHERE "id" = $1', answer.ref))[0]
  assert.deepEqual(await state(), { followUpState: 'PENDING', attempts: 1 })
  for (let run = 0; run < 25; run++) {
    await h.client.query(`UPDATE "CustomerErasure" SET "nextAttemptAt" = now() - interval '1 minute'`)
    await erasureSweep(h.db, redis, firebase)
  }
  assert.deepEqual(await state(), { followUpState: 'FAILED', attempts: 20 })
  assert.equal((await h.rows(`SELECT 1 FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_ERASURE_FOLLOWUP_FAILED' AND "reference" = $1`, answer.ref)).length, 1)
  firebase.fail = false
  const helper = await h.admin()
  const retry = await h.call('/' + answer.ref + '/retry', { headers: helper })
  assert.deepEqual(await retry.json(), { data: { followUp: 'done' } })
  assert.equal((await state()).followUpState, 'DONE')
  assert.deepEqual(await (await h.call('/' + answer.ref + '/retry', { headers: helper })).json(), { data: { followUp: 'done' } })
  assert.equal((await h.call('/' + randomUUID() + '/retry', { headers: helper })).status, 404)
  assert.ok(firebase.calls.includes('delete:' + three.uid))

  // A follow-up row naming an administrator's uid never reaches deleteUser.
  const before = firebase.calls.length
  const id = randomUUID()
  await h.client.query(`INSERT INTO "CustomerErasure" ("id", "idempotencyKey", "requestHash", "createdBy", "customers", "enquiries", "orders", "erasedIds")
    VALUES ($1, gen_random_uuid(), repeat('d', 64), $2, 1, 0, 0, '{"customers":[],"enquiries":[],"orders":[]}')`, [id, staff.uid])
  await h.client.query(`INSERT INTO "CustomerErasureAccount" ("erasureId", "customerId", "firebaseUid") VALUES ($1, $2, $3)`, [id, one.id, staff.uid])
  assert.equal(await erasureFollowUp(h.db, redis, firebase, id), 'pending')
  assert.ok(!firebase.calls.slice(before).some(call => call.endsWith(':' + staff.uid)))
})

test('10. a uid whose erasure is pending cannot sign in or use an old session, and no new customer row appears', async () => {
  const firebase = fakeAuth()
  const h = await harness({ firebase })
  const staff = await h.admin()
  const uid = 'shopper-' + randomUUID()
  const shopper = await h.signIn(uid, 'customer')
  await h.client.query(`UPDATE "Customer" SET "email" = 'pending@example.com' WHERE "firebaseUid" = $1`, [uid])
  firebase.fail = true
  const r = await h.erase(staff, 'pending@example.com', await h.preview(staff, 'pending@example.com'))
  assert.equal((await r.json()).data.followUp, 'pending')
  assert.equal(await h.signIn(uid, 'customer'), 401)
  assert.equal((await fetch(h.base + '/api/v1/auth/checkout-profile', { headers: shopper })).status, 401)
  assert.equal((await h.rows('SELECT 1 FROM "Customer" WHERE "firebaseUid" = $1', uid)).length, 0)
})

test('11. a database failure inside the transaction changes nothing', async () => {
  const h = await harness()
  const staff = await h.admin()
  const person = await richCustomer(h)
  await h.notification(person.orders[0], 'WA_CLOSED', 'QUEUED')
  await h.client.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`)
  await h.client.query(`CREATE TRIGGER refuse BEFORE UPDATE ON "CommerceNotification" FOR EACH ROW EXECUTE FUNCTION refuse()`)
  const before = await h.dump()
  const r = await h.erase(staff, 'priya.r@gmail.com', await h.preview(staff, 'priya.r@gmail.com'))
  assert.ok(r.status >= 500)
  const after = await h.dump()
  assert.equal(after.replace(/.*CUSTOMER_ERASURE_PREVIEWED.*\n/g, ''), before.replace(/.*CUSTOMER_ERASURE_PREVIEWED.*\n/g, ''))
  assert.equal((await h.erasures()).length, 0)
})

test('12. rate limits count per admin uid: the 11th preview in 15 minutes is refused, another admin is not', async () => {
  const h = await harness()
  const [first, second] = [await h.admin(), await h.admin()]
  for (let run = 0; run < 10; run++) assert.equal((await h.call('/preview', { headers: first, body: { identifier: 'n' + run + '@example.com' } })).status, 200)
  const limited = await h.call('/preview', { headers: first, body: { identifier: 'n@example.com' } })
  assert.equal(limited.status, 429)
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED')
  assert.equal((await h.call('', { method: 'GET', headers: first })).status, 429)
  assert.equal((await h.call('/preview', { headers: second, body: { identifier: 'n@example.com' } })).status, 200)
  for (let run = 0; run < 5; run++) assert.notEqual((await h.call('/' + randomUUID() + '/retry', { headers: second })).status, 429)
  assert.equal((await h.call('/' + randomUUID() + '/retry', { headers: second })).status, 429)
})

test('13. only ticked items the server matched itself are erased', async () => {
  const h = await harness()
  const staff = await h.admin()
  const [kept, gone] = [await h.customer({ email: 'shared@example.com' }), await h.customer({ phone: '+919876543210', details: { ...details, email: 'shared@example.com' } })]
  const stranger = await h.customer({ email: 'stranger@example.com' })
  const enquiry = await h.enquiry({ email: 'shared@example.com' })
  const preview = await h.preview(staff, 'shared@example.com')
  const none = await h.erase(staff, 'shared@example.com', preview, { customerRefs: [], enquiryIds: [], orderIds: [] })
  assert.equal((await none.json()).error.code, 'NOTHING_SELECTED')
  for (const [picks, code] of [[{ customerRefs: [stranger.id] }, 'SELECTION_INVALID'], [{ orderIds: [randomUUID()] }, 'SELECTION_INVALID'],
    [{ customerRefs: [gone.id, gone.id] }, 'INVALID_INPUT']]) {
    const r = await h.erase(staff, 'shared@example.com', preview, { customerRefs: [], enquiryIds: [], orderIds: [], ...picks })
    assert.equal((await r.json()).error.code, code)
  }
  const helper = await h.admin()
  const unconfirmed = await h.call('', { headers: helper, key: randomUUID(), body: { identifier: 'shared@example.com', previewHash: preview.previewHash,
    customerRefs: [gone.id], enquiryIds: [], orderIds: [], confirm: 'delete' } })
  assert.equal((await unconfirmed.json()).error.code, 'CONFIRMATION_REQUIRED')
  assert.equal((await h.rows('SELECT 1 FROM "Customer" WHERE "erasedAt" IS NOT NULL')).length, 0)
  const key = randomUUID()
  const r = await h.erase(helper, 'shared@example.com', preview, { customerRefs: [gone.id], enquiryIds: [], orderIds: [] }, key)
  assert.equal(r.status, 200)
  assert.deepEqual((await h.rows('SELECT "id" FROM "Customer" WHERE "erasedAt" IS NOT NULL')).map(row => row.id), [gone.id])
  assert.equal((await h.rows('SELECT "email" FROM "Customer" WHERE "id" = $1', kept.id))[0].email, 'shared@example.com')
  assert.equal((await h.rows('SELECT 1 FROM "CustomerEnquiry" WHERE "id" = $1', enquiry)).length, 1)
  const other = await h.erase(helper, 'shared@example.com', preview, { customerRefs: [kept.id], enquiryIds: [], orderIds: [] }, key)
  assert.equal((await other.json()).error.code, 'IDEMPOTENCY_CONFLICT')
})

test('14. ten erasures a day across all admins, counted under the shop-wide lock', async () => {
  const h = await harness()
  const seed = (count, hours = 1) => h.client.query(`INSERT INTO "CustomerErasure" ("id", "idempotencyKey", "requestHash", "createdBy", "createdAt",
      "customers", "enquiries", "orders", "erasedIds", "followUpState")
    SELECT gen_random_uuid(), gen_random_uuid(), repeat('e', 64), 'admin-fixture', now() - $2::int * interval '1 hour', 1, 0, 0,
      '{"customers":[],"enquiries":[],"orders":[]}', 'DONE' FROM generate_series(1, $1::int)`, [count, hours])
  const person = async () => {
    const email = 'p' + randomUUID().slice(0, 8) + '@example.com'
    await h.customer({ email })
    return { email, preview: await erasurePreview(h.db, email) }
  }
  await seed(10)
  const full = await person()
  const refused = await h.erase(await h.admin(), full.email, full.preview)
  assert.equal(refused.status, 429)
  assert.deepEqual((await refused.json()).error, { code: 'ERASURE_DAILY_LIMIT', message: '10 erasures in the last 24 hours. Try again later.' })
  assert.equal((await erasurePreview(h.db, full.email)).erasuresLeftToday, 0)
  await h.client.query(`UPDATE "CustomerErasure" SET "createdAt" = now() - interval '25 hours' WHERE "id" = (SELECT "id" FROM "CustomerErasure" LIMIT 1)`)
  assert.equal((await erasurePreview(h.db, full.email)).erasuresLeftToday, 1)
  assert.equal((await h.erase(await h.admin(), full.email, full.preview)).status, 200)
  // At a count of 9, two parallel erasures by two admins: exactly one wins, in either order.
  for (let round = 0; round < 2; round++) {
    await h.client.query('DELETE FROM "CustomerErasureAccount"')
    await h.client.query('DELETE FROM "CustomerErasure"')
    await seed(9)
    const [a, b] = [await person(), await person()]
    const [x, y] = [await h.admin(), await h.admin()]
    const statuses = (await Promise.all([h.erase(x, a.email, a.preview), h.erase(y, b.email, b.preview)])).map(r => r.status).sort()
    assert.deepEqual(statuses, [200, 429])
  }
  // The same Idempotency-Key twice in parallel: one erasure and one stored answer.
  await h.client.query('DELETE FROM "CustomerErasureAccount"')
  await h.client.query('DELETE FROM "CustomerErasure"')
  const twin = await person()
  const staff = await h.admin()
  const key = randomUUID()
  const answers = await Promise.all([h.erase(staff, twin.email, twin.preview, {}, key), h.erase(staff, twin.email, twin.preview, {}, key)])
  assert.deepEqual(answers.map(r => r.status), [200, 200])
  const [left, right] = await Promise.all(answers.map(r => r.json()))
  assert.equal(left.data.ref, right.data.ref)
  assert.equal((await h.erasures()).length, 1)
})

test('8b. an erasure forgets the WhatsApp numbers the customer proved and the device behind an erased enquiry; others keep theirs', async () => {
  const h = await harness()
  const staff = await h.admin()
  const gone = await h.customer({ email: 'gone@example.com' })
  const kept = await h.customer({ email: 'kept@example.com' })
  const enquiry = await h.enquiry({ email: 'gone@example.com' })
  const numbers = knownNumbers(redis), phone = '+919000091111'
  const [customer, stays, device, elsewhere] = [customerOwner(gone.uid), customerOwner(kept.uid), 'device:' + randomUUID(), 'device:' + randomUUID()]
  for (const owner of [customer, stays, device, elsewhere]) await numbers.remember(owner, phone)
  await redis.set(knownEnquiryKey(enquiry), knownKey(device))
  const answer = (await (await h.erase(staff, 'gone@example.com', await h.preview(staff, 'gone@example.com'))).json()).data
  assert.equal(answer.followUp, 'done')
  assert.deepEqual(await Promise.all([customer, stays, device, elsewhere].map(owner => numbers.has(owner, phone))), [false, true, false, true])
  assert.equal(await redis.exists(knownEnquiryKey(enquiry)), 0)
  await redis.del([knownKey(stays), knownKey(elsewhere)])
})

test('15. a failed session delete keeps the follow-up pending even after Firebase succeeds, and the old session is refused', async () => {
  const firebase = fakeAuth()
  const broken = { sAdd: (...args) => redis.sAdd(...args), sMembers: (...args) => redis.sMembers(...args), get: (...args) => redis.get(...args),
    async del() { throw new Error('redis unavailable') } }
  const h = await harness({ firebase, ledger: broken })
  const staff = await h.admin()
  const uid = 'shopper-' + randomUUID()
  const shopper = await h.signIn(uid, 'customer')
  await h.client.query(`UPDATE "Customer" SET "email" = 'session@example.com' WHERE "firebaseUid" = $1`, [uid])
  const answer = (await (await h.erase(staff, 'session@example.com', await h.preview(staff, 'session@example.com'))).json()).data
  assert.equal(answer.followUp, 'pending')
  assert.deepEqual(await h.rows('SELECT "sessionsCleared", "authDeleted" FROM "CustomerErasureAccount"'), [{ sessionsCleared: false, authDeleted: true }])
  assert.equal((await fetch(h.base + '/api/v1/auth/checkout-profile', { headers: shopper })).status, 401)
  assert.equal((await h.rows('SELECT 1 FROM "Customer" WHERE "firebaseUid" = $1', uid)).length, 0)
  await h.client.query(`UPDATE "CustomerErasure" SET "nextAttemptAt" = now() - interval '1 minute'`)
  await erasureSweep(h.db, redis, firebase)
  assert.equal((await h.erasures())[0].followUpState, 'DONE')
  assert.equal(firebase.calls.filter(call => call.startsWith('delete:')).length, 1)
  assert.equal(await redis.get('sks:auth:owner:' + sha(uid)), null)
})

test('16. a ticked gift order loses the receiver, while its buyer, the note and the buyer\'s other orders stay', async () => {
  const h = await harness()
  const staff = await h.admin()
  const buyer = await h.customer({ email: 'buyer@example.com', name: 'Arun Kumar' })
  const receiver = { recipient: 'Kavya', contact: '+919000000001', email: 'kavya@example.com', street: '4 Lake Road' }
  const gift = await h.order(buyer.id, { paymentState: 'PAID', dispatched: true, adminNote: 'Gift wrap', tracking: 'TRK-GIFT', address: receiver })
  const own = await h.order(buyer.id, { paymentState: 'PAID', dispatched: true, address: { recipient: 'Arun Kumar', contact: '+919111111111' } })
  const preview = await h.preview(staff, '9000000001')
  assert.deepEqual(preview.giftOrders.map(item => [item.id, item.adminNote, item.open, item.large, item.blocked]), [[gift, true, false, false, null]])
  assert.equal(preview.giftOrders[0].orderNumber, gift.slice(0, 8).toUpperCase())
  assert.equal(preview.giftOrders[0].maskedPhone, '******0001')
  const r = await h.erase(staff, '9000000001', preview)
  assert.equal(r.status, 200)
  assert.deepEqual((await r.json()).data.orders, 1)
  const [scrubbed] = await h.rows('SELECT * FROM "CommerceOrder" WHERE "id" = $1', gift)
  assert.deepEqual([scrubbed.deliveryAddress, scrubbed.adminNote, scrubbed.trackingNumber], [{ erased: true, state: 'Tamil Nadu', pincode: '625001' }, 'Gift wrap', null])
  const [other] = await h.rows('SELECT "deliveryAddress" FROM "CommerceOrder" WHERE "id" = $1', own)
  assert.equal(other.deliveryAddress.recipient, 'Arun Kumar')
  assert.deepEqual(await h.rows('SELECT "name", "email", "erasedAt" FROM "Customer" WHERE "id" = $1', buyer.id), [{ name: 'Arun Kumar', email: 'buyer@example.com', erasedAt: null }])
  assert.equal((await h.rows('SELECT 1 FROM "CustomerErasureAccount"')).length, 0)
  const open = await h.order(buyer.id, { held: 1, address: { contact: '+919000000003' } })
  const blocked = await h.preview(staff, '9000000003')
  assert.deepEqual(blocked.giftOrders[0].blocked, { code: 'OPEN_ORDER', orders: [open.slice(0, 8).toUpperCase()] })
  const refused = await h.erase(staff, '9000000003', blocked, { orderIds: [open] })
  assert.equal((await refused.json()).error.code, 'OPEN_ORDER')
})

test('16b. a form sent while signed in is found and erased with the account, whatever address and phone it holds; the admin is not shown the link', async () => {
  const h = await harness()
  const staff = await h.admin()
  const uid = 'linked-' + randomUUID()
  const { Cookie } = await h.signIn(uid, 'customer')
  const send = async (key, headers) => {
    const r = await fetch(h.base + '/api/v1/inquiries', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Inquiry-Request': '1', 'Idempotency-Key': key, ...headers },
      body: JSON.stringify({ type: 'contact', name: 'Someone Else', phone: '+919000071234', email: 'other@example.com', message: 'Please call' }) })
    return [r.status, (await r.json()).data.emailQueued]
  }
  const linked = randomUUID(), guest = randomUUID()
  assert.deepEqual([await send(linked, { Cookie }), await send(guest, {})], [[201, true], [201, false]])
  const [row] = await h.rows('SELECT c."firebaseUid" FROM "CustomerEnquiry" e JOIN "Customer" c ON c."id" = e."customerId" WHERE e."id" = $1', linked)
  assert.equal(row.firebaseUid, uid)
  const list = await (await fetch(h.base + '/api/v1/admin/inquiries', { headers: staff })).json()
  assert.equal(list.data.length, 2)
  assert.doesNotMatch(JSON.stringify(list), /customerId|linked-/)

  const preview = await h.preview(staff, uid + '@example.com')
  assert.deepEqual(preview.enquiries.map(item => item.id), [linked])
  assert.equal((await h.erase(staff, uid + '@example.com', preview)).status, 200)
  assert.deepEqual(await h.rows('SELECT "id" FROM "CustomerEnquiry"'), [{ id: guest }])
  assert.equal((await h.rows('SELECT 1 FROM "EnquiryMail"')).length, 0)
})

test('16c. a form kept while its account is erased loses the link to it, also after a restore', async () => {
  const h = await harness()
  const staff = await h.admin()
  const customer = await h.customer({ email: 'kept-form@example.com' })
  const [kept, gone] = [await h.enquiry({ email: 'a@example.com' }), await h.enquiry({ email: 'b@example.com' })]
  const link = () => h.client.query('UPDATE "CustomerEnquiry" SET "customerId" = $1', [customer.id])
  const left = () => h.rows('SELECT "id", "customerId" FROM "CustomerEnquiry"')
  await link()
  await h.client.query(`INSERT INTO "EnquiryMail" ("id", "enquiryId", "kind", "nextAttemptAt") SELECT gen_random_uuid(), e."id", k, now() FROM "CustomerEnquiry" e, unnest(ARRAY['shop', 'customer']) k`)
  const preview = await h.preview(staff, 'kept-form@example.com')
  assert.equal(preview.enquiries.length, 2)
  const erased = await h.erase(staff, 'kept-form@example.com', preview, { enquiryIds: [gone] })
  assert.equal(erased.status, 200)
  assert.deepEqual(await left(), [{ id: kept, customerId: null }])
  assert.deepEqual(await h.rows('SELECT DISTINCT "enquiryId" FROM "EnquiryMail"'), [{ enquiryId: kept }])
  // The answer and the audit log hold counts, never which account or form.
  const said = JSON.stringify([await erased.json(), await h.rows(`SELECT * FROM "AdminAuditEvent" WHERE "action" = 'CUSTOMER_DATA_ERASED'`)])
  assert.match(said, /enquiries=1/)
  for (const id of [customer.id, kept, gone]) assert.ok(!said.includes(id))
  await link()
  await syncErasureLedger(h.db, redis, () => {})
  assert.deepEqual(await left(), [{ id: kept, customerId: null }])
})

test('17. the ledger re-applies erasures after a restore, holds every route and loop until Redis answers, and refills itself', async () => {
  await redis.del(erasureLedgerKey)
  const h = await harness()
  const staff = await h.admin()
  const person = await richCustomer(h)
  await h.notification(person.orders[0], 'WA_CLOSED', 'QUEUED')
  // The "dump" taken before the erasure: every row the erasure changes.
  for (const table of ['Customer', 'CustomerAddress', 'CommerceOrder', 'CustomerEnquiry', 'CommerceNotification', 'DeliveryQuote']) {
    await h.client.query(`CREATE TABLE "snap_${table}" AS SELECT * FROM "${table}"`)
  }
  const answer = (await (await h.erase(staff, 'priya.r@gmail.com', await h.preview(staff, 'priya.r@gmail.com'))).json()).data
  const ids = await redis.sMembers(erasureLedgerKey)
  assert.deepEqual(ids.sort(), ['customer:' + person.id, 'enquiry:' + person.enquiry, ...person.orders.map(id => 'order:' + id)].sort())
  // The backup's ledger export, through the command the host's backup runs.
  const ledger = (mode, input) => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('./dist/server/erasureLedger.js', import.meta.url)), mode],
      { input, encoding: 'utf8', env: { ...process.env, REDIS_URL: redisUrl.href } })
    assert.equal(run.status, 0, run.stderr)
    return run
  }
  const exported = ledger('export').stdout
  assert.equal(exported, ids.sort().join('\n') + '\n')
  await h.client.query(`
    UPDATE "Customer" c SET "name" = s."name", "email" = s."email", "phone" = s."phone", "checkoutDetails" = s."checkoutDetails",
      "status" = s."status", "firebaseUid" = s."firebaseUid", "erasedAt" = s."erasedAt" FROM "snap_Customer" s WHERE s."id" = c."id";
    INSERT INTO "CustomerAddress" SELECT * FROM "snap_CustomerAddress";
    UPDATE "CommerceOrder" o SET "deliveryAddress" = s."deliveryAddress", "adminNote" = s."adminNote", "trackingNumber" = s."trackingNumber"
      FROM "snap_CommerceOrder" s WHERE s."id" = o."id";
    INSERT INTO "CustomerEnquiry" SELECT * FROM "snap_CustomerEnquiry";
    UPDATE "CommerceNotification" n SET "state" = s."state", "lastError" = s."lastError" FROM "snap_CommerceNotification" s WHERE s."id" = n."id";
    UPDATE "DeliveryQuote" q SET "shortUrl" = s."shortUrl" FROM "snap_DeliveryQuote" s WHERE s."id" = q."id";
    DELETE FROM "CustomerErasureAccount"; DELETE FROM "CustomerErasure";
    DROP TABLE "snap_Customer", "snap_CustomerAddress", "snap_CommerceOrder", "snap_CustomerEnquiry", "snap_CommerceNotification", "snap_DeliveryQuote";`)
  assert.match(await h.dump(), personal)
  // The restore loads the newest export into an emptied Redis; the sync below then finds every id.
  await redis.del(erasureLedgerKey)
  assert.equal(ledger('load', exported).stderr.trim(), 'erasure_ledger loaded=' + ids.length)
  const lines = []
  assert.equal(await syncErasureLedger(h.db, redis, line => lines.push(line)), 5)
  assert.deepEqual(lines, ['erasure_ledger reapplied=5'])
  assert.doesNotMatch(await h.dump(), personal)
  assert.deepEqual(await h.rows(`SELECT "state", "lastError" FROM "CommerceNotification" WHERE "channel" = 'WA_CLOSED'`), [{ state: 'FAILED', lastError: 'ERASED' }])
  assert.equal(await syncErasureLedger(h.db, redis, () => {}), 0)

  // A flushed ledger is refilled from the CustomerErasure rows (this harness's row is gone with the restore; make another).
  const second = await h.customer({ email: 'second@example.com' })
  await h.erase(staff, 'second@example.com', await h.preview(staff, 'second@example.com'))
  await redis.del(erasureLedgerKey)
  await syncErasureLedger(h.db, redis, () => {})
  assert.ok((await redis.sMembers(erasureLedgerKey)).includes('customer:' + second.id))
  assert.ok(answer.ref)

  // Redis unreadable at startup: /health/ready and /api answer 503, no loop starts, and the read is retried until it answers.
  let down = true
  let failures = 0
  const flaky = { sAdd: (...args) => redis.sAdd(...args), get: (...args) => redis.get(...args), del: (...args) => redis.del(...args),
    async sMembers(...args) {
      if (down) { failures++; throw Object.assign(new Error('redis unavailable for customer:' + person.id), { code: 'ECONNREFUSED' }) }
      return redis.sMembers(...args)
    } }
  const started = []
  const logged = []
  const startup = erasureStartup(h.db, flaky, () => started.push('loops'), line => logged.push(line))
  let gated
  try {
    gated = await harness({ starting: startup.starting })
    assert.equal((await fetch(gated.base + '/health/ready')).status, 503)
    for (const path of ['/api/v1/catalog/products', '/api/v1/admin/customer-erasures', '/api/v1/auth/me']) {
      assert.equal((await fetch(gated.base + path)).status, 503, path)
    }
    assert.deepEqual(started, [])
  } finally {
    // Redis comes back even when an assertion above fails, so the retry loop ends and the run can exit.
    down = false
    await startup.done
  }
  assert.deepEqual(started, ['loops'])
  assert.ok(failures >= 1)
  // L-a: the waiting line carries the error's code, never its message or an id.
  assert.deepEqual(logged.filter(line => line.startsWith('erasure_ledger waiting')), ['erasure_ledger waiting ECONNREFUSED'])
  assert.ok(logged.every(line => !line.includes(person.id) && !line.includes('unavailable')))
  assert.equal((await fetch(gated.base + '/health/ready')).status, 200)
  assert.notEqual((await fetch(gated.base + '/api/v1/auth/me')).status, 503)
})

test('18. orders of ₹50,000 or more keep the invoice name and address by who is erased; phone and email always go', async () => {
  const h = await harness()
  const staff = await h.admin()
  const buyer = await h.customer({ email: 'priya.r@gmail.com', details })
  const large = await h.order(buyer.id, { total: 5_000_000, paymentState: 'PAID', dispatched: true })
  const small = await h.order(buyer.id, { total: 4_999_900, paymentState: 'PAID', dispatched: true })
  const giftForBuyer = await h.order(buyer.id, { total: 6_000_000, paymentState: 'PAID', dispatched: true,
    address: { recipient: 'Kavya', contact: '+919000000001', email: 'kavya@example.com', street: '4 Lake Road', city: 'Trichy', pincode: '620001' } })
  const other = await h.customer({ email: 'arun@example.com', name: 'Arun Kumar' })
  const giftForReceiver = await h.order(other.id, { total: 5_500_000, paymentState: 'PAID', dispatched: true,
    address: { recipient: 'Meena', contact: '+919000000004', email: 'meena@example.com', street: '9 Temple Road', city: 'Salem', pincode: '636001' } })
  const preview = await h.preview(staff, 'priya.r@gmail.com')
  assert.equal(preview.customers[0].largeOrders, 2)
  assert.equal((await h.erase(staff, 'priya.r@gmail.com', preview)).status, 200)
  const address = async id => (await h.rows('SELECT "deliveryAddress" FROM "CommerceOrder" WHERE "id" = $1', id))[0].deliveryAddress
  const invoiceBuyer = { name: 'Priya Raman', street: '12 Car Street', city: 'Madurai', state: 'Tamil Nadu', pin: '625001' }
  assert.deepEqual(await address(large), { erased: true, state: 'Tamil Nadu', pincode: '625001',
    invoice: { buyer: invoiceBuyer, delivery: { street: '12 Car Street', city: 'Madurai', state: 'Tamil Nadu', pincode: '625001' } } })
  assert.deepEqual(await address(small), { erased: true, state: 'Tamil Nadu', pincode: '625001' })
  assert.deepEqual(await address(giftForBuyer), { erased: true, state: 'Tamil Nadu', pincode: '620001',
    invoice: { buyer: invoiceBuyer, delivery: { street: '4 Lake Road', city: 'Trichy', state: 'Tamil Nadu', pincode: '620001' } } })
  const receiver = await h.preview(staff, '9000000004')
  assert.deepEqual(receiver.giftOrders.map(item => item.large), [true])
  assert.equal((await h.erase(staff, '9000000004', receiver)).status, 200)
  assert.deepEqual(await address(giftForReceiver), { erased: true, state: 'Tamil Nadu', pincode: '636001',
    invoice: { delivery: { street: '9 Temple Road', city: 'Salem', state: 'Tamil Nadu', pincode: '636001' } } })
  assert.doesNotMatch(JSON.stringify(await h.rows('SELECT "deliveryAddress" FROM "CommerceOrder"')), /\+91|9000000|@|Kavya|Meena/)
})

test('19. body limits: 4 KB on erase, 1 KB on preview and retry, refused before any database read', async () => {
  const h = await harness()
  const staff = await h.admin()
  const ids = () => Array.from({ length: 20 }, () => randomUUID())
  const full = { identifier: 'nobody@example.com', previewHash: (await erasurePreview(h.db, 'nobody@example.com')).previewHash, customerRefs: ids(), enquiryIds: ids(), orderIds: ids(), confirm: 'DELETE' }
  assert.ok(JSON.stringify(full).length < 4096)
  const accepted = await h.call('', { headers: staff, key: randomUUID(), body: full })
  assert.equal((await accepted.json()).error.code, 'SELECTION_INVALID')
  // The padded bodies are valid JSON that would pass every other check, so only the size limit refuses them.
  const refusals = [['', { ...full, identifier: 'x'.repeat(4096) }], ['', { ...full, orderIds: [...full.orderIds, randomUUID()] }],
    ['', undefined, JSON.stringify(full).padEnd(4200)], ['/preview', { identifier: 'y'.repeat(1100) }],
    ['/preview', undefined, JSON.stringify({ identifier: 'nobody@example.com' }).padEnd(1100)], ['/' + randomUUID() + '/retry', { padding: 'z'.repeat(1100) }]]
  for (const [path, body, raw] of refusals) {
    h.watch.touched = false
    const r = await h.call(path, { headers: staff, key: randomUUID(), body, raw })
    assert.equal(r.status, 400, path)
    assert.equal((await r.json()).error.code, 'INVALID_INPUT')
    assert.equal(h.watch.touched, false, path)
  }
  assert.equal((await h.erasures()).length, 0)
})

test('20. answers have exactly the contract fields, and the list names admins by display name only', async () => {
  const h = await harness()
  const owner = await h.admin({ isOwner: true, email: 'owner@gmail.com' })
  const named = await h.admin({ displayName: 'Asha', email: 'asha@gmail.com' })
  const plain = await h.admin({ email: 'plain.admin@gmail.com' })
  const leaving = await h.admin({ displayName: 'Ravi', email: 'ravi@gmail.com' })
  const person = await richCustomer(h)
  const gift = await h.order(person.id, { paymentState: 'PAID', dispatched: true, address: { contact: '+919000000001' } })
  await h.enquiry({ email: 'ignored@example.com', phone: '+919000000001' })
  const preview = await h.preview(owner, '9000000001')
  assert.deepEqual(Object.keys(preview).sort(), ['customers', 'enquiries', 'erase', 'erasuresLeftToday', 'giftOrders', 'keep', 'previewHash'])
  assert.deepEqual(Object.keys(preview.enquiries[0]).sort(), ['blocked', 'createdAt', 'id', 'maskedEmail', 'maskedPhone', 'source'])
  assert.deepEqual(preview.giftOrders.map(item => item.id), [gift]) // the person is not matched by this number, so it is a gift order
  const full = await h.preview(owner, 'priya.r@gmail.com')
  assert.deepEqual(Object.keys(full.customers[0]).sort(), ['addresses', 'blocked', 'createdAt', 'largeOrders', 'maskedEmail', 'maskedPhone',
    'openOrders', 'orders', 'ref', 'signIn'])
  assert.deepEqual([full.customers[0].orders, full.customers[0].addresses, full.customers[0].signIn, full.customers[0].blocked], [4, 2, 'phone', null])
  assert.match(full.previewHash, /^[a-f0-9]{64}$/)
  assert.ok(full.erase.every(line => typeof line === 'string') && full.keep.every(line => typeof line === 'string'))
  const other = await h.customer({ email: 'arun@example.com' })
  await h.order(other.id, { address: { contact: '+919000000009', email: 'kavya@example.com', recipient: 'Kavya' } })
  const giftPreview = await h.preview(named, '9000000009')
  assert.deepEqual(Object.keys(giftPreview.giftOrders[0]).sort(), ['adminNote', 'blocked', 'createdAt', 'id', 'large', 'maskedPhone', 'open', 'orderNumber'])
  for (const [headers, identifier] of [[owner, 'priya.r@gmail.com'], [named, '9000000009']]) {
    assert.equal((await h.erase(headers, identifier, await h.preview(headers, identifier))).status, 200)
  }
  for (const [headers, email] of [[plain, 'plain.case@example.com'], [leaving, 'leaving.case@example.com']]) {
    await h.customer({ email })
    assert.equal((await h.erase(headers, email, await h.preview(headers, email))).status, 200)
  }
  await h.db.administrator.delete({ where: { firebaseUid: leaving.uid } })
  const list = await (await h.call('', { method: 'GET', headers: owner })).json()
  assert.deepEqual(list.data.map(item => item.admin), ['Former administrator', 'Super Admin', 'Asha', 'Store owner'])
  for (const item of list.data) {
    assert.deepEqual(Object.keys(item).sort(), ['admin', 'createdAt', 'customers', 'enquiries', 'followUpState', 'id', 'orders'])
    assert.ok(['PENDING', 'DONE', 'FAILED'].includes(item.followUpState))
    assert.ok(['customers', 'enquiries', 'orders'].every(field => Number.isInteger(item[field])))
  }
  const text = JSON.stringify(list)
  for (const value of [owner.uid, named.uid, plain.uid, leaving.uid, 'gmail.com', '@']) assert.ok(!text.includes(value), value)
  assert.ok(gift)
})

test('21. a hung follow-up does not hold the erase answer: it answers pending at the bound, and the follow-up still finishes (auditor L-b)', async () => {
  const firebase = fakeAuth()
  let release
  const hung = new Promise(resolve => { release = resolve })
  const revoke = firebase.revokeRefreshTokens
  firebase.revokeRefreshTokens = async uid => { await hung; return revoke(uid) }
  const h = await harness({ firebase, followUpMs: 300 })
  const staff = await h.admin()
  await h.customer({ email: 'hung@example.com' })
  const preview = await h.preview(staff, 'hung@example.com')
  // Without the bound the answer would wait for this release.
  const timer = setTimeout(release, 5_000)
  const began = Date.now()
  const answer = (await (await h.erase(staff, 'hung@example.com', preview)).json()).data
  const waited = Date.now() - began
  assert.equal(answer.followUp, 'pending')
  assert.ok(waited < 3_000, 'answered after ' + waited + ' ms')
  assert.equal((await h.erasures())[0].followUpState, 'PENDING')
  clearTimeout(timer)
  release()
  for (let tries = 0; tries < 50 && (await h.erasures())[0].followUpState !== 'DONE'; tries++) await wait(100)
  assert.equal((await h.erasures())[0].followUpState, 'DONE')
})
