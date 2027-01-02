import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import express, { Router } from 'express'
import { TimeoutError } from 'redis'
import { adminManagement } from './dist/server/adminSession.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { readEnvironment } from './dist/server/config/environment.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { commercePaymentRoutes } from './dist/server/infrastructure/commercePayments.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { originLock } from './dist/server/security/originLock.js'
import { canonicalGmail, normaliseAdminEmail } from './dist/server/infrastructure/superAdminManagement.js'
import { turnstile } from './dist/server/security/turnstile.js'
import { isDependencyUnavailable } from './dist/server/infrastructure/dependencyUnavailable.js'
import { diagnosticErrorCode } from './dist/server/security/authDiagnostics.js'
import { spawnSync } from 'node:child_process'
import { createCommercePaymentService } from './dist/server/infrastructure/commercePayments.js'
import { commerceRefundRoutes } from './dist/server/infrastructure/commerceRefunds.js'
import { deliveryQuoteService } from './dist/server/infrastructure/deliveryQuoteService.js'

test('database errors that end before COMMIT get a 503 retry and a log-safe code', () => {
  const coded = (code, originalCode) => Object.assign(new Error('fixture'), { code },
    originalCode && { meta: { driverAdapterError: { cause: { originalCode } } } })
  // The shapes Prisma 7.10.1 gives an expired transaction, one that never started, and one used after its COMMIT.
  const transaction = (message, meta) => Object.assign(new Error('Transaction API error: ' + message), { code: 'P2028', meta })
  for (const [error, logged] of [
    [transaction('A query cannot be executed on an expired transaction.', { timeout: 5000, timeTaken: 5004 }), 'P2028'],
    [transaction('Unable to start a transaction in the given time.', {}), 'P2028'],
    [coded('P2034'), 'P2034'], [coded('P2010', '57014'), 'PG_57014'],
    [coded('P2010', '55P03'), 'PG_55P03'], [coded('P2010', '40P01'), 'PG_40P01'],
    [new Error('timeout exceeded when trying to connect'), 'PG_POOL_TIMEOUT'],
    [new Error('Connection terminated due to connection timeout'), 'PG_CONNECT_TIMEOUT'],
  ]) {
    assert.equal(isDependencyUnavailable(error), true, logged)
    assert.equal(diagnosticErrorCode(error), logged)
  }
  // A constraint violation is not transient, and a client read timeout or a closed transaction can follow a COMMIT
  // the server applied (BZ-1).
  for (const error of [coded('P2010', '23505'), new Error('Query read timeout'),
    transaction('Transaction already closed: A query cannot be executed on a committed transaction.', { modelName: 'Customer' })]) {
    assert.equal(isDependencyUnavailable(error), false)
  }
})

test('foundation mode requires both service URLs and redacts invalid input', () => {
  assert.equal(readEnvironment({}).APP_MODE, 'preview')
  assert.equal(readEnvironment({}).PORT, 3001)
  assert.throws(() => readEnvironment({ APP_MODE: 'foundation' }), /DATABASE_URL, REDIS_URL/)
  assert.throws(() => readEnvironment({ PORT: '65536' }), /PORT/)
  assert.throws(() => readEnvironment({ NODE_ENV: 'production' }), /APP_MODE/)
  assert.throws(() => readEnvironment({ DATABASE_URL: 'invalid-password-value' }), { message: 'Invalid server configuration: DATABASE_URL' })
  assert.equal(readEnvironment({
    APP_MODE: 'foundation', DATABASE_URL: 'postgresql://localhost/sks', REDIS_URL: 'redis://localhost', PORT: '3002',
  }).PORT, 3002)
})

test('Gmail respellings share one mailbox and other domains never match it', () => {
  assert.equal(canonicalGmail('Fixture.New+alias@gmail.com'), canonicalGmail('fixturenew@gmail.com'))
  assert.notEqual(canonicalGmail('fixture.new@example.test'), canonicalGmail('fixturenew@gmail.com'))
  assert.equal(normaliseAdminEmail(' Fixture.New@Gmail.com '), 'fixture.new@gmail.com')
  assert.equal(normaliseAdminEmail('+fixture@gmail.com'), undefined)
})

test('production Firebase sign-in requires both CAPTCHA keys', () => {
  const production = {
    NODE_ENV: 'production', APP_MODE: 'foundation', DATABASE_URL: 'postgresql://localhost/sks',
    REDIS_URL: 'redis://localhost', FIREBASE_PROJECT_ID: 'fixture', SUPER_ADMIN_UID: 'owner',
    AUTH_ORIGIN: 'https://store.example.invalid', ORIGIN_LOCK_EDGE: 'vercel', ORIGIN_LOCK_SECRET: 'E1' + 'f'.repeat(38),
  }
  assert.throws(() => readEnvironment(production), /TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY/)
  assert.equal(readEnvironment({ ...production, TURNSTILE_SITE_KEY: 'fixture-site', TURNSTILE_SECRET_KEY: 'fixture-secret' }).TURNSTILE_SITE_KEY, 'fixture-site')
})

test('production never starts without the form CAPTCHA, even with sign-in off', () => {
  // Without these the enquiry forms would take sends unchecked.
  const production = { NODE_ENV: 'production', APP_MODE: 'foundation', DATABASE_URL: 'postgresql://localhost/sks', REDIS_URL: 'redis://localhost',
    ORIGIN_LOCK_EDGE: 'vercel', ORIGIN_LOCK_SECRET: 'E1' + 'f'.repeat(38) }
  assert.throws(() => readEnvironment(production), /TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY, AUTH_ORIGIN/)
  assert.throws(() => readEnvironment({ ...production, TURNSTILE_SITE_KEY: 'fixture-site', TURNSTILE_SECRET_KEY: 'fixture-secret' }), /AUTH_ORIGIN/)
  // Development keeps starting without them.
  assert.equal(readEnvironment({ ...production, NODE_ENV: 'development' }).TURNSTILE_SITE_KEY, undefined)
})

test('every sign-in passes the CAPTCHA, and verified Google administrators need nothing more', async t => {
  const origin = 'https://store.example.invalid'
  let captchaRequests = 0
  const captcha = turnstile('fixture-site', 'fixture-secret', new URL(origin).hostname, async (url, init) => {
    captchaRequests++
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(init.body.get('secret'), 'fixture-secret')
    const token = init.body.get('response')
    if (token === 'outage') return new Response(null, { status: 503 })
    if (token === 'duplicate') return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] })
    return Response.json({ success: true,
      hostname: ['wrong-host', 'customer-wrong-host'].includes(token) ? 'wrong.example.invalid' : 'store.example.invalid',
      action: { 'wrong-action': 'other', 'customer-valid': 'customer_login', 'customer-wrong-host': 'customer_login', 'inquiry-valid': 'inquiry' }[token] ?? 'login',
    })
  })
  const { router } = identityRoutes({
    allowSignIn: async () => true,
    recordFailedSignIn: async () => {},
    verify: async token => ({ uid: token, provider: 'google.com', emailVerified: true,
      authTime: Math.floor(Date.now() / 1000), mfa: false }),
    activeAdmin: async uid => uid === 'fixture-admin-identity',
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    sessions: { issue: async () => {} },
  }, { authOrigin: origin, secure: true, captcha })
  const server = createApp(undefined, undefined, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth'
  const settings = await fetch(base + '/captcha')
  // Only the public site key: Vercel's CDN may keep it, so the sign-in box draws while Render wakes. Browsers never keep it.
  const cdn = 'public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400'
  assert.deepEqual([settings.headers.get('cache-control'), settings.headers.get('cdn-cache-control'), settings.headers.get('set-cookie')],
    ['no-store', cdn, null])
  assert.deepEqual(await settings.json(), { data: { siteKey: 'fixture-site' } })
  const login = (intent, captchaToken, idToken = 'fixture-admin-identity') => fetch(base + '/session', {
    method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, intent, captchaToken }),
  })
  for (const token of [undefined, 'duplicate', 'wrong-host', 'wrong-action']) {
    assert.equal((await login('admin', token)).status, 403)
  }
  assert.equal((await login('admin', 'outage')).status, 503)
  const denied = await login('admin', 'valid', 'fixture-customer-identity')
  assert.equal(denied.status, 403)
  assert.equal(denied.headers.get('set-cookie'), null)
  // Customer and auto sign-ins pass the same check as admin, with no cookie until it passes.
  for (const intent of ['customer', 'auto']) {
    // 'valid' and 'inquiry-valid' were solved for the admin and enquiry forms, not the customer one.
    for (const token of [undefined, 'duplicate', 'wrong-host', 'customer-wrong-host', 'wrong-action', 'valid', 'inquiry-valid']) {
      const refused = await login(intent, token, 'fixture-customer-identity')
      assert.equal(refused.status, 403, intent + ' ' + token)
      assert.equal((await refused.json()).error.code, 'CAPTCHA_REQUIRED')
      assert.equal(refused.headers.get('set-cookie'), null)
    }
    const outage = await login(intent, 'outage', 'fixture-customer-identity')
    assert.deepEqual([outage.status, (await outage.json()).error.code], [503, 'CAPTCHA_UNAVAILABLE'])
    const prior = captchaRequests
    const response = await login(intent, 'customer-valid', 'fixture-customer-identity')
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.role, 'customer')
    assert.equal(captchaRequests, prior + 1)
  }
  assert.equal((await login('admin', 'customer-valid')).status, 403)
  const response = await login('admin', 'valid')
  assert.equal(response.status, 200)
  assert.equal((await response.json()).data.role, 'superAdmin')
  // A cached copy must never carry a cookie: even for a signed-in admin, the settings leave the session alone.
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  assert.ok(cookie)
  const signedIn = await fetch(base + '/captcha', { headers: { Cookie: cookie } })
  assert.deepEqual([signedIn.status, signedIn.headers.get('cdn-cache-control'), signedIn.headers.get('set-cookie')], [200, cdn, null])
})

