import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import express, { Router } from 'express'
import { fileURLToPath } from 'node:url'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { originLock } from './dist/server/security/originLock.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { commercePaymentRoutes } from './dist/server/infrastructure/commercePayments.js'
import { customerErasureRoutes } from './dist/server/infrastructure/customerErasure.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import { postgresCatalog } from './dist/server/infrastructure/postgresCatalog.js'
import { receiptRoutes } from './dist/server/infrastructure/couponStore.js'
import { announcementStore } from './dist/server/infrastructure/announcements.js'
import { deliveryZoneStore } from './dist/server/infrastructure/deliveryZoneStore.js'
import { DependencyUnavailable } from './dist/server/infrastructure/dependencyUnavailable.js'
import { topics } from './dist/shared/supportTopics.js'
import { storePhone } from './dist/shared/storeLocation.js'

// Every route and mount is recorded as the routers are built, so the test can list what the production app serves.
const proto = Router.prototype
const mounts = new Map()
const routeLists = new Map()
const add = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value])
const { use, route } = proto
proto.use = function (...args) {
  const path = typeof args[0] === 'string' ? args[0] : '/'
  for (const fn of args.flat(Infinity)) if (typeof fn === 'function' && Array.isArray(fn.stack)) add(mounts, this, { path, child: fn })
  return use.apply(this, args)
}
proto.route = function (path) {
  const value = route.call(this, path)
  add(routeLists, this, value)
  return value
}
const join = (...parts) => ('/' + parts.join('/')).replace(/\/+/g, '/').replace(/(.)\/$/, '$1')
function writeRoutes(router, prefix = '', found = new Set()) {
  for (const entry of routeLists.get(router) ?? []) {
    for (const method of Object.keys(entry.methods)) {
      if (!['get', 'head', 'options'].includes(method)) found.add(method.toUpperCase() + ' ' + join(prefix, entry.path))
    }
  }
  for (const { path, child } of mounts.get(router) ?? []) writeRoutes(child, join(prefix, path), found)
  return found
}

const origin = 'https://store.example.invalid'
const lockSecret = 'FixtureOriginLock' + 'a'.repeat(32)

// A store per limiter that records every key it counts: the keys show which client each limit counted.
function recordingStores(failing) {
  const keys = []
  const prefixes = []
  const factory = prefix => {
    prefixes.push(prefix)
    const hits = new Map()
    let windowMs = 60_000
    return {
      prefix,
      init(options) { windowMs = options.windowMs },
      async increment(key) {
        if (prefix === failing) throw new DependencyUnavailable('Rate-limit storage unavailable.')
        keys.push(prefix + key)
        // A window ends as in the real store: the count starts again.
        const now = Date.now(), current = hits.get(key)
        const entry = current && current.resetTime > now ? current : { totalHits: 0, resetTime: now + windowMs }
        entry.totalHits++
        hits.set(key, entry)
        return { totalHits: entry.totalHits, resetTime: new Date(entry.resetTime) }
      },
      async decrement(key) { const entry = hits.get(key); if (entry) entry.totalHits = Math.max(0, entry.totalHits - 1) },
      async resetKey(key) { hits.delete(key) },
    }
  }
  return { factory, keys, prefixes }
}

// Any database call throws: a request that reaches one fails, so no test passes by touching data.
const database = new Proxy(function () {}, {
  get: (_target, property) => typeof property === 'symbol' || property === 'then' ? undefined : database,
  apply: () => { throw new Error('No database in this test.') },
})