test('refused CAPTCHAs never lock an address out, while refused identities still do', async t => {
  const origin = 'https://store.example.invalid'
  const failures = new Map()
  const { router } = identityRoutes({
    allowSignIn: async network => (failures.get(network) ?? 0) < 10,
    recordFailedSignIn: async network => { failures.set(network, (failures.get(network) ?? 0) + 1) },
    verify: async token => token === 'fixture-valid-identity'
      ? { uid: 'fixture-customer', provider: 'google.com', emailVerified: true, authTime: Math.floor(Date.now() / 1000), mfa: false } : null,
    activeAdmin: async () => false,
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    sessions: { issue: async () => {} },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-captcha' } })
  const server = createApp(undefined, undefined, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const signIn = async (idToken, intent, captchaToken) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/session', {
      method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, intent, captchaToken }),
    })
    return [response.status, (await response.json()).error?.code]
  }
  // Missing and stale tokens from one shared address, on both forms: refused, never counted.
  for (let i = 0; i < 11; i++) {
    const [idToken, intent, captchaToken] = [['fixture-valid-identity', 'customer'], ['fixture-valid-identity', 'admin', 'stale'],
      ['fixture-rejected-identity', 'auto', 'stale']][i % 3]
    assert.deepEqual(await signIn(idToken, intent, captchaToken), [403, 'CAPTCHA_REQUIRED'])
  }
  assert.equal(failures.size, 0)
  assert.deepEqual(await signIn('fixture-valid-identity', 'customer', 'fixture-captcha'), [200, undefined])
  // A bad sign-in token behind a passed check still counts, up to the limit.
  for (let i = 0; i < 10; i++) assert.deepEqual(await signIn('fixture-rejected-identity', 'customer', 'fixture-captcha'), [401, 'IDENTITY_REJECTED'])
  assert.deepEqual(await signIn('fixture-valid-identity', 'customer', 'fixture-captcha'), [429, 'RATE_LIMITED'])
})

test('email and password customers sign in with the CAPTCHA and never gain admin rights', async t => {
  const origin = 'https://store.example.invalid'
  const accounts = {
    'fixture-password-verified': { uid: 'fixture-email-customer', provider: 'password', emailVerified: true },
    'fixture-password-unverified': { uid: 'fixture-email-new', provider: 'password', emailVerified: false },
  }
  const failed = []
  const { router } = identityRoutes({
    allowSignIn: async () => true,
    recordFailedSignIn: async network => { failed.push(network) },
    verify: async token => accounts[token] ? { ...accounts[token], authTime: Math.floor(Date.now() / 1000), mfa: false } : null,
    activeAdmin: async () => { throw new Error('a password account is never looked up as an administrator') },
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    sessions: { issue: async () => {} },
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-captcha' } })
  const server = createApp(undefined, undefined, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const login = async (idToken, intent, captchaToken) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/session', {
      method: 'POST', headers: { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken, intent, captchaToken }),
    })
    const body = await response.json()
    return [response.status, body.data?.role ?? body.error.code, response.headers.get('set-cookie') !== null]
  }
  assert.deepEqual(await login('fixture-password-verified', 'customer'), [403, 'CAPTCHA_REQUIRED', false])
  assert.deepEqual(await login('fixture-password-verified', 'customer', 'fixture-captcha'), [200, 'customer', true])
  assert.deepEqual(await login('fixture-password-verified', 'auto', 'fixture-captcha'), [200, 'customer', true])
  assert.deepEqual(await login('fixture-password-unverified', 'customer', 'fixture-captcha'), [401, 'IDENTITY_REJECTED', false])
  assert.deepEqual(await login('fixture-password-verified', 'admin', 'fixture-captcha'), [403, 'ADMIN_ACCESS_DENIED', false])
  // Only refusals after a passed check count toward the network's sign-in limit; the CAPTCHA refusal and successes do not.
  assert.equal(failed.length, 2)
})

test('foundation readiness fails closed and the preview admin and payments stay unmounted', async t => {
  const catalog = catalogDatabase(':memory:')
  let dependencyAvailable = false
  const server = createApp(undefined, catalog, true, undefined, async () => dependencyAvailable).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    catalog.close()
  })
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  assert.equal((await fetch(origin + '/health/live')).status, 200)
  const failed = await fetch(origin + '/health/ready')
  assert.equal(failed.status, 503)
  assert.equal(failed.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await failed.json(), { status: 'unavailable' })
  dependencyAvailable = true
  assert.equal((await fetch(origin + '/health/ready')).status, 200)
  assert.equal((await fetch(origin + '/api/v1/admin/session/status')).status, 404)
  assert.equal((await fetch(origin + '/api/v1/payments/test/status')).status, 404)
  // The delivery-quote routes and webhook mount only with the test payments (§13): 404 here, before any guard.
  const order = '00000000-0000-4000-8000-000000000001'
  for (const [method, path] of [['GET', '/admin/delivery-quotes'], ['POST', '/admin/delivery-quotes/' + order],
    ['POST', '/admin/delivery-quotes/' + order + '/notify'], ['POST', '/admin/delivery-quotes/' + order + '/check'],
    ['POST', '/admin/delivery-quotes/' + order + '/cancel'], ['POST', '/admin/orders/' + order + '/dispatch'],
    ['POST', '/orders/' + order + '/cancel'], ['POST', '/webhooks/razorpay'], ['GET', '/admin/payment-review']]) {
    assert.equal((await fetch(origin + '/api/v1' + path, { method })).status, 404, method + ' ' + path)
  }
  assert.equal((await fetch(origin + '/api/v1/products')).status, 200)
})

// The delivery-quote routes and their 5-minute sweep exist only with the test payments (index.ts), which need the local order pilot.
test('test payments, and with them the delivery-quote routes and sweep, need ORDER_TEST_DATA', () => {
  const local = { APP_MODE: 'foundation', CATALOG_SOURCE: 'postgres', DATABASE_URL: 'postgresql://localhost/sks', REDIS_URL: 'redis://localhost',
    FIREBASE_PROJECT_ID: 'fixture-project', SUPER_ADMIN_UID: 'fixture-owner', AUTH_ORIGIN: 'http://127.0.0.1:5173', PAYMENT_TEST_DATA: '1',
    RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture-secret' }
  assert.equal(readEnvironment({ ...local, ORDER_TEST_DATA: '1' }).PAYMENT_TEST_DATA, '1')
  assert.throws(() => readEnvironment(local), /PAYMENT_TEST_DATA/)
  assert.throws(() => readEnvironment({ ...local, ORDER_TEST_DATA: '0' }), /PAYMENT_TEST_DATA/)
})

// docs/delivery-quotes-spec.md §14 Ownership: the new admin writes sit behind the real session guard.
test('the delivery-quote admin writes refuse a foreign origin, a missing X-SKS-Auth and a bad CSRF token before any read', async t => {
  const sessions = new Map()
  const signedAt = Math.floor(Date.now() / 1000)
  const services = {
    verify: async token => token === 'fixture-owner-token-valid'
      ? { uid: 'owner', provider: 'google.com', emailVerified: true, authTime: signedAt, mfa: true } : null,
    account: async () => ({ disabled: false, validAfter: 0 }),
    activeAdmin: async uid => uid === 'owner',
    activeCustomer: async () => true, registerCustomer: async () => true, recordAdminLogin: async () => {}, revokeFirebase: async () => {},
    allowSignIn: async () => true, recordFailedSignIn: async () => {}, checkoutProfile: async () => ({}), saveCheckoutDetails: async () => {},
    sessions: { issue: async (digest, session) => { sessions.set(digest, session) }, read: async digest => sessions.get(digest) ?? null,
      remove: async digest => { sessions.delete(digest) }, revokeAll: async () => { sessions.clear() } },
  }
  const origin = 'https://store.example.invalid'
  const { router, customerOnly, adminOnly } = identityRoutes(services, { authOrigin: origin, secure: true, requireMfa: true,
    captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-captcha' } }, () => {})
  // Any database or Razorpay use fails the test: the guard must answer first.
  const touched = []
  const db = new Proxy({}, { get: (_target, key) => { touched.push(String(key)); throw new Error('database read') } })
  const payments = commercePaymentRoutes(db, customerOnly, { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret: randomUUID() },
    async () => { touched.push('razorpay'); throw new Error('Razorpay called') }, Date.now, adminOnly)
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, router, undefined, undefined, payments).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    catalog.close()
  })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const headers = { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' }
  const signedIn = await fetch(api + '/auth/session', { method: 'POST', headers,
    body: JSON.stringify({ idToken: 'fixture-owner-token-valid', intent: 'admin', captchaToken: 'fixture-captcha' }) })
  assert.equal(signedIn.status, 200)
  const session = { ...headers, Cookie: signedIn.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await signedIn.json()).data.csrfToken }
  const order = '00000000-0000-4000-8000-000000000001'
  for (const path of ['/delivery-quotes/' + order, '/delivery-quotes/' + order + '/notify', '/delivery-quotes/' + order + '/check',
    '/delivery-quotes/' + order + '/cancel', '/orders/' + order + '/dispatch']) {
    const { 'X-SKS-Auth': _, ...withoutAuth } = session
    for (const [label, sent] of [['foreign origin', { ...session, Origin: 'https://foreign.invalid' }], ['no X-SKS-Auth', withoutAuth],
      ['bad CSRF token', { ...session, 'X-CSRF-Token': '0'.repeat(64) }], ['no CSRF token', { ...session, 'X-CSRF-Token': undefined }]]) {
      const response = await fetch(api + '/admin' + path, { method: 'POST', body: '{}',
        headers: Object.fromEntries(Object.entries({ ...sent, 'Idempotency-Key': randomUUID() }).filter(([, value]) => value !== undefined)) })
      assert.equal(response.status, 403, label + ' ' + path)
    }
  }
  assert.deepEqual(touched, [])
  // The same session with all three passes the guard: a malformed order ID then gets the route's own 400, still before any read.
  assert.equal((await fetch(api + '/admin/delivery-quotes/not-an-order/check', { method: 'POST', headers: session })).status, 400)
  assert.deepEqual(touched, [])
})

test('Firebase session boundary checks origins, account status, verified Google admin identity and revocation', async t => {
  const byDigest = new Map()
  const sessionReads = []
  const disabled = new Set()
  const revoked = new Set()
  const now = Math.floor(Date.now() / 1000)
  const claims = (uid, overrides = {}) => ({ uid, provider: 'google.com', emailVerified: true, authTime: now, mfa: true, ...overrides })
  const tokens = {
    'fixture-owner-token-valid': claims('owner', { picture: 'https://lh3.googleusercontent.com/test-avatar' }),
    'fixture-customer-token-ok': claims('customer', { picture: 'https://lh3.googleusercontent.com/customer-avatar' }),
    'fixture-admin-token-unmfa': claims('owner', { mfa: false }),
    'fixture-admin-token-stale': claims('owner', { authTime: now - 301 }),
    'fixture-password-token-ok': claims('owner', { provider: 'password' }),
    'fixture-phone-token-ok': claims('owner', { provider: 'phone', emailVerified: false, phone: '+16505550123' }),
    'fixture-anonymous-token': claims('customer', { provider: 'anonymous', emailVerified: false }),
    'fixture-custom-token': claims('customer', { provider: 'custom' }),
    'fixture-token-unverified': claims('customer', { emailVerified: false }),
    // A separate UID, so this sign-in doesn't replace the 'customer' session used later on.
    'fixture-auto-token-ok': claims('auto-customer'),
  }
  const profiles = new Map()
  let adminMapping = 'active'
  const services = {
    checkoutProfile: async uid => profiles.get(uid) ?? {},
    saveCheckoutDetails: async (uid, details) => { profiles.set(uid, details) },
    verify: async token => tokens[token] ?? null,
    account: async uid => ({ disabled: disabled.has(uid), validAfter: revoked.has(uid) ? now + 1 : 0 }),
    activeAdmin: async (uid, onDenied) => {
      if (uid === 'owner' && adminMapping === 'active') return true
      onDenied?.(uid !== 'owner' ? 'admin_uid_mismatch' : adminMapping)
      return false
    },
    activeCustomer: async () => true,
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    revokeFirebase: async uid => { revoked.add(uid) },
    allowSignIn: async () => true,
    recordFailedSignIn: async () => {},
    sessions: {
      // Same rule as the Redis store: one live session per UID and role.
      issue: async (digest, session) => {
        for (const [key, other] of byDigest) if (other.uid === session.uid && other.role === session.role) byDigest.delete(key)
        byDigest.set(digest, session)
      },
      read: async (digest, renewIdle) => {
        sessionReads.push(renewIdle)
        return byDigest.get(digest) ?? null
      },
      remove: async digest => { byDigest.delete(digest) },
      revokeAll: async uid => { for (const [digest, session] of byDigest) if (session.uid === uid) byDigest.delete(digest) },
    },
  }
  const origin = 'https://store.example.invalid'
  const catalog = catalogDatabase(':memory:')
  const adminEvents = []
  const { router, customerOnly, adminOnly } = identityRoutes(
    services, {
      authOrigin: origin, secure: true, requireMfa: true, whatsappOrderMessages: true,
      captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-captcha' },
    },
    (event, requestId, reason) => adminEvents.push({ event, requestId, reason }),
  )
  const orderProbe = Router().post('/', customerOnly, (_req, res) => res.json({ uid: res.locals.customerUid }))
  router.use('/customer-probe', orderProbe)
  const inbox = catalog.inquiries()
  const paymentStore = catalog.testPayments()
  const routes = adminManagement(catalog, 'Super Admin', adminOnly, paymentStore, inbox)
  const history = customerOrderRoutes({ commerceOrder: { findMany: async () => [], findFirst: async () => null } },
    customerOnly, Date.now, false, paymentStore.customerHistory)
  const secret = randomUUID()
  const prior = [process.env.RAZORPAY_KEY_ID, process.env.RAZORPAY_KEY_SECRET]
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture'
  process.env.RAZORPAY_KEY_SECRET = secret
  let amount
  const gateway = async (url, init) => {
    if (url.endsWith('/orders')) {
      const order = JSON.parse(init.body)
      amount = order.amount
      return Response.json({ ...order, id: 'order_fixture' })
    }
    return Response.json({ id: 'pay_fixture', order_id: 'order_fixture', amount, currency: 'INR', status: 'captured' })
  }
  let server
  try {
    server = createApp(undefined, catalog, true, gateway, async () => true, router, undefined, history, undefined,
      { routes, inbox }, false, customerOnly, undefined, false)
      .listen(0, '127.0.0.1')
  } finally {
    for (const [index, key] of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'].entries()) {
      if (prior[index] === undefined) delete process.env[key]
      else process.env[key] = prior[index]
    }
  }
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    catalog.close()
  })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth'
  const headers = { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' }
  const login = (idToken, intent, extra = {}) => fetch(base + '/session', {
    method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ idToken, intent, captchaToken: 'fixture-captcha' }),
  })
  const cookie = response => response.headers.get('set-cookie').split(';')[0]
  const admin = value => fetch(base + '/admin', { headers: { Cookie: value } })
  assert.equal((await login('fixture-owner-token-valid', 'admin', { Origin: 'https://foreign.invalid' })).status, 403)
  assert.equal((await login('fixture-invalid-token-value', 'customer')).status, 401)
  assert.equal((await login('fixture-token-unverified', 'customer')).status, 401)
  const assertAdminDenied = async (token, reason) => {
    const response = await login(token, 'admin')
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('set-cookie'), null)
    const body = await response.json()
    assert.equal(body.error.code, 'ADMIN_ACCESS_DENIED')
    assert.equal(Object.hasOwn(body.error, 'reason'), false)
    assert.deepEqual(adminEvents.at(-1), { event: 'admin_sign_in_denied', requestId: body.requestId, reason })
  }
  await assertAdminDenied('fixture-customer-token-ok', 'admin_uid_mismatch')
  await assertAdminDenied('fixture-admin-token-unmfa', 'mfa_required')
  await assertAdminDenied('fixture-admin-token-stale', 'recent_sign_in_required')
  await assertAdminDenied('fixture-password-token-ok', 'google_identity_required')
  for (const reason of ['administrator_missing', 'administrator_inactive', 'administrator_conflict', 'administrator_revoked']) {
    adminMapping = reason
    await assertAdminDenied('fixture-owner-token-valid', reason)
  }
  adminMapping = 'active'
  const customer = await login('fixture-customer-token-ok', 'customer')
  assert.equal(customer.status, 200)
  const customerCookie = cookie(customer)
  assert.equal((await admin(customerCookie)).status, 403)
  const { data: customerSession } = await customer.json()
  assert.equal(customerSession.photoUrl, 'https://lh3.googleusercontent.com/customer-avatar')
  const order = extra => fetch(base + '/customer-probe', {
    method: 'POST', headers: { ...headers, Cookie: customerCookie, ...extra },
  })
  assert.equal((await order({})).status, 403)
  assert.deepEqual(await (await order({ 'X-CSRF-Token': customerSession.csrfToken, 'X-Order-Test-Actor': 'forged' })).json(), { uid: 'customer' })
  // Customer sign-in takes Google or a verified email and password only.
  for (const token of ['fixture-phone-token-ok', 'fixture-anonymous-token', 'fixture-custom-token']) {
    for (const intent of ['customer', 'auto']) {
      const refused = await login(token, intent)
      assert.deepEqual([refused.status, (await refused.json()).error.code, refused.headers.get('set-cookie')], [401, 'IDENTITY_REJECTED', null], token)
    }
  }
  const automaticCustomer = await login('fixture-auto-token-ok', 'auto')
  assert.equal(automaticCustomer.status, 200)
  assert.equal((await automaticCustomer.json()).data.role, 'customer')
  assert.equal((await admin(cookie(automaticCustomer))).status, 403)
  const ownerAsCustomer = await login('fixture-owner-token-valid', 'auto')
  assert.equal(ownerAsCustomer.status, 200)
  assert.equal((await ownerAsCustomer.clone().json()).data.role, 'customer')
  assert.equal((await admin(cookie(ownerAsCustomer))).status, 403)
  const owner = await login('fixture-owner-token-valid', 'admin', { Cookie: customerCookie })
  assert.equal(owner.status, 200)
  const { data: ownerSession } = await owner.json()
  assert.equal(ownerSession.role, 'superAdmin')
  assert.ok(Date.parse(ownerSession.idleExpiresAt) <= Date.now() + 15 * 60_000)
  assert.equal(ownerSession.photoUrl, 'https://lh3.googleusercontent.com/test-avatar')
  const rawCookie = owner.headers.get('set-cookie')
  assert.match(rawCookie, /^__Host-sks_admin_session=/)
  assert.match(rawCookie, /HttpOnly/)
  assert.match(rawCookie, /Secure/)
  assert.match(rawCookie, /SameSite=Strict/)
  assert.equal((await admin(cookie(owner))).status, 200)
  const dualCookie = customerCookie + '; ' + cookie(owner)
  const sessionFor = async (path, Cookie) => (await (await fetch(base + path, { headers: { Cookie } })).json()).data
  assert.equal((await sessionFor('/me', dualCookie)).role, 'customer')
  assert.equal(await sessionFor('/me', cookie(owner)), null)
  assert.equal(await sessionFor('/me?intent=admin', customerCookie), null)
  assert.equal(await sessionFor('/me?intent=admin', customerCookie.replace('sks_session=', 'sks_admin_session=')), null)
  const restored = await fetch(base + '/me?intent=admin', { headers: { Cookie: dualCookie } })
  assert.equal(sessionReads.at(-1), false)
  assert.equal((await restored.json()).data.photoUrl, 'https://lh3.googleusercontent.com/test-avatar')
  disabled.add('owner')
  assert.equal((await admin(cookie(owner))).status, 403)
  disabled.clear()
  const rotated = await login('fixture-owner-token-valid', 'admin', { Cookie: cookie(owner) })
  assert.equal(rotated.status, 200)
  assert.equal((await admin(cookie(owner))).status, 403)
  const rotatedCookie = cookie(rotated)
  const { data: { csrfToken } } = await rotated.json()
  const manage = (path, options) => fetch(base.replace(/auth$/, 'admin') + path, options)
  assert.equal((await manage('/orders')).status, 403)
  assert.equal((await manage('/orders', { headers: { Cookie: customerCookie } })).status, 403)
  assert.equal((await manage('/orders', { headers: { Cookie: rotatedCookie } })).status, 200)
  assert.equal((await manage('/session/status', { headers: { Cookie: rotatedCookie } })).status, 404)
  const api = base.slice(0, -'/auth'.length)
  assert.equal((await fetch(base + '/checkout-profile')).status, 401)
  const profile = { name: 'Fixture Buyer', email: 'buyer@example.invalid', contact: '9000000000',
    street: '12 Example Street', city: 'New Delhi', state: 'Delhi', pin: '110001' }
  const profileHeaders = { ...headers, Cookie: customerCookie, 'X-CSRF-Token': customerSession.csrfToken }
  assert.equal((await fetch(base + '/checkout-profile', { method: 'PUT', headers: { ...headers, Cookie: customerCookie }, body: JSON.stringify(profile) })).status, 403)
  assert.equal((await fetch(base + '/checkout-profile', { method: 'PUT', headers: profileHeaders, body: JSON.stringify(profile) })).status, 204)
  const ownProfile = await fetch(base + '/checkout-profile', { headers: profileHeaders })
  const own = (await ownProfile.json()).data
  assert.deepEqual(own.details, profile)
  assert.equal(own.whatsappOrderMessages, true, 'the checkout shows the WhatsApp box only while the sender is configured')
  assert.equal((await fetch(base + '/checkout-profile', { headers: { Cookie: rotatedCookie } })).status, 401)
  const otherCustomer = await login('fixture-password-token-ok', 'customer')
  assert.deepEqual((await (await fetch(base + '/checkout-profile', { headers: { Cookie: cookie(otherCustomer) } })).json()).data.details, {})
  for (const [requestHeaders, status] of [[{}, 401], [{ Cookie: rotatedCookie }, 401], [{ Cookie: customerCookie }, 403]]) {
    assert.equal((await fetch(api + '/payments/attempts', { method: 'POST', headers: requestHeaders })).status, status)
  }
  const paymentHeaders = { ...profileHeaders, 'Idempotency-Key': randomUUID() }
  const post = (path, payload) => fetch(api + path, { method: 'POST', headers: paymentHeaders, body: JSON.stringify(payload) })
  const { data: availability } = await (await fetch(api + '/payments/test/status')).json()
  assert.equal(availability.enabled, true)
  const { data: delivery } = await (await fetch(api + '/pincodes/110001')).json()
  const quote = { pincode: '110001', date: delivery.earliestDate, slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 1 }] }
  assert.equal((await post('/checkout/preview', quote)).status, 200)
  const begun = await post('/payments/attempts', { ...quote, customer: { recipient: 'Fixture Buyer', email: 'fixture@example.invalid', contact: '+919000000000',
    street: '12 Example Street', city: 'New Delhi', state: 'Delhi', country: 'India' } })
  assert.equal(begun.status, 201)
  const { data: attempt } = await begun.json()
  const captured = await post('/payments/verify', { razorpay_order_id: 'order_fixture', razorpay_payment_id: 'pay_fixture',
    razorpay_signature: createHmac('sha256', secret).update('order_fixture|pay_fixture').digest('hex') })
  assert.equal((await captured.json()).data.status, 'captured')
  const localHistory = catalog.testPayments().customerHistory
  const [localOrder] = localHistory.list('customer', null)
  assert.equal(localOrder.id, attempt.reference)
  assert.equal(localOrder.deliveryAddress.recipient, 'Fixture Buyer')
  assert.equal(localOrder.items[0].sku, 'KS-1-250g')
  assert.equal(localHistory.find('owner', attempt.reference), null)
  assert.deepEqual(localHistory.list('owner', null), [])
  assert.deepEqual(localHistory.list('customer', localOrder), [])
  const listed = await fetch(api + '/orders', { headers: { Cookie: customerCookie } })
  assert.deepEqual((await listed.json()).data.map(order => order.id), [attempt.reference])
  const details = await fetch(api + '/orders/' + attempt.reference, { headers: { Cookie: customerCookie } })
  assert.equal((await details.json()).data.deliveryAddress.recipient, 'Fixture Buyer')
  assert.equal((await fetch(api + '/orders/' + attempt.reference, { headers: { Cookie: cookie(otherCustomer) } })).status, 404)
  const { data: orders } = await (await manage('/orders', { headers: { Cookie: rotatedCookie } })).json()
  assert.deepEqual(orders.map(order => order.reference), [attempt.reference])
  const fields = { name: 'Firebase admin fixture', category: 'Ghee Sweets', description: 'Fixture product',
    image: '/products/mysore-pak.webp', pricePaise: { '250g': 10000, '500g': 20000, '1kg': 40000 } }
  const update = (path, method, extra = {}, fieldsToSend) => manage(path, {
    method, headers: { ...headers, Cookie: rotatedCookie, ...extra }, body: JSON.stringify(fieldsToSend),
  })
  const csrf = { 'X-CSRF-Token': csrfToken }
  assert.equal((await update('/products', 'POST', {}, fields)).status, 403)
  assert.equal((await update('/products', 'POST', { ...csrf, Origin: 'https://foreign.invalid' }, fields)).status, 403)
  const created = await update('/products', 'POST', csrf, fields)
  assert.equal(created.status, 201)
  const { data: product } = await created.json()
  const productPath = '/products/' + product.id
  assert.equal((await update(productPath, 'PATCH', csrf, { ...fields, bestSeller: true })).status, 200)
  assert.equal((await update(productPath, 'DELETE', csrf)).status, 204)
  const revoke = extra => fetch(base + '/session/revoke?intent=admin', { method: 'POST', headers: { ...headers, Cookie: rotatedCookie, ...extra } })
  assert.equal((await revoke({})).status, 403)
  assert.equal((await revoke({ 'X-CSRF-Token': csrfToken })).status, 204)
  assert.equal((await admin(cookie(rotated))).status, 403)
  const idleCustomer = [...byDigest.values()].find(session => session.uid === 'customer')
  assert.ok(idleCustomer)
  idleCustomer.idleExpiresAt = Date.now() - 1
  assert.deepEqual(await (await fetch(base + '/me', { headers: { Cookie: customerCookie } })).json(), { data: null })
  assert.equal((await fetch(base + '/checkout-profile', { headers: { Cookie: customerCookie } })).status, 401)
  // A customer cookie lasts 30 days (no idle limit) with the same flags; signing out or erasure makes the old cookie a 401 at once.
  const signedIn = async () => {
    const again = await login('fixture-customer-token-ok', 'customer')
    assert.equal(again.status, 200)
    const set = again.headers.get('set-cookie')
    assert.match(set, /Max-Age=259(1999|2000)/)
    for (const flag of [/HttpOnly/i, /Secure/i, /SameSite=/i]) assert.match(set, flag)
    return { cookie: cookie(again), csrf: (await again.json()).data.csrfToken }
  }
  const out = await signedIn()
  assert.equal((await fetch(base + '/checkout-profile', { headers: { Cookie: out.cookie } })).status, 200)
  assert.equal((await fetch(base + '/logout?intent=customer', { method: 'POST', headers: { ...headers, Cookie: out.cookie, 'X-CSRF-Token': out.csrf } })).status, 204)
  assert.equal((await fetch(base + '/checkout-profile', { headers: { Cookie: out.cookie } })).status, 401)
  const erased = await signedIn()
  // Erasure revokes every session of the UID, as the fixture store's revokeAll does.
  for (const [digest, session] of byDigest) if (session.uid === 'customer') byDigest.delete(digest)
  assert.equal((await fetch(base + '/checkout-profile', { headers: { Cookie: erased.cookie } })).status, 401)
  assert.deepEqual([...new Set(adminEvents.map(({ event }) => event))], [
    'admin_sign_in_denied', 'admin_sign_in_succeeded', 'admin_sessions_revoked',
  ])
  for (const entry of adminEvents) assert.match(entry.requestId, /^[a-f0-9-]{36}$/)
})