// The production app as the VPS runs it: Postgres admin, checkout on, payments, erasures, enquiries, origin lock.
async function productionApp(t, { lock = false, failing, enquiries = postgresEnquiries(database) } = {}) {
  const stores = recordingStores(failing)
  // Tokens name their account: 'fixture-owner-<n>' is an administrator, 'fixture-customer-<n>' a customer.
  const person = token => /^fixture-(owner|customer)-[\w-]+$/.test(token)
    ? { uid: token, provider: 'google.com', emailVerified: true, authTime: Math.floor(Date.now() / 1000), mfa: true } : null
  const sessions = new Map()
  const saved = []
  const identity = identityRoutes({
    // The sign-in limit's key is recorded with the others, to show which client it counted.
    allowSignIn: async network => { stores.keys.push('sign-in:' + network); return true },
    recordFailedSignIn: async () => {},
    verify: async token => person(token),
    activeAdmin: async uid => uid.startsWith('fixture-owner-'),
    activeCustomer: async () => true,
    registerCustomer: async () => true,
    recordAdminLogin: async () => 1,
    account: async () => ({ disabled: false, validAfter: 0 }),
    checkoutProfile: async () => ({}),
    saveCheckoutDetails: async uid => { saved.push(uid) },
    revokeFirebase: async () => {},
    sessions: {
      issue: async (hash, session) => { sessions.set(hash, session) },
      read: async hash => sessions.get(hash) ?? null,
      remove: async hash => { sessions.delete(hash) },
      revokeAll: async () => {},
    },
  }, {
    authOrigin: origin, secure: true, limitStores: stores.factory,
    captcha: { siteKey: 'fixture', verify: async (token, action) => token === 'fixture-' + action },
  })
  const catalog = catalogDatabase(':memory:')
  const erasures = customerErasureRoutes(database, database, database, identity.adminOnly, stores.factory)
  const admin = postgresAdminRoutes(database, catalog.specialOffers(), identity.adminOnly, { save: async () => 'fixture' },
    { lookup: async () => undefined }, { catalogSource: 'postgres', checkoutMode: 'razorpay_test' }, erasures)
  const orders = customerOrderRoutes(database, identity.customerOnly, Date.now, true, undefined, false, false,
    stores.factory('sks:rate:coupons:'), false)
  const payments = commercePaymentRoutes(database, identity.customerOnly,
    { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret: randomUUID(), mode: 'test' },
    async () => { throw new Error('No payment provider in this test.') }, Date.now, identity.adminOnly, false)
  const app = createApp(10_000, catalog, false, undefined, async () => true, identity.router, postgresCatalog(database), orders, payments,
    undefined, false, identity.customerOnly,
    { store: stores.factory('sks:rate:api:'), trustedProxies: [], originLock: lock ? originLock({ secret: lockSecret, edge: 'cloudflare' }, () => {}) : undefined },
    true, { captcha: { siteKey: 'fixture', verify: async (token, action) => token === 'fixture-' + action }, stores: stores.factory },
    { admin, enquiries, origin, receipt: receiptRoutes(database, identity.customerOnly, { byUid: async () => null }, stores.factory) }, announcementStore(database), deliveryZoneStore(database).find,
    undefined, { open: true, closing: false })
  const server = app.listen(0, '127.0.0.1')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); catalog.close() })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const call = (method, path, { headers = {}, body } = {}) => fetch(base + path, {
    method, headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  async function signIn(idToken, intent) {
    const response = await call('POST', '/api/v1/auth/session', { headers: lock ? signed('203.0.113.9') : {},
      body: { idToken, intent, captchaToken: intent === 'admin' ? 'fixture-login' : 'fixture-customer_login' } })
    assert.equal(response.status, 200, idToken)
    const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    return { Cookie: cookie, 'X-CSRF-Token': (await response.json()).data.csrfToken }
  }
  return { app, base, call, signIn, stores, saved, identity, routes: writeRoutes(app.router) }
}
const signed = address => ({ 'X-SKS-Origin-Lock': lockSecret, 'CF-Connecting-IP': address })


// Every write route the production app serves, with its guard, rate limits and JSON body limit in KB (0: no body).
// An oversized body gets 413, or 400 where the route's contract answers every body error that way (tooLarge).
// The test fails when a route appears that is not listed here, so a new form can't ship without these protections.
const admin = body => ({ kind: 'admin', limits: body > 64 ? ['admin-writes', 'admin-uploads'] : ['admin-writes'], body })
const customer = body => ({ kind: 'customer', limits: ['customer-writes'], body })
const upload = 27 * 1024
export const inventory = {
  'POST /api/v1/auth/session': { kind: 'public', limits: ['sign-in'], body: 16 },
  'POST /api/v1/auth/logout': { kind: 'public', limits: ['logout'], body: 0 },
  'POST /api/v1/auth/session/revoke': { kind: 'session', limits: ['session-revoke'], body: 0 },
  'PUT /api/v1/auth/checkout-profile': customer(4),
  'POST /api/v1/inquiries': { kind: 'enquiry', limits: ['inquiries', 'inquiry-email', 'inquiry-phone'], body: 8 },
  // The forms' WhatsApp code: the form guard, then 409 while WhatsApp is off; on, the security check and the shared code limit.
  'POST /api/v1/inquiries/whatsapp/start': { kind: 'enquiry-code', limits: ['whatsapp-code'], body: 1 },
  'POST /api/v1/inquiries/whatsapp/known': { kind: 'enquiry-code', limits: ['whatsapp-known'], body: 1 },
  'POST /api/v1/inquiries/whatsapp/check': { kind: 'enquiry-code', limits: ['whatsapp-code-check'], body: 1 },
  // Counted per visitor before the sign-in, so nobody can try ids without end.
  'POST /api/v1/receipt/confirm': { ...customer(1), limits: ['receipt', 'customer-writes'], first: 'receipt', tooLarge: 404 },
  'POST /api/v1/receipt/verify': { ...customer(1), limits: ['receipt', 'customer-writes'], first: 'receipt', tooLarge: 404 },
  'POST /api/v1/orders': { kind: 'customer', limits: ['customer-writes', 'coupons'], body: 8 },
  'POST /api/v1/orders/:id/cancel': customer(0),
  'POST /api/v1/payments/attempts': customer(4),
  'POST /api/v1/payments/verify': customer(4),
  'POST /api/v1/payments/check': customer(4),
  // Signature-only: Razorpay's retries must never meet a route limit (the global /api limit still applies).
  'POST /api/v1/webhooks/razorpay': { kind: 'webhook', limits: [], body: 64 },
  'DELETE /api/v1/admin/categories/:slug': admin(0),
  'DELETE /api/v1/admin/categories/:slug/image': admin(0),
  'DELETE /api/v1/admin/coupons/:code': admin(0),
  'DELETE /api/v1/admin/coupons/:code/payouts/:id': admin(0),
  'DELETE /api/v1/admin/inquiries': admin(0),
  'DELETE /api/v1/admin/inquiries/:id': admin(0),
  'DELETE /api/v1/admin/inventory/:id': admin(0),
  'DELETE /api/v1/admin/offers/:id': admin(0),
  'DELETE /api/v1/admin/orders': admin(0),
  'DELETE /api/v1/admin/orders/:id': admin(0),
  'DELETE /api/v1/admin/products/:id': admin(0),
  'PATCH /api/v1/admin/administrators/account/:id': admin(1),
  'PATCH /api/v1/admin/administrators/invitation/:id': admin(1),
  'PATCH /api/v1/admin/categories/:slug': admin(1),
  'PATCH /api/v1/admin/coupons/:code': admin(2),
  'PATCH /api/v1/admin/delivery-zones/:id': admin(1),
  'PATCH /api/v1/admin/inquiries/:id': admin(8),
  'PATCH /api/v1/admin/offers/:id': admin(upload),
  'PATCH /api/v1/admin/orders/:id': admin(4),
  'PATCH /api/v1/admin/products/:id': admin(upload),
  'PATCH /api/v1/admin/variants/:id/out-of-stock': admin(1),
  'PATCH /api/v1/admin/products/:id/stock-left': admin(1),
  'POST /api/v1/admin/administrators': admin(1),
  'POST /api/v1/admin/categories': admin(1),
  'POST /api/v1/admin/coupons': admin(2),
  'POST /api/v1/admin/coupons/:code/payouts': admin(2),
  'POST /api/v1/admin/coupons/:code/messages': admin(2),
  'POST /api/v1/admin/customer-erasures': { ...admin(4), limits: ['admin-writes', 'erasure-writes'], tooLarge: 400 },
  'POST /api/v1/admin/customer-erasures/:id/retry': { ...admin(1), limits: ['admin-writes', 'erasure-writes'], tooLarge: 400 },
  'POST /api/v1/admin/customer-erasures/preview': { ...admin(1), limits: ['admin-writes', 'erasure-reads'], tooLarge: 400 },
  'POST /api/v1/admin/delivery-quotes/:orderId': admin(1),
  'POST /api/v1/admin/delivery-quotes/:orderId/cancel': admin(1),
  'POST /api/v1/admin/delivery-quotes/:orderId/check': admin(0),
  'POST /api/v1/admin/delivery-quotes/:orderId/notify': admin(1),
  'POST /api/v1/admin/inquiries': admin(8),
  'POST /api/v1/admin/inquiries/:id/restore': admin(0),
  'POST /api/v1/admin/offers': admin(upload),
  'POST /api/v1/admin/orders/:id/restore': admin(0),
  'POST /api/v1/admin/orders/:orderId/courier-refunded': admin(1),
  'POST /api/v1/admin/orders/:orderId/dispatch': admin(1),
  'POST /api/v1/admin/orders/:orderId/delivery-code': admin(1),
  'POST /api/v1/admin/orders/:orderId/delivered': admin(1),
  'POST /api/v1/admin/orders/:orderId/whatsapp': admin(1),
  'POST /api/v1/admin/orders/:orderId/emails': admin(1),
  'POST /api/v1/admin/orders/:orderId/delivery-charge': admin(1),
  'POST /api/v1/admin/payment-review/:id/reconcile': admin(0),
  'POST /api/v1/admin/products': admin(upload),
  'POST /api/v1/admin/products/:id/restore': admin(0),
  'POST /api/v1/admin/refunds': admin(4),
  'POST /api/v1/admin/refunds/:id/check': admin(0),
  'PUT /api/v1/admin/announcements': admin(4),
  'PUT /api/v1/admin/categories/:slug/image': admin(3 * 1024),
  'PUT /api/v1/admin/inventory/:id': admin(1),
  'PUT /api/v1/admin/order-alert': admin(1),
}
const concrete = path => path.replace(':slug', 'fixture-slug').replace(':code', 'FIXTURE10').replace(/:(id|orderId)/, randomUUID())
const enquiry = { name: 'Fixture Person', email: 'fixture.person@example.test', subject: 'Order', message: 'Hello from a test.' }
const stubEnquiries = () => ({ create: async () => 'created' })

test('every write route in the production app is listed with its guard, body limit and rate limit', async t => {
  const { routes } = await productionApp(t)
  assert.deepEqual([...routes].sort(), Object.keys(inventory).sort())
  // The guest cart is a local-development route only.
  assert.ok(![...routes].some(entry => entry.includes('/api/v1/cart')))
  for (const [entry, { limits }] of Object.entries(inventory)) {
    assert.ok(limits.length || entry === 'POST /api/v1/webhooks/razorpay', entry + ' has no rate limit')
  }
})

test('every write route refuses missing credentials uncounted, checks origin and CSRF, counts per client and bounds its body', async t => {
  const h = await productionApp(t, { enquiries: stubEnquiries() })
  const names = ['admin-writes', 'admin-uploads', 'customer-writes', 'logout', 'session-revoke', 'inquiries', 'receipt']
  let account = 0
  for (const [entry, spec] of Object.entries(inventory)) {
    const [method, path] = entry.split(' ')
    const url = concrete(path) + (spec.kind === 'session' ? '?intent=customer' : '')
    const routeCounts = () => h.stores.keys.filter(key => key.startsWith('sks:rate:') && !key.startsWith('sks:rate:api:') &&
      !(spec.first && key.startsWith('sks:rate:' + spec.first + ':'))).length
    // No session, another origin: refused before any route limit counts it, except one that comes first on purpose.
    const before = routeCounts()
    const anonymous = await h.call(method, url, { headers: { Origin: 'https://other.invalid' }, body: {} })
    assert.equal(anonymous.status, { admin: 403, customer: 401, webhook: 400 }[spec.kind] ?? 403, entry)
    assert.equal(routeCounts(), before, entry + ' counted a refused request')
    let auth = {}
    if (['admin', 'customer', 'session'].includes(spec.kind)) {
      const intent = spec.kind === 'admin' ? 'admin' : 'customer'
      auth = await h.signIn('fixture-' + (intent === 'admin' ? 'owner' : 'customer') + '-' + ++account, intent)
      for (const headers of [{ ...auth, 'X-CSRF-Token': 'f'.repeat(64) }, { ...auth, Origin: 'https://other.invalid' }]) {
        assert.equal((await h.call(method, url, { headers, body: {} })).status, 403, entry + ' skipped its origin or CSRF check')
      }
      assert.equal(routeCounts(), before, entry + ' counted a request it refused')
    }
    // Accepted by the guards: the route's own limit counts it.
    const accepted = spec.kind === 'enquiry'
      ? await h.call(method, url, { headers: { 'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture-inquiry', 'Idempotency-Key': randomUUID() }, body: enquiry })
      : await h.call(method, url, { headers: auth, body: {} })
    const policy = accepted.headers.get('ratelimit-policy') ?? ''
    const expected = spec.limits.filter(name => names.includes(name) && name !== 'admin-uploads')
    for (const name of expected) assert.match(policy, new RegExp('"' + name + '"'), entry + ' did not count ' + name)
    if (spec.kind === 'webhook') assert.doesNotMatch(policy, new RegExp(names.map(name => '"' + name + '"').join('|')), entry)
    // A body one kilobyte over the route's limit is refused unread.
    if (spec.body) {
      const fresh = spec.kind === 'admin' ? await h.signIn('fixture-owner-' + ++account, 'admin')
        : spec.kind === 'customer' ? await h.signIn('fixture-customer-' + ++account, 'customer') : {}
      const response = await h.call(method, url, { headers: { ...fresh, 'X-Inquiry-Request': '1' },
        body: '{"field":"' + 'a'.repeat((spec.body + 1) * 1024) + '"}' })
      assert.equal(response.status, spec.tooLarge ?? 413, entry + ' read an oversized body')
      if (spec.limits.includes('admin-uploads')) assert.match(response.headers.get('ratelimit-policy') ?? '', /"admin-uploads"/, entry)
    }
  }
})

test('a visitor reads and confirms on the page for codes 30 times per 15 minutes, all together', async t => {
  const h = await productionApp(t, { lock: true })
  const visit = (path, address) => path ? h.call('POST', '/api/v1/receipt' + path, { headers: signed(address), body: {} }) : h.call('GET', '/api/v1/receipt', { headers: signed(address) })
  for (let i = 0; i < 30; i++) assert.equal((await visit(['', '/verify', '/confirm'][i % 3], '198.51.100.30')).status, 401)
  assert.deepEqual([(await visit('', '198.51.100.30')).status, (await visit('/verify', '198.51.100.30')).status, (await visit('/confirm', '198.51.100.30')).status, (await visit('', '198.51.100.31')).status], [429, 429, 429, 401])
})

test('a person with a code needs a Gmail address', async t => {
  const h = await productionApp(t)
  const auth = await h.signIn('fixture-owner-gmail', 'admin')
  const owner = { name: 'Fixture Ravi', phone: '+919000000200', percent: 5 }
  for (const [method, path, rest, addresses] of [
    ['POST', '', { code: 'RAVI5', percentOff: 10 }, [undefined, null, 'fixture', 'fixture@example.test', 'fixture@gmail.com.example.test', '+a@gmail.com']],
    ['PATCH', '/RAVI5', { version: 1 }, ['', 'fixture@example.test']]]) {
    for (const email of addresses) {
      const response = await h.call(method, '/api/v1/admin/coupons' + path, { headers: auth, body: { ...rest, owner: { ...owner, email } } })
      assert.deepEqual([response.status, (await response.json()).error], [400, { code: 'INVALID_INPUT', message: 'Use the person\'s Gmail address (name@gmail.com).' }], method + email)
    }
  }
})

test('an administrator session alone never reads or confirms on the page for codes', async t => {
  const h = await productionApp(t)
  const auth = await h.signIn('fixture-owner-link', 'admin')
  for (const [method, path, body] of [['GET', ''], ['POST', '/verify', {}], ['POST', '/confirm', { id: randomUUID() }]]) {
    const response = await h.call(method, '/api/v1/receipt' + path, { headers: auth, body })
    assert.deepEqual([response.status, (await response.json()).error.code], [401, 'SIGN_IN_REQUIRED'])
  }
})

test('administrators get 120 writes and 20 uploads per 15 minutes each, counted once per request', async t => {
  const h = await productionApp(t)
  const first = await h.signIn('fixture-owner-first', 'admin')
  const write = auth => h.call('POST', '/api/v1/admin/coupons', { headers: auth, body: {} })
  for (let i = 0; i < 120; i++) assert.equal((await write(first)).status, 400)
  const limited = await write(first)
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
  assert.deepEqual((await limited.json()).error, { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' })
  // Reads stay open, and another administrator has their own allowance.
  assert.equal((await h.call('GET', '/api/v1/admin/workspace', { headers: first })).status, 200)
  const second = await h.signIn('fixture-owner-second', 'admin')
  assert.equal((await write(second)).status, 400)
  const picture = () => h.call('PUT', '/api/v1/admin/categories/fixture-slug/image', { headers: second,
    body: { imageData: 'a'.repeat(70 * 1024) } })
  for (let i = 0; i < 20; i++) assert.equal((await picture()).status, 400)
  assert.equal((await picture()).status, 429)
  // Handlers check the administrator again after an upload; that check never counts the request a second time.
  const twice = express()
  twice.post('/twice', h.identity.adminOnly, h.identity.adminOnly, (_req, res) => res.sendStatus(204))
  const server = twice.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const third = await h.signIn('fixture-owner-third', 'admin')
  const counted = () => h.stores.keys.filter(key => key === 'sks:rate:admin-writes:fixture-owner-third').length
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/twice', { method: 'POST',
    headers: { ...third, Origin: origin, 'X-SKS-Auth': '1' } })
  assert.deepEqual([response.status, counted()], [204, 1])
})

test('customers get 30 writes per 15 minutes, sign-out 30 per address and sign-out-everywhere 5 per account', async t => {
  const h = await productionApp(t)
  const customer = await h.signIn('fixture-customer-first', 'customer')
  const save = () => h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: {} })
  for (let i = 0; i < 30; i++) assert.equal((await save()).status, 400)
  const limited = await save()
  assert.deepEqual([limited.status, (await limited.json()).error.code], [429, 'RATE_LIMITED'])
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
  assert.equal((await h.call('GET', '/api/v1/auth/checkout-profile', { headers: customer })).status, 200)
  for (let i = 0; i < 30; i++) assert.equal((await h.call('POST', '/api/v1/auth/logout')).status, 204)
  assert.equal((await h.call('POST', '/api/v1/auth/logout')).status, 429)
  const other = await h.signIn('fixture-customer-second', 'customer')
  const revoke = headers => h.call('POST', '/api/v1/auth/session/revoke?intent=customer', { headers })
  const counted = () => h.stores.keys.filter(key => key.startsWith('sks:rate:session-revoke:')).length
  assert.equal((await revoke({ 'X-CSRF-Token': other['X-CSRF-Token'] })).status, 403)
  assert.equal(counted(), 0)
  for (let i = 0; i < 5; i++) assert.equal((await revoke(other)).status, 204)
  assert.equal((await revoke(other)).status, 429)
  assert.deepEqual([...new Set(h.stores.keys.filter(key => key.startsWith('sks:rate:session-revoke:')))], ['sks:rate:session-revoke:fixture-customer-second'])
})