test('API limiter waits for Redis, fails closed, and retries initialization', async t => {
  const { redisRateLimitStore } = await import('./dist/server/infrastructure/redisRateLimitStore.js')
  let commands = 0
  let hits = 0
  let rejectLoad = true
  const redis = {
    isReady: false,
    withCommandOptions() { return this },
    async sendCommand(args) {
      commands++
      if (args[0] === 'SCRIPT') {
        if (rejectLoad) throw new Error('Simulated script load failure')
        return 'fixture-sha'
      }
      assert.equal(args[0], 'EVALSHA')
      return [++hits, 60000]
    },
  }
  const app = createApp(1, undefined, false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, false, undefined,
    { store: redisRateLimitStore(redis, 'fixture:') })
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/products'
  const request = source => fetch(url, {
    headers: { Forwarded: 'for=' + source, 'X-Forwarded-For': source },
  })
  assert.equal(commands, 0)
  const offline = await request('192.0.2.1')
  assert.equal(offline.status, 503)
  assert.equal((await offline.json()).error.code, 'DEPENDENCY_UNAVAILABLE')
  assert.equal(commands, 0)
  redis.isReady = true
  assert.equal((await request('192.0.2.1')).status, 503)
  rejectLoad = false
  assert.equal((await request('192.0.2.1')).status, 200)
  assert.equal((await request('192.0.2.2')).status, 429)
  redis.isReady = false
  assert.equal((await request('192.0.2.1')).status, 503)
  redis.isReady = true
  assert.equal((await request('192.0.2.2')).status, 429)
})

test('a failed take-back in the Redis limit store is logged and never ends the process; counting still fails closed', async t => {
  const { redisRateLimitStore } = await import('./dist/server/infrastructure/redisRateLimitStore.js')
  const { formLimit } = await import('./dist/server/security/writeLimits.js')
  let hits = 0
  let writesFail = false
  const redis = {
    isReady: true,
    withCommandOptions() { return this },
    async sendCommand(args) {
      if (args[0] === 'SCRIPT') return 'fixture-sha'
      if (args[0] === 'EVALSHA') {
        if (writesFail === 'all') throw new Error('Simulated Redis timeout')
        return [++hits, 60000]
      }
      // DECR (a take-back) and DEL (a reset) fail, as during a Redis blip.
      if (writesFail) throw new Error('Simulated Redis timeout')
      return 1
    },
  }
  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  const warnings = []
  t.mock.method(console, 'warn', line => warnings.push(String(line)))
  const store = () => redisRateLimitStore(redis, 'sks:rate:fixture-takeback:')
  const app = express()
  // Counts only 201s, so every refused send is taken back.
  app.post('/send', formLimit(prefix => prefix === 'sks:rate:fixture-takeback:' ? store() : undefined,
    { name: 'fixture-takeback', limit: 5, windowMs: 60_000, counts: res => res.statusCode === 201 }),
    (req, res) => res.status(req.query.ok ? 201 : 409).json({}))
  app.use((error, _req, res, _next) => res.status(503).json({ error: { code: error.name } }))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const send = query => fetch('http://127.0.0.1:' + server.address().port + '/send' + query, { method: 'POST' })
  writesFail = true
  assert.equal((await send('')).status, 409)
  // The take-back runs after the response: give it time to settle.
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(rejections, [])
  assert.equal((await send('?ok=1')).status, 201)
  // One redacted line: the limiter's prefix only, never the key.
  assert.deepEqual(warnings.filter(line => line.includes('rate_limit_decrement_failed')),
    [JSON.stringify({ event: 'rate_limit_decrement_failed', prefix: 'sks:rate:fixture-takeback:' })])
  // Counting and resets still fail closed.
  const direct = store()
  await direct.init({ windowMs: 60_000 })
  await assert.rejects(direct.resetKey('fixture'), isDependencyUnavailable)
  writesFail = 'all'
  await assert.rejects(direct.increment('fixture'), isDependencyUnavailable)
  await direct.decrement('fixture')
  assert.equal((await send('?ok=1')).status, 503)
})

test('only refused sign-ins count toward the sign-in limit, never successes, 429s or 503s', async t => {
  let failures = 0
  const { router } = identityRoutes({
    allowSignIn: async () => failures < 10,
    recordFailedSignIn: async () => { failures++ },
    verify: async token => token === 'fixture-valid-identity' ? { uid: 'fixture-customer', email: 'fixture@example.invalid',
      provider: 'google.com', emailVerified: true, authTime: Math.floor(Date.now() / 1000), mfa: false } : null,
    activeAdmin: async () => false,
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    sessions: { issue: async () => {}, read: async () => null, remove: async () => {}, revokeAll: async () => {} },
  }, { authOrigin: 'https://foundation.example.invalid', secure: true,
    // The provider is down only for the 'outage' token, so its 503s can be shown not to count.
    captcha: { siteKey: 'fixture', async verify(token) { if (token === 'outage') throw new Error('Provider unavailable'); return token === 'fixture' } } })
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); catalog.close() })
  await once(server, 'listening')
  const signIn = async (idToken, intent = 'customer', captchaToken = 'fixture') => (await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://foundation.example.invalid', 'X-SKS-Auth': '1' },
    body: JSON.stringify({ idToken, intent, captchaToken }),
  })).status
  for (let i = 0; i < 12; i++) assert.equal(await signIn('fixture-valid-identity'), 200)
  for (const intent of ['admin', 'customer']) {
    for (let i = 0; i < 3; i++) assert.equal(await signIn('fixture-other-identity', intent, 'outage'), 503)
  }
  assert.equal(failures, 0)
  for (let i = 0; i < 10; i++) assert.equal(await signIn('fixture-other-identity'), 401)
  assert.equal(await signIn('fixture-other-identity'), 429)
  assert.equal(await signIn('fixture-valid-identity'), 429)
  assert.equal(failures, 10)
})

test('sign-in failures log a safe stage and request ID without exposing credentials', async t => {
  const consoleErrors = t.mock.method(console, 'error', () => {})
  const sensitive = 'fixture private credential should never be reported'
  let failingStage
  const failAt = (stage, code) => {
    if (failingStage === stage && stage === 'redis_session_issue') throw new TimeoutError()
    if (failingStage === stage) throw Object.assign(new Error(sensitive), { code, cause: new Error(sensitive) })
  }
  const { router } = identityRoutes({
    async allowSignIn() { failAt('sign_in_rate_limit', 'untrusted-' + sensitive); return true },
    async recordFailedSignIn() {},
    async verify() {
      failAt('firebase_verify_token', 'app/invalid-credential')
      return { uid: 'fixture', email: 'fixture@example.invalid', emailVerified: true,
        provider: 'google.com', authTime: Math.floor(Date.now() / 1000), mfa: true }
    },
    async registerCustomer() { failAt('postgres_customer_sync', 'P2021'); return true },
    async activeAdmin() { return true },
    async recordAdminLogin() {},
    sessions: {
      async remove() { failAt('redis_session_remove', 'ECONNRESET') },
      async issue() { failAt('redis_session_issue', 'ETIMEDOUT') },
    },
  }, {
    authOrigin: 'https://foundation.example.invalid', secure: true, requireMfa: true,
    captcha: { siteKey: 'fixture', async verify() { failAt('captcha_verify', 'ETIMEDOUT'); return true } },
  })
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, undefined, router).listen(0, '127.0.0.1')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); catalog.close() })
  await once(server, 'listening')
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth/session'
  const scenarios = [
    ['sign_in_rate_limit', 500, 'UNKNOWN', 'INTERNAL_ERROR'],
    ['firebase_verify_token', 500, 'app/invalid-credential', 'INTERNAL_ERROR'],
    ['postgres_customer_sync', 503, 'P2021', 'DEPENDENCY_UNAVAILABLE'],
    ['redis_session_remove', 503, 'ECONNRESET', 'DEPENDENCY_UNAVAILABLE'],
    ['redis_session_issue', 503, 'REDIS_TIMEOUT', 'DEPENDENCY_UNAVAILABLE'],
    ['captcha_verify', 503, 'ETIMEDOUT', 'CAPTCHA_UNAVAILABLE'],
  ]
  for (const [stage, status, logCode, responseCode] of scenarios) {
    failingStage = stage
    const response = await fetch(endpoint, {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: 'https://foundation.example.invalid', 'X-SKS-Auth': '1',
        ...(stage === 'redis_session_remove' ? { Cookie: '__Host-sks_session=' + 'a'.repeat(64) } : {}),
      },
      body: JSON.stringify({ idToken: sensitive, intent: stage === 'captcha_verify' ? 'admin' : 'customer', captchaToken: sensitive }),
    })
    assert.equal(response.status, status, stage)
    assert.equal(response.headers.get('set-cookie'), null)
    const body = await response.json()
    assert.equal(body.error.code, responseCode)
    assert.equal(body.requestId, response.headers.get('x-request-id'))
    const [entry] = consoleErrors.mock.calls.at(-1).arguments
    assert.deepEqual(JSON.parse(entry), {
      event: 'auth_session_failed', requestId: body.requestId, stage, status, code: logCode,
    })
    assert.ok(!JSON.stringify(body).includes(sensitive))
    assert.ok(!entry.includes(sensitive))
  }
  assert.equal(consoleErrors.mock.calls.length, scenarios.length)
})