// The owner's daily caps (20 Dec): 4 queries and 5 order enquiries per IST calendar day, per email and per phone. Bulk and
// festival forms are order enquiries; every other form is a query.
const bulk = topics['bulk-enquiry'].title, festival = topics['festival-preorders'].title, concern = topics.grievance.title
const queryLimit = 'You have sent 4 messages today. Please try again tomorrow, or call the shop on ' + storePhone + '.'
const orderLimit = 'You have sent 5 order enquiries today. Please try again tomorrow, or call the shop on ' + storePhone + '.'
// Answers as the real stores do: the same Idempotency-Key again is a repeat.
const rememberingEnquiries = () => { const seen = new Set(); return { create: async id => seen.has(id) ? 'repeat' : (seen.add(id), 'created') } }
// 20 Dec 2026, 22:30 in India (17:00 UTC): 90 minutes before the IST day ends.
const lateEvening = Date.UTC(2026, 11, 20, 17, 0)

test('one email sends 4 queries and 5 order enquiries per IST day, each group its own count, and only stored sends count', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: lateEvening })
  const h = await productionApp(t, { lock: true, enquiries: rememberingEnquiries() })
  let visitor = 0
  const send = (fields, { captcha = 'fixture-inquiry', key = randomUUID(), from = '198.51.100.' + ++visitor } = {}) =>
    h.call('POST', '/api/v1/inquiries', { headers: { ...signed(from), 'X-Inquiry-Request': '1', 'X-Captcha-Token': captcha,
      'Idempotency-Key': key }, body: { ...enquiry, email: 'fixture.day@example.test', ...fields } })
  const refused = async (fields, message) => {
    const response = await send(fields)
    assert.deepEqual([response.status, (await response.json()).error.message], [429, message], JSON.stringify(fields))
    // Retry-After points at midnight in India, not 24 hours on.
    assert.equal(response.headers.get('retry-after'), String(90 * 60))
  }
  // Failed checks never count, so nobody can use up another person's day.
  for (let i = 0; i < 6; i++) assert.equal((await send({}, { captcha: 'wrong' })).status, 403)
  for (let i = 0; i < 6; i++) assert.equal((await send({ message: '' })).status, 400)
  const first = await send({})
  assert.equal(first.status, 201)
  const policy = first.headers.get('ratelimit-policy')
  for (const window of ['"inquiry-day-queries-email"; q=4; w=93600', '"inquiries"; q=10; w=300']) assert.ok(policy.includes(window), policy)
  assert.ok(!policy.includes('"inquiry-day-queries"'), policy)
  // The same enquiry sent again (its Idempotency-Key) is a repeat, and a repeat does not count.
  const key = randomUUID()
  assert.equal((await send({ subject: concern }, { key })).status, 201)
  assert.equal((await send({ subject: concern }, { key })).status, 200)
  assert.equal((await send({ subject: 'Opening hours' })).status, 201)
  assert.equal((await send({})).status, 201)
  await refused({ subject: concern }, queryLimit)
  // Order enquiries have their own count: five from another mailbox (the hourly 5 per email covers both groups), then refused.
  const orders = { email: 'fixture.orders@example.test' }
  for (let i = 0; i < 5; i++) assert.equal((await send({ ...orders, subject: i % 2 ? bulk : festival })).status, 201)
  await refused({ ...orders, subject: bulk }, orderLimit)
  // One phone with a new email each time: four queries, then refused by the phone's count.
  const phone = { phone: '+919000000003' }
  for (let i = 0; i < 4; i++) assert.equal((await send({ ...phone, email: 'fixture.call' + i + '@example.test' })).status, 201)
  await refused({ ...phone, email: 'fixture.call8@example.test' }, queryLimit)
  // A new day in India opens the email and the phone counts again.
  t.mock.timers.setTime(lateEvening + 91 * 60_000)
  assert.equal((await send({})).status, 201)
  assert.equal((await send({ ...orders, subject: bulk })).status, 201)
  assert.equal((await send({ ...phone, email: 'fixture.call9@example.test' })).status, 201)
  // Not per address: one address sends for five people (one mobile network) and nobody is refused.
  for (let i = 0; i < 5; i++) assert.equal((await send({ email: 'fixture.shared' + i + '@example.test' }, { from: '198.51.100.250' })).status, 201)
  assert.ok(!h.stores.keys.some(key => /fixture|example/i.test(key)))
})