test('coupon orders: the code shape, and 10 failed coupon tries per customer through the mounted order route', async t => {
  let outcome = { error: 'COUPON_INVALID' }
  let transactions = 0
  const prisma = { $transaction: async () => { transactions++; return outcome } }
  const customerOnly = (req, res, next) => { res.locals.customerUid = req.get('X-Fixture-Customer'); next() }
  const failing = { increment: async () => { throw new Error('fixture store down') }, decrement: async () => {}, resetKey: async () => {} }
  const app = express()
  app.use((_req, res, next) => { res.locals.requestId = 'fixture-request'; next() })
  app.use('/orders', customerOrderRoutes(prisma, customerOnly))
  app.use('/broken', customerOrderRoutes(prisma, customerOnly, Date.now, true, undefined, false, false, failing))
  app.use((_error, _req, res, _next) => res.status(500).json({ error: { code: 'INTERNAL_ERROR' } }))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const order = extra => ({ address: { recipient: 'Fixture Buyer', contact: '+919000000001', street: '1 Fixture Street', city: 'Chennai',
    state: 'Tamil Nadu', pincode: '600001' }, date: '2026-12-20', slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 1 }], ...extra })
  const post = async (customer, extra, path = '/orders') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Fixture-Customer': customer },
      body: JSON.stringify(order(extra)) })
    return { status: response.status, body: await response.json().catch(() => null) }
  }

  // Wrong shapes are 400 before any database work, and they count as tries.
  const before = transactions
  for (const extra of [{ couponCode: 'AB' }, { couponCode: 'A'.repeat(21) }, { couponCode: 'DIWALI-10' }, { couponCode: ' DIWALI10' },
    { couponCode: 10 }, { couponCode: null }, { couponCode: 'TEST10', discountPaise: 100 }, { couponCode: 'TEST10', couponPercent: 10 },
    { couponCode: 'TEST10', subtotalPaise: 100 }, { couponCode: 'TEST10', totalPaise: 100 }]) {
    const { status, body } = await post('shape-customer', extra)
    assert.equal(status, 400, JSON.stringify(extra))
    assert.equal(body.error.code, 'INVALID_INPUT')
  }
  assert.equal(transactions, before)
  assert.equal((await post('shape-customer', { couponCode: 'TEST10' })).status, 429)
  // A body with an amount and no code is still refused.
  for (const extra of [{ discountPaise: 100 }, { couponPercent: 10 }]) assert.equal((await post('no-code', extra)).status, 400)

  for (let i = 0; i < 10; i++) {
    const { status, body } = await post('customer-a', { couponCode: 'nope10' })
    assert.equal(status, 409)
    assert.deepEqual(body.error, { code: 'COUPON_INVALID', message: "This coupon code doesn't work for this order." })
  }
  const blocked = await post('customer-a', { couponCode: 'TEST10' })
  assert.equal(blocked.status, 429)
  assert.deepEqual(blocked.body.error, { code: 'COUPON_TRIES', message: 'Too many tries. Please wait a few minutes.' })
  // Another customer on the same address is not affected, and orders without a code never count.
  assert.equal((await post('customer-b', { couponCode: 'NOPE10' })).status, 409)
  outcome = { error: 'STOCK_UNAVAILABLE' }
  for (let i = 0; i < 12; i++) assert.equal((await post('customer-a')).body.error.code, 'STOCK_UNAVAILABLE')

  // Good coupon orders don't count.
  const instant = new Date('2026-12-12T10:00:00Z')
  outcome = { created: true, order: { id: randomUUID(), paymentState: 'UNPAID', quoteState: null, quotes: [], lines: [], offerLines: [], captures: [], refunds: [], createdAt: instant,
    paidAt: null, heldUntil: new Date(instant.getTime() + 15 * 60_000), expiresAt: new Date(instant.getTime() + 30 * 60_000),
    dispatchDate: new Date('2026-12-20T00:00:00Z'), deliverySlot: 'morning', deliveryAddress: order().address, deliveryZone: 'local',
    deliveryMinDays: null, deliveryMaxDays: null, subtotalPaise: 31000, deliveryPaise: 4000, discountPaise: 3100, totalPaise: 31900,
    couponCode: 'TEST10', couponPercent: 10, quoteEndReason: null, dispatchedAt: null } }
  for (let i = 0; i < 12; i++) {
    const { status, body } = await post('customer-c', { couponCode: 'test10' })
    assert.equal(status, 201)
    assert.equal(body.data.discountPaise, 3100)
    assert.deepEqual(body.data.coupon, { code: 'TEST10', percentOff: 10 })
  }
  outcome = { error: 'COUPON_INVALID' }
  for (let i = 0; i < 10; i++) assert.equal((await post('customer-c', { couponCode: 'NOPE10' })).status, 409)
  assert.equal((await post('customer-c', { couponCode: 'NOPE10' })).status, 429)

  // A limit store that fails refuses coupon orders rather than letting them through; orders without a code don't use it.
  const reached = transactions
  assert.equal((await post('customer-d', { couponCode: 'TEST10' }, '/broken')).status, 500)
  assert.equal(transactions, reached)
  assert.equal((await post('customer-d', undefined, '/broken')).status, 409)
})

test('start-up refuses a malformed origin lock secret or report-only flag and never prints the value', () => {
  const secret = 'A1' + 'b'.repeat(38)
  assert.equal(readEnvironment({ ORIGIN_LOCK_SECRET: secret }).ORIGIN_LOCK_SECRET, secret)
  assert.equal(readEnvironment({ ORIGIN_LOCK_SECRET: secret, ORIGIN_LOCK_REPORT_ONLY: '1' }).ORIGIN_LOCK_REPORT_ONLY, '1')
  for (const flag of ['true', '0', 'yes', '']) {
    assert.throws(() => readEnvironment({ ORIGIN_LOCK_SECRET: secret, ORIGIN_LOCK_REPORT_ONLY: flag }), /ORIGIN_LOCK_REPORT_ONLY/, JSON.stringify(flag))
  }
  for (const value of [secret.slice(0, 39), secret.slice(0, 39) + '!', secret + '-', ' ' + secret, '']) {
    assert.throws(() => readEnvironment({ ORIGIN_LOCK_SECRET: value }),
      error => error.message.includes('ORIGIN_LOCK_SECRET') && (!value || !error.message.includes(value.trim())), JSON.stringify(value.length))
  }
})

test('production names its origin lock edge and needs its secret on both edges; the Cloudflare edge fails closed', () => {
  const secret = 'C1' + 'd'.repeat(38)
  const production = {
    NODE_ENV: 'production', APP_MODE: 'foundation', DATABASE_URL: 'postgresql://localhost/sks', REDIS_URL: 'redis://localhost',
    FIREBASE_PROJECT_ID: 'fixture', SUPER_ADMIN_UID: 'owner', AUTH_ORIGIN: 'https://store.example.invalid',
    TURNSTILE_SITE_KEY: 'fixture-site', TURNSTILE_SECRET_KEY: 'fixture-secret',
  }
  // No default in production: a shop started without the variable must not guess its edge.
  for (const edge of [undefined, '', 'auto', 'Vercel']) {
    assert.throws(() => readEnvironment({ ...production, ...(edge === undefined ? {} : { ORIGIN_LOCK_EDGE: edge }) }), /ORIGIN_LOCK_EDGE/, String(edge))
  }
  // Without the secret the lock would be off and every client would share one limit, so neither edge starts.
  for (const edge of ['vercel', 'cloudflare']) {
    assert.throws(() => readEnvironment({ ...production, ORIGIN_LOCK_EDGE: edge }), /ORIGIN_LOCK_SECRET/, edge)
  }
  const vercel = { ...production, ORIGIN_LOCK_EDGE: 'vercel', ORIGIN_LOCK_SECRET: secret }
  assert.equal(readEnvironment(vercel).ORIGIN_LOCK_EDGE, 'vercel')
  // Report-only stays the storefront edge's rollback lever.
  assert.equal(readEnvironment({ ...vercel, ORIGIN_LOCK_REPORT_ONLY: '1' }).ORIGIN_LOCK_REPORT_ONLY, '1')
  assert.equal(readEnvironment({}).ORIGIN_LOCK_EDGE, undefined)
  const cloudflare = { ...production, ORIGIN_LOCK_EDGE: 'cloudflare', ORIGIN_LOCK_SECRET: secret }
  assert.equal(readEnvironment(cloudflare).ORIGIN_LOCK_EDGE, 'cloudflare')
  assert.equal(readEnvironment({ ...cloudflare, TRUSTED_PROXY_IPS: ' , ' }).ORIGIN_LOCK_EDGE, 'cloudflare')
  const refused = (change, name) => assert.throws(() => readEnvironment({ ...cloudflare, ...change }),
    error => error.message.includes(name) && !error.message.includes(secret), name)
  refused({ ORIGIN_LOCK_SECRET: undefined }, 'ORIGIN_LOCK_SECRET')
  refused({ ORIGIN_LOCK_REPORT_ONLY: '1' }, 'ORIGIN_LOCK_REPORT_ONLY')
  refused({ TRUSTED_PROXY_IPS: '10.0.0.1' }, 'TRUSTED_PROXY_IPS')
  refused({ TRUSTED_PROXY_IPS: ' ,127.0.0.1' }, 'TRUSTED_PROXY_IPS')
})