test('the daily caps follow one mailbox however it is spelled and one phone across emails, and no address or number reaches the store', async t => {
  const h = await productionApp(t, { lock: true, enquiries: stubEnquiries() })
  let visitor = 0
  const send = fields => h.call('POST', '/api/v1/inquiries', { headers: { ...signed('198.51.100.' + ++visitor), 'X-Inquiry-Request': '1',
    'X-Captcha-Token': 'fixture-inquiry', 'Idempotency-Key': randomUUID() }, body: { ...enquiry, ...fields } })
  const refused = async (fields, message) => {
    const response = await send(fields)
    assert.deepEqual([response.status, (await response.json()).error.message], [429, message], JSON.stringify(fields))
  }
  // One mailbox however it is spelled: four queries, then refused.
  for (const email of ['fixture.person@gmail.com', 'Fixture.Person@Gmail.com', 'fixtureperson+shop@gmail.com', ' FIXTUREPERSON@gmail.com ']) {
    assert.equal((await send({ email })).status, 201, email)
  }
  await refused({ email: 'f.i.x.t.u.r.e.person@gmail.com' }, queryLimit)
  // Another mailbox's order enquiries: five, then refused.
  for (let i = 0; i < 5; i++) assert.equal((await send({ email: 'fixture.bulk@example.test', subject: i % 2 ? festival : bulk })).status, 201)
  await refused({ email: 'fixture.bulk@example.test', subject: bulk }, orderLimit)
  // One phone with a new email each time: four queries, then refused; another phone's five order enquiries, then refused.
  for (let i = 0; i < 4; i++) assert.equal((await send({ email: 'fixture.phone' + i + '@example.test', phone: '+919000000001' })).status, 201)
  await refused({ email: 'fixture.phone9@example.test', phone: '+919000000001', subject: concern }, queryLimit)
  for (let i = 0; i < 5; i++) {
    assert.equal((await send({ email: 'fixture.order' + i + '@example.test', phone: '+919000000002', subject: bulk })).status, 201)
  }
  await refused({ email: 'fixture.order9@example.test', phone: '+919000000002', subject: festival }, orderLimit)
  for (const prefix of ['inquiry-day-queries-email', 'inquiry-day-queries-phone', 'inquiry-day-orders-email', 'inquiry-day-orders-phone']) {
    assert.ok(h.stores.keys.some(key => key.startsWith('sks:rate:' + prefix + ':')), prefix)
  }
  assert.ok(!h.stores.keys.some(key => /person|gmail|example|9000000001|9000000002/i.test(key)), h.stores.keys.join(' '))
})

test('every enquiry form needs the security check, and a failing daily-cap store refuses the send', async t => {
  const stored = []
  const h = await productionApp(t, { enquiries: { create: async id => { stored.push(id); return 'created' } } })
  for (const subject of ['Order', concern, bulk, festival]) {
    const response = await h.call('POST', '/api/v1/inquiries', { headers: { 'X-Inquiry-Request': '1', 'Idempotency-Key': randomUUID() },
      body: { ...enquiry, subject } })
    assert.deepEqual([response.status, (await response.json()).error.code], [403, 'CAPTCHA_REQUIRED'], subject)
  }
  assert.deepEqual(stored, [])
  const down = await productionApp(t, { failing: 'sks:rate:inquiry-day-orders-email:',
    enquiries: { create: async id => { stored.push(id); return 'created' } } })
  const response = await down.call('POST', '/api/v1/inquiries', { headers: { 'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture-inquiry',
    'Idempotency-Key': randomUUID() }, body: { ...enquiry, subject: bulk } })
  assert.deepEqual([response.status, (await response.json()).error.code], [503, 'DEPENDENCY_UNAVAILABLE'])
  assert.deepEqual(stored, [])
})

test('behind the edge every limit counts the verified visitor, never the tunnel or a forged header', async t => {
  const h = await productionApp(t, { lock: true, enquiries: stubEnquiries() })
  const send = headers => h.call('POST', '/api/v1/inquiries', { headers: { 'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture-inquiry',
    'Idempotency-Key': randomUUID(), ...headers }, body: enquiry })
  assert.equal((await send(signed('198.51.100.7'))).status, 201)
  assert.equal((await send(signed('198.51.100.8'))).status, 201)
  assert.equal((await h.call('POST', '/api/v1/auth/logout', { headers: signed('198.51.100.7') })).status, 204)
  await h.signIn('fixture-customer-edge', 'customer')
  const before = h.stores.keys.length
  // Unsigned, even with client headers: refused before any limit counts.
  const forged = await send({ 'CF-Connecting-IP': '198.51.100.9', 'X-Forwarded-For': '198.51.100.9' })
  assert.deepEqual([forged.status, (await forged.json()).error.code], [403, 'ORIGIN_LOCKED'])
  assert.equal(h.stores.keys.length, before)
  const missing = await send({ 'X-SKS-Origin-Lock': lockSecret })
  assert.deepEqual([missing.status, (await missing.json()).error.code], [400, 'INVALID_CLIENT_ADDRESS'])
  assert.equal(h.stores.keys.length, before)
  // A signed request's forwarding header changes nothing: the edge's own client address is the key.
  assert.equal((await send({ ...signed('198.51.100.7'), 'X-Forwarded-For': '192.0.2.66' })).status, 201)
  const keys = h.stores.keys
  for (const key of ['sks:rate:inquiries:198.51.100.7', 'sks:rate:inquiries:198.51.100.8', 'sks:rate:api:198.51.100.7',
    'sks:rate:logout:198.51.100.7', 'sign-in:203.0.113.9']) assert.ok(keys.includes(key), key)
  assert.equal(keys.filter(key => key === 'sks:rate:inquiries:198.51.100.7').length, 2)
  assert.ok(!keys.some(key => /127\.0\.0\.1|::1|192\.0\.2\.66|198\.51\.100\.9/.test(key)), keys.join(' '))
})