test('CHECKOUT_MODE: staging, live and closing start only with every payment rule; off refuses money keys; no value is printed', () => {
  // Fake, key-shaped fixtures: never a real key.
  const testKey = 'rzp_test_' + 'F1xture00', liveKey = 'rzp_live_' + 'F1xture00'
  const keySecret = 'FixtureKeySecret0', hook = 'W' + 'h'.repeat(31)
  const base = {
    NODE_ENV: 'production', APP_MODE: 'foundation', CATALOG_SOURCE: 'postgres', DATABASE_URL: 'postgresql://localhost/sks',
    REDIS_URL: 'redis://localhost', FIREBASE_PROJECT_ID: 'fixture', SUPER_ADMIN_UID: 'owner',
    TURNSTILE_SITE_KEY: 'fixture-site', TURNSTILE_SECRET_KEY: 'fixture-secret',
    ORIGIN_LOCK_EDGE: 'cloudflare', ORIGIN_LOCK_SECRET: 'C1' + 'd'.repeat(38),
    RAZORPAY_KEY_SECRET: keySecret, RAZORPAY_WEBHOOK_SECRET: hook,
  }
  const stagingHost = 'https://shop-staging.example.invalid', liveHost = 'https://shop.example.invalid'
  const staging = { ...base, CHECKOUT_MODE: 'staging', AUTH_ORIGIN: stagingHost, RAZORPAY_KEY_ID: testKey }
  const live = { ...base, CHECKOUT_MODE: 'live', AUTH_ORIGIN: liveHost, RAZORPAY_KEY_ID: liveKey }
  const values = [testKey, liveKey, keySecret, hook, 'rzp_test_short', 'x'.repeat(31)]
  const refused = (settings, name, label) => assert.throws(() => readEnvironment(settings),
    error => error.message.includes(name) && values.every(value => !error.message.includes(value)), label + ' → ' + name)

  assert.equal(readEnvironment({}).CHECKOUT_MODE, 'off')
  assert.equal(readEnvironment(staging).CHECKOUT_MODE, 'staging')
  assert.equal(readEnvironment(live).CHECKOUT_MODE, 'live')
  // closing takes its key prefix from the host label.
  assert.equal(readEnvironment({ ...staging, CHECKOUT_MODE: 'closing' }).CHECKOUT_MODE, 'closing')
  assert.equal(readEnvironment({ ...live, CHECKOUT_MODE: 'closing' }).CHECKOUT_MODE, 'closing')
  refused({ ...staging, CHECKOUT_MODE: 'closing', RAZORPAY_KEY_ID: liveKey }, 'RAZORPAY_KEY_ID', 'closing staging host, live key')
  refused({ ...live, CHECKOUT_MODE: 'closing', RAZORPAY_KEY_ID: testKey }, 'RAZORPAY_KEY_ID', 'closing live host, test key')
  // The mode and the host label must agree, so a copied env file refuses.
  refused({ ...staging, AUTH_ORIGIN: liveHost }, 'AUTH_ORIGIN', 'staging on the live host')
  refused({ ...live, AUTH_ORIGIN: stagingHost }, 'AUTH_ORIGIN', 'live on the staging host')
  refused({ ...staging, RAZORPAY_KEY_ID: liveKey }, 'RAZORPAY_KEY_ID', 'staging with a live key')
  refused({ ...live, RAZORPAY_KEY_ID: testKey }, 'RAZORPAY_KEY_ID', 'live with a test key')
  refused({ ...staging, CHECKOUT_MODE: 'Live' }, 'CHECKOUT_MODE', 'unknown mode')

  for (const [label, settings] of [['staging', staging], ['live', live], ['closing', { ...live, CHECKOUT_MODE: 'closing' }]]) {
    const prefix = settings.RAZORPAY_KEY_ID.slice(0, 9)
    refused({ ...settings, CATALOG_SOURCE: 'bundled' }, 'CATALOG_SOURCE', label)
    refused({ ...settings, ORIGIN_LOCK_EDGE: 'vercel' }, 'ORIGIN_LOCK_EDGE', label)
    refused({ ...settings, ORDER_TEST_DATA: '1' }, 'ORDER_TEST_DATA', label)
    refused({ ...settings, PAYMENT_TEST_DATA: '1' }, 'PAYMENT_TEST_DATA', label)
    refused({ ...settings, AUTH_ORIGIN: undefined }, 'AUTH_ORIGIN', label)
    refused({ ...settings, RAZORPAY_KEY_ID: undefined }, 'RAZORPAY_KEY_ID', label)
    refused({ ...settings, RAZORPAY_KEY_ID: 'rzp_test_short' }, 'RAZORPAY_KEY_ID', label + ' short key')
    refused({ ...settings, RAZORPAY_KEY_ID: prefix + 'a'.repeat(41) }, 'RAZORPAY_KEY_ID', label + ' long key')
    refused({ ...settings, RAZORPAY_KEY_ID: prefix + 'F1xture-00' }, 'RAZORPAY_KEY_ID', label + ' key with a dash')
    for (const secret of [undefined, '', '  ', '****', 'Fixture Key0', 'x'.repeat(9), 'x'.repeat(61)]) refused({ ...settings, RAZORPAY_KEY_SECRET: secret }, 'RAZORPAY_KEY_SECRET', label)
    // The webhook secret is required here, 32 or more letters and digits (PG-L1).
    for (const secret of [undefined, 'x'.repeat(31), 'W' + 'h'.repeat(30) + '-']) {
      refused({ ...settings, RAZORPAY_WEBHOOK_SECRET: secret }, 'RAZORPAY_WEBHOOK_SECRET', label)
    }
    refused({ ...settings, NODE_ENV: 'development' }, 'CHECKOUT_MODE', label + ' outside production')
  }

  // off refuses while either money key is set (PG2-M1); the generated webhook secret alone starts.
  const off = { ...base, AUTH_ORIGIN: liveHost, ORIGIN_LOCK_EDGE: 'vercel', RAZORPAY_KEY_SECRET: undefined }
  assert.equal(readEnvironment(off).CHECKOUT_MODE, 'off')
  assert.equal(readEnvironment({ ...off, RAZORPAY_WEBHOOK_SECRET: undefined }).CHECKOUT_MODE, 'off')
  refused({ ...off, RAZORPAY_KEY_ID: liveKey }, 'RAZORPAY_KEY_ID', 'off with a key id')
  refused({ ...off, RAZORPAY_KEY_SECRET: keySecret }, 'RAZORPAY_KEY_SECRET', 'off with a key secret')
})

test('with the origin lock, each signed client has its own Google sign-in limit', async t => {
  const failures = new Map()
  const { router } = identityRoutes({
    allowSignIn: async network => (failures.get(network) ?? 0) < 10,
    recordFailedSignIn: async network => { failures.set(network, (failures.get(network) ?? 0) + 1) },
    verify: async () => null,
    activeAdmin: async () => false,
    registerCustomer: async () => true,
    recordAdminLogin: async () => {},
    sessions: { issue: async () => {}, read: async () => null, remove: async () => {}, revokeAll: async () => {} },
  }, { authOrigin: 'https://foundation.example.invalid', secure: true })
  const secret = 'FixtureOriginLock' + 'a'.repeat(32)
  const server = createApp(undefined, undefined, false, undefined, undefined, router, undefined, undefined, undefined, undefined, false,
    undefined, { originLock: originLock({ secret, edge: 'vercel' }, () => {}) }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const signIn = async address => (await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://foundation.example.invalid', 'X-SKS-Auth': '1',
      'X-SKS-Origin-Lock': secret, 'X-Vercel-Proxied-For': address, 'X-Forwarded-For': '203.0.113.1, 10.0.0.1' },
    body: JSON.stringify({ idToken: 'fixture-rejected-identity', intent: 'customer' }),
  })).status
  for (let i = 0; i < 10; i++) assert.equal(await signIn('192.0.2.1'), 401)
  assert.equal(await signIn('192.0.2.1'), 429)
  assert.equal(await signIn('192.0.2.2'), 401)
  assert.equal(failures.size, 2)
})