test('a write limit whose store fails refuses the write with 503', async t => {
  const h = await productionApp(t, { failing: 'sks:rate:customer-writes:' })
  const customer = await h.signIn('fixture-customer-store', 'customer')
  const response = await h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: {} })
  assert.deepEqual([response.status, (await response.json()).error.code], [503, 'DEPENDENCY_UNAVAILABLE'])
  assert.deepEqual(h.saved, [])
})

test('every limiter has its own prefix, and no limit key is read from a request header', async t => {
  const h = await productionApp(t)
  assert.equal(new Set(h.stores.prefixes).size, h.stores.prefixes.length, h.stores.prefixes.join(' '))
  for (const prefix of h.stores.prefixes) assert.match(prefix, /^sks:rate:[a-z-]+:$/)
  const sources = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? entry.name === 'generated' ? [] : sources(dir + '/' + entry.name) : entry.name.endsWith('.ts') ? [dir + '/' + entry.name] : [])
  const lines = sources(fileURLToPath(new URL('.', import.meta.url))).flatMap(file => readFileSync(file, 'utf8').split('\n')
    .filter(line => /keyGenerator|\bkey: \(/.test(line)).map(line => [file, line]))
  assert.ok(lines.length >= 5)
  for (const [file, line] of lines) assert.doesNotMatch(line, /headers|\.get\(|header\(/, file)
})

test('prices, totals, status and the order owner come from the server: a client that sends them is refused', async t => {
  const h = await productionApp(t)
  const customer = await h.signIn('fixture-customer-prices', 'customer')
  const address = { recipient: 'Fixture Person', contact: '+919000000001', street: '1 Test Street', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' }
  const order = { address, date: '2027-01-05', slotId: 'morning', items: [{ sku: 'KS-1-500g', quantity: 1 }] }
  // The order alone passes the schema (it then reaches the database, which this test has none of).
  const place = body => h.call('POST', '/api/v1/orders', { headers: { ...customer, 'Idempotency-Key': randomUUID() }, body })
  assert.notEqual((await place(order)).status, 400)
  for (const extra of [{ total: 1 }, { deliveryFee: 0 }, { status: 'PAID' }, { customerUid: 'fixture-customer-other' }, { items: [{ sku: 'KS-1-500g', quantity: 1, price: 1 }] }]) {
    const response = await place({ ...order, ...extra })
    assert.deepEqual([response.status, (await response.json()).error.code], [400, 'INVALID_INPUT'], JSON.stringify(extra))
  }
  const profile = { name: 'Fixture Person', email: 'fixture.person@example.test', contact: '9000000001', street: '1 Test Street', city: 'Chennai', state: 'Tamil Nadu', pin: '600001' }
  const response = await h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: { ...profile, uid: 'fixture-customer-other' } })
  assert.equal(response.status, 400)
  assert.deepEqual(h.saved, [])
  assert.equal((await h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: profile })).status, 204)
  assert.deepEqual(h.saved, ['fixture-customer-prices'])
  // The address label: one of four chips, or none; any other value is refused before anything is saved.
  for (const label of ['Home', 'Friends', 'Work', 'Other', null]) {
    assert.equal((await h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: { ...profile, label } })).status, 204, String(label))
  }
  for (const label of ['home', 'Office', '', 1]) {
    assert.equal((await h.call('PUT', '/api/v1/auth/checkout-profile', { headers: customer, body: { ...profile, label } })).status, 400, String(label))
  }
  assert.equal(h.saved.length, 6)
  const attempt = body => h.call('POST', '/api/v1/payments/attempts', { headers: customer, body })
  assert.notEqual((await attempt({ orderId: randomUUID() })).status, 400)
  for (const body of [{ orderId: randomUUID(), amount: 1 }, { orderId: randomUUID(), currency: 'USD' }]) assert.equal((await attempt(body)).status, 400)
})

// Cloudflare puts its own page over a 502 or 504 from the server, so the shop's pages could never read the reason.
test('no answer of ours uses 502 or 504', () => {
  const files = readdirSync('server', { recursive: true }).map(String).filter(file => file.endsWith('.ts') && !/^(dist|generated)\b/.test(file))
  assert.ok(files.length > 20)
  for (const file of files) assert.doesNotMatch(readFileSync('server/' + file, 'utf8').replace(/\/\/.*$/gm, ''), /\b50[24]\b/, file)
})