test('checkout modes: each service holds only the key of its mode; closing refuses only new orders, quotes and attempts', async t => {
  const secret = 'FixtureKeySecret0', testKey = 'rzp_test_' + 'F1xture00', liveKey = 'rzp_live_' + 'F1xture00'
  // Any database use the test did not plan for fails it: closing must answer before reading.
  const refused = new Proxy({}, { get: (_target, key) => { throw new Error('database read ' + String(key)) } })
  const pass = (_req, _res, next) => next()
  // The second, independent key check (payments-golive-spec §3.2): a key of the other mode never constructs a service.
  assert.throws(() => createCommercePaymentService(refused, { keyId: liveKey, keySecret: secret }), /test credentials/)
  assert.throws(() => createCommercePaymentService(refused, { keyId: testKey, keySecret: secret, mode: 'live' }), /live credentials/)
  assert.ok(createCommercePaymentService(refused, { keyId: liveKey, keySecret: secret, mode: 'live' }))
  assert.throws(() => commerceRefundRoutes(refused, pass, liveKey, secret), /test credentials/)
  assert.throws(() => commerceRefundRoutes(refused, pass, testKey, secret, fetch, Date.now, 'live'), /live credentials/)
  assert.ok(commerceRefundRoutes(refused, pass, liveKey, secret, fetch, Date.now, 'live'))

  // A new quote charge refuses before any read.
  const quotes = deliveryQuoteService(refused, {}, async () => 'unknown', Date.now, true)
  assert.deepEqual(await quotes.requestQuote(randomUUID(), { version: 1, deliveryPaise: 5000, send: 'now' }, randomUUID(),
    { uid: 'owner', requestId: randomUUID() }), { status: 503, code: 'CHECKOUT_CLOSED' })
  // So does sending a link out again: closing cancels every open link (auditor CL-L1).
  assert.deepEqual(await quotes.resend(randomUUID(), 1, { uid: 'owner', requestId: randomUUID() }), { status: 503, code: 'CHECKOUT_CLOSED' })

  const customer = (_req, res, next) => { res.locals.customerUid = 'fixture-customer'; next() }
  const fresh = randomUUID(), opened = randomUUID()
  const order = id => ({ id, totalPaise: 50000, heldUntil: new Date(Date.now() + 600_000), expiresAt: new Date(Date.now() + 3_600_000),
    paymentState: 'UNPAID', quoteState: null, payment: id === opened ? { providerOrderId: 'order_F1xture00', state: 'PENDING' } : null })
  const db = { commerceOrder: { findFirst: async ({ where }) => order(where.id) }, commercePayment: { updateMany: async () => ({ count: 1 }) } }
  const payments = commercePaymentRoutes(db, customer, { keyId: liveKey, keySecret: secret, webhookSecret: 'W'.repeat(32), mode: 'live' },
    async () => { throw new Error('Razorpay called') }, Date.now, undefined, true)
  const orders = customerOrderRoutes(refused, customer, Date.now, true, undefined, false, false, undefined, true)
  const server = createApp(undefined, catalogDatabase(':memory:'), false, undefined, async () => true, undefined, undefined, orders, payments,
    undefined, false, customer, undefined, true, undefined, undefined, undefined, undefined, undefined, { open: false, closing: true })
    .listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const post = (path, body, headers = {}) => fetch(api + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers } })

  const placed = await post('/orders', { items: [] }, { 'Idempotency-Key': randomUUID() })
  assert.equal(placed.status, 503)
  assert.equal((await placed.json()).error.code, 'CHECKOUT_CLOSED')
  const attempt = await post('/payments/attempts', { orderId: fresh })
  assert.equal(attempt.status, 503)
  assert.equal((await attempt.json()).error.code, 'CHECKOUT_CLOSED')
  // An attempt opened before closing is not new: it answers with its Razorpay order, so the buyer can still pay (PG2-L2).
  const reopened = await post('/payments/attempts', { orderId: opened })
  assert.equal(reopened.status, 200)
  assert.equal((await reopened.json()).data.providerOrderId, 'order_F1xture00')

  const status = await fetch(api + '/checkout/status')
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('cache-control'), 'public, max-age=60')
  assert.deepEqual(await status.json(), { data: { open: false, closing: true } })
})

test('the payment reconciler exits 0 with one line while checkout is off', () => {
  const run = spawnSync(process.execPath, ['server/dist/server/reconcilePayments.js'],
    { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 120_000 })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), 'payment_reconcile skipped mode=off')
})

test('the payment reconciler with --once runs one tick and exits, 1 when the tick failed', () => {
  // A local test-payments setup whose database refuses connections: the loop would wait a minute and try again.
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, APP_MODE: 'foundation', CATALOG_SOURCE: 'postgres',
    DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/sks_none', REDIS_URL: 'redis://127.0.0.1:1', FIREBASE_PROJECT_ID: 'fixture-project',
    SUPER_ADMIN_UID: 'fixture-owner', AUTH_ORIGIN: 'http://127.0.0.1:5173', ORDER_TEST_DATA: '1', PAYMENT_TEST_DATA: '1',
    RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture-secret' }
  const run = spawnSync(process.execPath, ['server/dist/server/reconcilePayments.js', '--once'], { env, encoding: 'utf8', timeout: 50_000 })
  assert.equal(run.signal, null, 'still running after one tick')
  assert.equal(run.status, 1, run.stderr)
  assert.deepEqual(run.stderr.trim().split(/\r?\n/).map(line => JSON.parse(line).event), ['payment_reconcile_unavailable'])
})


test('live mode behind the Cloudflare edge: an unsigned webhook reaches the handler and is judged only by its signature', async t => {
  const refused = new Proxy({}, { get: (_target, key) => { throw new Error('database read ' + String(key)) } })
  const payments = commercePaymentRoutes(refused, (_req, res) => res.sendStatus(401), { keyId: 'rzp_live_' + 'F1xture00',
    keySecret: 'FixtureKeySecret0', webhookSecret: 'W'.repeat(32), mode: 'live' }, async () => { throw new Error('Razorpay called') })
  const lock = originLock({ secret: 'C1' + 'd'.repeat(38), edge: 'cloudflare' }, () => {})
  const server = createApp(undefined, catalogDatabase(':memory:'), false, undefined, async () => true, undefined, undefined, undefined,
    payments, undefined, false, undefined, { originLock: lock }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const post = (path, headers = {}) => fetch(api + path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', ...headers } })
  // No lock signature: the webhook path is exempt, so its own signature check answers.
  const hook = await post('/webhooks/razorpay', { 'X-Razorpay-Signature': '0'.repeat(64) })
  assert.equal(hook.status, 400)
  assert.equal((await hook.json()).error.code, 'INVALID_SIGNATURE')
  // Every other path stays locked.
  const attempt = await post('/payments/attempts')
  assert.equal(attempt.status, 403)
  assert.equal((await attempt.json()).error.code, 'ORIGIN_LOCKED')
})

// A fake Redis with the commands the session store uses; keys expire on the mocked clock.
function expiringRedis() {
  const store = new Map()
  const live = key => { const entry = store.get(key); return entry && (entry.until === undefined || entry.until > Date.now()) ? entry : undefined }
  const set = (key, value, { PX } = {}) => store.set(key, { value, until: PX === undefined ? undefined : Date.now() + PX })
  return {
    multi() { const ops = []; const chain = { set: (...args) => { ops.push(args); return chain }, exec: async () => ops.map(args => set(...args)) }; return chain },
    get: async key => live(key)?.value ?? null,
    pExpire: async (key, ms) => { const entry = live(key); if (!entry) return false; entry.until = Date.now() + ms; return true },
    pTTL: async key => { const entry = live(key); return entry ? entry.until - Date.now() : -2 },
    del: async keys => { for (const key of [keys].flat()) store.delete(key) },
  }
}

test('sessions: a customer stays signed in after 31 idle minutes and for 30 days, while an admin is signed out after 15', async t => {
  const { firebaseIdentity } = await import('./dist/server/infrastructure/firebaseIdentity.js')
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22) })
  const { sessions } = firebaseIdentity({}, expiringRedis(), 'sks-test-project', {})
  const session = (uid, role, lifetime) => ({ uid, role, authTime: 0, expiresAt: Date.now() + lifetime, mfa: role === 'superAdmin' })
  await sessions.issue('customer-digest', session('customer-idle', 'customer', 30 * 86_400_000))
  await sessions.issue('admin-digest', session('admin-idle', 'superAdmin', 4 * 3_600_000))
  t.mock.timers.tick(31 * 60_000)
  assert.equal((await sessions.read('customer-digest'))?.uid, 'customer-idle')
  assert.equal(await sessions.read('admin-digest'), null)
  // A customer still ends at 30 days, and signing out or erasure ends it at once.
  t.mock.timers.tick(29 * 86_400_000)
  assert.equal((await sessions.read('customer-digest'))?.uid, 'customer-idle')
  t.mock.timers.tick(86_400_000)
  assert.equal(await sessions.read('customer-digest'), null)
  await sessions.issue('again-digest', session('customer-out', 'customer', 30 * 86_400_000))
  await sessions.remove('again-digest')
  assert.equal(await sessions.read('again-digest'), null)
  await sessions.issue('erased-digest', session('customer-erased', 'customer', 30 * 86_400_000))
  await sessions.revokeAll('customer-erased')
  assert.equal(await sessions.read('erased-digest'), null)
})

test('an admin read with X-SKS-Quiet never renews the session, so it still ends after 15 idle minutes; any other read renews it', async t => {
  const { firebaseIdentity } = await import('./dist/server/infrastructure/firebaseIdentity.js')
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 31) })
  const { sessions } = firebaseIdentity({}, expiringRedis(), 'sks-test-project', {})
  const { adminOnly } = identityRoutes({ sessions, account: async () => ({ disabled: false, validAfter: 0 }), activeAdmin: async () => true },
    { authOrigin: 'https://store.example.invalid', secure: true, requireMfa: true }, () => {})
  const server = express().get('/orders', adminOnly, (_req, res) => res.sendStatus(204)).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const token = randomBytes(32).toString('hex'), hash = createHash('sha256').update(token).digest('hex')
  await sessions.issue(hash, { uid: 'fixture-owner', role: 'superAdmin', authTime: 0, expiresAt: Date.now() + 4 * 3_600_000, mfa: true })
  const read = async quiet => (await fetch('http://127.0.0.1:' + server.address().port + '/orders',
    { headers: { Cookie: '__Host-sks_admin_session=' + token, ...(quiet !== undefined && { 'X-SKS-Quiet': quiet }) } })).status
  const endsAt = async () => (await sessions.read(hash, false))?.idleExpiresAt
  const minutes = n => t.mock.timers.tick(n * 60_000)
  minutes(10)
  assert.equal(await read(), 204)
  const renewed = Date.now() + 15 * 60_000
  assert.equal(await endsAt(), renewed)
  minutes(5)
  // Only the exact value asks for a quiet read; anything else is an ordinary one.
  assert.equal(await read('0'), 204)
  assert.equal(await endsAt(), renewed + 5 * 60_000)
  for (let n = 0; n < 14; n++) {
    minutes(1)
    assert.equal(await read('1'), 204)
    assert.equal(await endsAt(), renewed + 5 * 60_000)
  }
  minutes(1)
  assert.equal(await read('1'), 403)
  assert.equal(await read(), 403, 'an ended session does not come back')
})
