import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { MemoryStore } from 'express-rate-limit'
import { redisRateLimitStore } from './dist/server/infrastructure/redisRateLimitStore.js'
import { createClient } from 'redis'
import { Router } from 'express'
import { createApp } from './dist/server/app.js'
import { commercePaymentRoutes } from './dist/server/infrastructure/commercePayments.js'
import { documentationAddress, evidenceRoute, originLock } from './dist/server/security/originLock.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import './dist/server/infrastructure/foundation.js'

let server
let api
before(async () => {
  server = createApp().listen(0, '127.0.0.1')
  await once(server, 'listening')
  api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
})
after(() => new Promise((resolve) => server.close(resolve)))

test('serves existing categories and stable catalog IDs with canonical SKU prices', async () => {
  const categoryResponse = await fetch(api + '/categories')
  assert.equal(categoryResponse.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=(), usb=()')
  assert.equal(categoryResponse.headers.get('x-content-type-options'), 'nosniff')
  const { data: categories } = await categoryResponse.json()
  assert.equal(categories.length, 5)
  assert.ok(categories.some(({ slug }) => slug === 'ghee-sweets'))
  const { data, nextCursor } = await (await fetch(api + '/products')).json()
  assert.deepEqual(data.map(({ id }) => id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  assert.equal(nextCursor, null)
  const product = (await (await fetch(api + '/products/mysore-pak')).json()).data
  assert.deepEqual(product, data[0])
  assert.equal(product.currency, 'INR')
  assert.deepEqual(product.variants, [
    { sku: 'KS-1-250g', weight: '250g', pricePaise: 16000 },
    { sku: 'KS-1-500g', weight: '500g', pricePaise: 30000 },
    { sku: 'KS-1-1kg', weight: '1kg', pricePaise: 60000 },
  ])
})

test('applies search and category before pagination', async () => {
  const path = api + '/products?category=traditional-sweets&q=SWEET'
  const page = await (await fetch(path + '&limit=2')).json()
  assert.deepEqual(page.data.map(({ id }) => id), [1, 3])
  assert.equal(page.nextCursor, '3')
  const last = await (await fetch(path + '&cursor=' + page.nextCursor)).json()
  assert.deepEqual(last.data.map(({ id }) => id), [4, 5, 6, 10, 12, 13, 14])
  assert.equal(last.nextCursor, null)
  const search = await (await fetch(api + '/products?category=ghee-sweets&q=mysore')).json()
  assert.deepEqual(search.data.map(({ id }) => id), [16])
  assert.deepEqual(await (await fetch(api + '/products?category=gift-boxes')).json(), { data: [], nextCursor: null })
})

test('returns bounded validation errors or missing resources with a request ID', async () => {
  for (const [path, expected] of [
    ['/products?limit=0',400], ['/products?limit=51',400], ['/products?q=a&q=b',400],
    ['/products?cursor=-1',400], ['/products?category=missing',400], ['/products?extra=1',400],
    ['/products?q=' + 'a'.repeat(101),400], ['/products/missing',404], ['/products/%ZZ',400],
    ['/categories?q=test',400], ['/products/mysore-pak?extra=1',400],
  ]) {
    const response = await fetch(api + path)
    assert.equal(response.status, expected, path)
    const body = await response.json()
    assert.ok(body.error.code && body.error.message)
    assert.equal(body.requestId, response.headers.get('x-request-id'))
  }
})

test('production request logs include duration and route templates and omit user-controlled values', async t => {
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  t.after(() => { if (mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = mode })
  const logger = t.mock.method(console, 'warn', () => {})
  const marker = 'private-fixture-slug'
  const result = await fetch(api + '/products/' + marker + '?q=' + marker)
  await result.text()
  const record = JSON.parse(logger.mock.calls.find(call => call.arguments[0].includes(result.headers.get('x-request-id'))).arguments[0])
  assert.equal(record.route, '/api/v1/products/:slug')
  assert.equal(record.status, 400)
  assert.equal(record.level, 'WARN')
  assert.ok(record.durationMs >= 0)
  assert.ok(!JSON.stringify(record).includes(marker))
})

test('location errors return their response request ID and successful location lists still work', async () => {
  for (const [url, status] of [['countries?bad=1', 400], ['unavailable', 404]]) {
    const response = await fetch(api + '/locations/' + url)
    assert.equal(response.status, status)
    assert.equal((await response.json()).requestId, response.headers.get('x-request-id'))
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  const countries = await fetch(api + '/locations/countries')
  const list = (await countries.json()).data
  const country = code => list.find(item => item.code === code)
  assert.equal(country('IN').dial, '91')
  assert.equal(country('US').dial, '1')
  assert.equal('dial' in country('BV'), false, 'a code that is not a valid dialling code is left out')
})

test('limits rapid requests with consistent errors', async () => {
  const limited = createApp(1).listen(0, '127.0.0.1')
  try {
    await once(limited, 'listening')
    const url = 'http://127.0.0.1:' + limited.address().port + '/api/v1/categories'
    assert.equal((await fetch(url)).status, 200)
    const response = await fetch(url)
    assert.equal(response.status, 429)
    assert.equal((await response.json()).error.code, 'RATE_LIMITED')
  } finally {
    await new Promise((resolve) => limited.close(resolve))
  }
})

test('requires a fresh enquiry CAPTCHA when configured', async t => {
  const used = new Set()
  const captcha = { siteKey: 'fixture-site-key', async verify(token, action) {
    assert.equal(action, 'inquiry')
    if (token === 'outage') throw new Error('Provider unavailable')
    if (token !== 'fixture-valid' || used.has(token)) return false
    used.add(token)
    return true
  } }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, false, undefined, undefined, true, { captcha })
    .listen(0, '127.0.0.1')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); catalog.close() })
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/api/v1/inquiries'
  const post = token => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Inquiry-Request': '1',
      'Idempotency-Key': randomUUID(), ...(token ? { 'X-Captcha-Token': token } : {}) },
    body: JSON.stringify({ name: 'Fixture Customer', email: 'customer@example.invalid',
      subject: 'Fixture enquiry', message: 'A test enquiry.' }),
  })
  assert.deepEqual(await (await fetch(url + '/captcha')).json(), { data: { siteKey: 'fixture-site-key' } })
  assert.equal((await post()).status, 403)
  assert.equal((await post('invalid')).status, 403)
  assert.equal((await post('outage')).status, 503)
  assert.equal((await post('fixture-valid')).status, 201)
  assert.equal((await post('fixture-valid')).status, 403)
  assert.equal(catalog.inquiries().list().length, 1)
})

test('only enquiries that pass the security check count toward the enquiry limit', async t => {
  const captcha = { siteKey: 'fixture-site-key', verify: async token => token === 'fixture-valid' }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, false, undefined, undefined, true, { captcha })
    .listen(0, '127.0.0.1')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); catalog.close() })
  await once(server, 'listening')
  const post = token => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/inquiries', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Inquiry-Request': '1',
      'Idempotency-Key': randomUUID(), 'X-Captcha-Token': token },
    body: JSON.stringify({ name: 'Fixture Customer', email: 'customer@example.invalid',
      subject: 'Fixture enquiry', message: 'A test enquiry.' }),
  })
  for (let i = 0; i < 12; i++) assert.equal((await post('invalid')).status, 403)
  for (let i = 0; i < 10; i++) assert.equal((await post('fixture-valid')).status, 201)
  const limited = await post('fixture-valid')
  assert.equal(limited.status, 429)
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED')
  assert.equal(catalog.inquiries().list().length, 10)
})

test('rate limits clients independently only through an explicitly trusted proxy', async () => {
  for (const trustedProxies of [[], ['127.0.0.1']]) {
    const limited = createApp(1, undefined, false, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, false, undefined, { trustedProxies }).listen(0, '127.0.0.1')
    try {
      await once(limited, 'listening')
      const url = 'http://127.0.0.1:' + limited.address().port + '/api/v1/categories'
      const request = address => fetch(url, { headers: { 'X-Forwarded-For': address } })
      assert.equal((await request('192.0.2.1')).status, 200)
      assert.equal((await request('192.0.2.2')).status, trustedProxies.length ? 200 : 429)
      assert.equal((await request('192.0.2.1')).status, 429)
    } finally {
      await new Promise(resolve => limited.close(resolve))
    }
  }
})

test('API requests fail closed when the shared limiter cannot count a request', async t => {
  const store = new MemoryStore()
  store.increment = async () => { throw new Error('private store failure details') }
  const limited = createApp(1, undefined, false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, false, undefined, { store }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => limited.close(resolve)))
  await once(limited, 'listening')
  const base = 'http://127.0.0.1:' + limited.address().port
  const response = await fetch(base + '/api/v1/categories')
  assert.equal(response.status, 500)
  assert.equal((await response.json()).error.message, 'Request could not be completed.')
  assert.equal((await fetch(base + '/health/live')).status, 200)
})

test('Redis shares per-client quotas across API replicas', {
  skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires a disposable Redis instance',
}, async t => {
  const redis = createClient({
    url: process.env.SKS_RATE_LIMIT_TEST_REDIS_URL,
    disableOfflineQueue: true,
    socket: { reconnectStrategy: false, connectTimeout: 1500 },
  })
  await redis.connect()
  t.after(() => { if (redis.isOpen) redis.destroy() })
  const prefix = 'sks:test:rate:' + randomUUID() + ':'
  const endpoints = []
  for (let replica = 0; replica < 2; replica += 1) {
    const store = redisRateLimitStore(redis, prefix)
    const instance = createApp(1, undefined, false, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, false, undefined, { store, trustedProxies: ['127.0.0.1'] })
      .listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => instance.close(resolve)))
    await once(instance, 'listening')
    endpoints.push('http://127.0.0.1:' + instance.address().port + '/api/v1/categories')
  }
  const request = (endpoint, address) => fetch(endpoint, { headers: { 'X-Forwarded-For': address } })
  assert.equal((await request(endpoints[0], '192.0.2.1')).status, 200)
  assert.equal((await request(endpoints[1], '192.0.2.1')).status, 429)
  assert.equal((await request(endpoints[1], '192.0.2.2')).status, 200)
  assert.equal((await request(endpoints[0], '2001:db8:100::1')).status, 200)
  assert.equal((await request(endpoints[1], '2001:db8:100::2')).status, 429)
  assert.equal((await request(endpoints[1], '2001:db8:200::1')).status, 200)
  redis.destroy()
  assert.equal((await request(endpoints[0], '192.0.2.3')).status, 503)
  await redis.connect()
  assert.equal((await request(endpoints[0], '192.0.2.3')).status, 200)
  assert.equal((await request(endpoints[1], '192.0.2.1')).status, 429)
})

test('local commerce uses delivery fixtures and server prices without accepting client totals', async () => {
  assert.equal((await fetch(api + '/pincodes/600001')).status, 404)
  const catalog = catalogDatabase()
  const preview = createApp(undefined, catalog, true).listen(0, '127.0.0.1')
  try {
    await once(preview, 'listening')
    const root = 'http://127.0.0.1:' + preview.address().port + '/api/v1'
    assert.equal((await fetch(root + '/pincodes/60001')).status, 400)
    assert.equal((await fetch(root + '/pincodes/000000')).status, 400)
    const nationwide = await (await fetch(root + '/pincodes/110001')).json()
    assert.equal(nationwide.data.serviceable, true)
    assert.equal(nationwide.data.chargePaise, 9000)
    const { data: delivery } = await (await fetch(root + '/pincodes/600001')).json()
    assert.equal(delivery.serviceable, true)
    assert.equal(delivery.chargePaise, 5000)
    const date = delivery.earliestDate
    const slots = await (await fetch(root + `/delivery/slots?pincode=600001&date=${date}`)).json()
    assert.equal(slots.data.slots.length, 2)
    assert.equal((await fetch(root + '/delivery/slots?pincode=600001&date=2026-02-30')).status, 400)
    const body = { pincode: '600001', date, slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 2 }] }
    const quote = payload => fetch(root + '/checkout/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    const response = await quote(body)
    assert.equal(response.status, 200)
    const { data } = await response.json()
    assert.equal(data.mode, 'test')
    assert.equal(data.subtotalPaise, 32000)
    assert.equal(data.totalPaise, 37000)
    assert.equal((await quote({ ...body, totalPaise: 1 })).status, 400)
    assert.equal((await quote({ ...body, date: '2020-01-01' })).status, 409)
    assert.equal((await quote({ ...body, items: [{ sku: 'KS-1-250g', quantity: 13 }] })).status, 409)
    assert.equal((await quote({ ...body, items: [...body.items, ...body.items] })).status, 400)
    const writeHeaders = { 'Content-Type': 'application/json', 'X-Cart-Request': '1' }
    const add = await fetch(root + '/cart/items', {
      method: 'POST', headers: writeHeaders, body: JSON.stringify(body.items[0]),
    })
    assert.equal(add.status, 200)
    const cookie = add.headers.get('set-cookie')
    assert.match(cookie, /HttpOnly/i)
    const ownerHeaders = { ...writeHeaders, Cookie: cookie.split(';')[0] }
    const owner = await (await fetch(root + '/cart', { headers: ownerHeaders })).json()
    assert.equal(owner.data.subtotalPaise, 32000)
    const visitor = await (await fetch(root + '/cart')).json()
    assert.deepEqual(visitor.data.items, [])
    const line = root + '/cart/items/KS-1-250g'
    assert.equal((await fetch(line, { method: 'DELETE', headers: { Cookie: ownerHeaders.Cookie } })).status, 403)
    const updated = await fetch(line, { method: 'PATCH', headers: ownerHeaders, body: JSON.stringify({ quantity: 3 }) })
    assert.equal((await updated.json()).data.subtotalPaise, 48000)
    const product = catalog.list().find(item => item.id === 1)
    const fields = { name: product.name, category: product.category,
      pricePaise: Object.fromEntries(product.variants.map(variant => [variant.weight, variant.pricePaise])) }
    assert.equal(product.inStock, true)
    assert.equal(catalog.update(1, { ...fields, inStock: false }, 'fixture').inStock, false)
    const unavailable = await quote(body)
    assert.equal(unavailable.status, 409)
    assert.equal((await unavailable.json()).error.code, 'STOCK_UNAVAILABLE')
    assert.equal((await fetch(line, { method: 'PATCH', headers: ownerHeaders, body: JSON.stringify({ quantity: 4 }) })).status, 409)
    assert.equal((await fetch(line, { method: 'PATCH', headers: ownerHeaders, body: JSON.stringify({ quantity: 2 }) })).status, 200)
    const removed = await fetch(line, { method: 'DELETE', headers: ownerHeaders })
    assert.deepEqual((await removed.json()).data.items, [])
    assert.equal(catalog.update(1, { ...fields, inStock: true }, 'fixture').inStock, true)
    assert.equal((await quote(body)).status, 200)
  } finally {
    await new Promise(resolve => preview.close(resolve))
    catalog.close()
  }
})

test('Razorpay test checkout prices on the server and verifies only matching captured payments', async () => {
  const secret = randomUUID()
  const webhookSecret = randomUUID()
  const keys = { RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: secret, RAZORPAY_WEBHOOK_SECRET: webhookSecret,
    ADMIN_USERNAME: 'order-test', ADMIN_PASSWORD: randomUUID(), NODE_ENV: 'test' }
  const old = Object.fromEntries(Object.keys(keys).map(key => [key, process.env[key]]))
  let order
  let creates = 0
  let status = 'authorized'
  const provider = async (url, init) => {
    if (url.endsWith('/orders')) {
      creates++
      order = { ...JSON.parse(init.body), id: 'order_fixture' }
      return Response.json(order)
    }
    assert.ok(url.endsWith('/payments/pay_fixture'))
    return Response.json({ id: 'pay_fixture', order_id: order.id, amount: order.amount, currency: order.currency, status })
  }
  let preview
  const catalog = catalogDatabase()
  try {
    Object.assign(process.env, keys)
    // This gateway contract test injects a fixture customer. Session and CSRF checks run in foundation.test.mjs.
    const fixtureCustomer = (_req, res, next) => { res.locals.customerUid = 'fixture-buyer'; next() }
    preview = createApp(undefined, catalog, true, provider, undefined, undefined, undefined, undefined, undefined, undefined, true, fixtureCustomer).listen(0, '127.0.0.1')
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    await once(preview, 'listening')
    const root = 'http://127.0.0.1:' + preview.address().port + '/api/v1'
    assert.equal((await fetch(root + '/admin/orders')).status, 401)
    assert.equal((await fetch(root + '/admin/analytics')).status, 401)
    const signedIn = await fetch(root + '/admin/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
      body: JSON.stringify({ username: keys.ADMIN_USERNAME, password: keys.ADMIN_PASSWORD }),
    })
    assert.equal(signedIn.status, 200)
    const cookie = signedIn.headers.get('set-cookie').split(';')[0]
    const adminOrders = async () => (await (await fetch(root + '/admin/orders', { headers: { Cookie: cookie } })).json()).data
    const report = async () => (await (await fetch(root + '/admin/analytics?days=30&rank=revenue', { headers: { Cookie: cookie } })).json()).data.sales
    const locations = async path => (await (await fetch(root + '/locations/' + path)).json()).data
    assert.ok((await locations('countries')).some(country => country.code === 'IN' && country.name === 'India'))
    assert.ok((await locations('states?country=IN')).some(state => state.code === 'TN' && state.name === 'Tamil Nadu'))
    assert.ok((await locations('cities?country=IN&state=TN')).includes('Chennai'))
    assert.ok((await locations('postalcodes?country=IN&state=TN&city=Chennai')).includes('600001'))
    const { data: delivery } = await (await fetch(root + '/pincodes/110001')).json()
    const customer = { recipient: 'Fixture Guest', email: 'fixture@example.invalid', contact: '+919000000000',
      street: '12 Example Street', city: 'New Delhi', state: 'Delhi', country: 'India' }
    const payload = { pincode: '110001', date: delivery.earliestDate, slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 1 }], customer }
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }
    const post = (path, body) => fetch(root + path, { method: 'POST', headers, body: JSON.stringify(body) })
    assert.equal((await post('/payments/attempts', { ...payload, amount: 1 })).status, 400)
    assert.equal((await post('/payments/attempts', { ...payload, customer: { ...customer, contact: '1234' } })).status, 400)
    const begun = await post('/payments/attempts', payload)
    assert.equal(begun.status, 201)
    const { data: attempt } = await begun.json()
    assert.equal(attempt.amount, 25000)
    assert.equal(attempt.status, 'pending')
    const notifications = catalog.referenceNotifications()
    const messages = []
    const deliver = channel => (recipient, subject, message) => messages.push({ channel, recipient, subject, message })
    assert.equal(await notifications.deliver('email', deliver('email')), false)
    assert.deepEqual(await adminOrders(), [])
    assert.equal((await report()).revenuePaise, 0)
    const statusUrl = root + '/payments/attempts/' + attempt.reference + '/status'
    assert.equal((await fetch(statusUrl)).status, 404)
    const pending = (await (await fetch(statusUrl, { headers })).json()).data
    assert.equal(pending.status, 'pending')
    assert.equal(pending.customer, undefined)
    assert.equal((await post('/payments/attempts', payload)).status, 200)
    assert.equal((await post('/payments/attempts', { ...payload, customer: { ...customer, city: 'Chennai' } })).status, 409)
    assert.equal(creates, 1)
    const callback = { razorpay_order_id: 'order_fixture', razorpay_payment_id: 'pay_fixture', razorpay_signature: '0'.repeat(64) }
    assert.equal((await post('/payments/verify', callback)).status, 400)
    callback.razorpay_signature = createHmac('sha256', secret).update('order_fixture|pay_fixture').digest('hex')
    assert.equal((await (await post('/payments/verify', callback)).json()).data.status, 'pending')
    status = 'captured'
    const rawEvent = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: {
      id: 'pay_fixture', order_id: order.id, amount: order.amount, currency: order.currency, status,
    } } } })
    const signature = createHmac('sha256', webhookSecret).update(rawEvent).digest('hex')
    assert.equal((await fetch(root + '/webhooks/razorpay', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': '0'.repeat(64) }, body: rawEvent,
    })).status, 400)
    for (let i = 0; i < 2; i++) {
      const webhook = await fetch(root + '/webhooks/razorpay', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': signature }, body: rawEvent,
      })
      assert.equal(webhook.status, 204)
    }
    assert.equal((await (await post('/payments/verify', callback)).json()).data.status, 'captured')
    const orders = await adminOrders()
    assert.equal(orders.length, 1)
    assert.equal(orders[0].reference, attempt.reference)
    assert.equal(orders[0].quote.pincode, '110001')
    assert.deepEqual(orders[0].quote.customer, customer)
    assert.equal(orders[0].providerPaymentId, 'pay_fixture')
    assert.equal(orders[0].quote.lines[0].name, 'Mysore Pak')
    assert.equal(await notifications.deliver('email', deliver('email')), true)
    assert.equal(await notifications.deliver('sms', deliver('sms')), true)
    assert.equal(await notifications.deliver('sms', deliver('sms')), false)
    assert.deepEqual(messages.map(row => row.recipient), [customer.email, customer.contact])
    assert.ok(messages.every(row => row.message.includes(attempt.reference)))
    const admin = { Cookie: cookie, 'X-Admin-Request': '1' }
    const bulk = { ...admin, 'X-Admin-Confirm': 'archive-all' }
    const remove = (suffix, headers = admin) => fetch(root + '/admin/orders' + suffix, { method: 'DELETE', headers })
    assert.equal((await remove('', { 'X-Admin-Request': '1', 'X-Admin-Confirm': 'archive-all' })).status, 401)
    assert.equal((await remove('', admin)).status, 400)
    assert.equal((await remove('', { ...bulk, Origin: 'https://elsewhere.invalid' })).status, 403)
    assert.equal((await remove('/' + randomUUID()).then(r => r.json())).data.archived, 0)
    assert.equal((await remove('/' + attempt.reference).then(r => r.json())).data.archived, 1)
    assert.deepEqual(await adminOrders(), [])
    assert.equal((await (await fetch(statusUrl, { headers })).json()).data.status, 'captured')
    const extra = catalog.testPayments()
    const extraReference = randomUUID()
    extra.create('other-owner', extraReference, 'fixture', { totalPaise: 18000 })
    extra.attach.run('order_extra', extraReference)
    extra.resolve.run('captured', 'pay_extra', extraReference)
    assert.equal((await remove('', bulk).then(r => r.json())).data.archived, 1)
    assert.equal((await remove('', bulk).then(r => r.json())).data.archived, 0)
    assert.deepEqual(await adminOrders(), [])
    const sales = await report()
    assert.equal(sales.revenuePaise, 43_000)
    assert.equal(sales.orderCount, 2)
    assert.equal(sales.averagePaise, 21_500)
    assert.equal(sales.products[0].label, 'Mysore Pak')
    assert.deepEqual(sales.cities, [{ label: 'New Delhi, Delhi', count: 1 }])
    const audit = await fetch(root + '/admin/audit?action=Order+archived', { headers: admin })
    assert.equal(audit.status, 200)
    assert.equal((await audit.json()).data.events.length, 2)
  } finally {
    await new Promise(resolve => preview.close(resolve))
    catalog.close()
  }
})

test('preview mode serves the default announcements, cached for a minute', async () => {
  const { defaultAnnouncements } = await import('./dist/shared/announcements.js')
  const response = await fetch(api + '/announcements')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'public, max-age=60')
  assert.deepEqual(await response.json(), { data: { messages: [...defaultAnnouncements] } })
  assert.equal(defaultAnnouncements[0], 'Delivery All Over India')
})

// The home page lists: Vercel's CDN may answer them for a minute, and serve its last copy while Render wakes up.
// They never touch the session, so a shopper's cookie never changes them; errors are never cached.
test('the public product, category and offer lists are cacheable; their errors are not', async () => {
  const cdn = 'public, max-age=60, stale-while-revalidate=86400, stale-if-error=86400'
  const session = { Cookie: 'sks_session=fixture; sks_csrf=fixture' }
  for (const path of ['/products', '/products?category=ghee-sweets&limit=2', '/categories', '/special-offers']) {
    const response = await fetch(api + path, { headers: session })
    assert.equal(response.status, 200, path)
    assert.deepEqual([response.headers.get('cache-control'), response.headers.get('cdn-cache-control'), response.headers.get('set-cookie')],
      ['public, max-age=60', cdn, null], path)
    await response.body.cancel()
  }
  for (const path of ['/products?bad=1', '/products?limit=99', '/products?category=unknown-fixture', '/categories?bad=1', '/special-offers?bad=1']) {
    const response = await fetch(api + path)
    assert.equal(response.status, 400, path)
    assert.deepEqual([response.headers.get('cache-control'), response.headers.get('cdn-cache-control')], ['no-store', null], path)
    await response.body.cancel()
  }
})

test('announcement input follows the storefront client rules', async () => {
  const { announcementInput } = await import('./dist/server/infrastructure/announcements.js')
  const parse = messages => announcementInput.safeParse({ messages, version: 0 })
  assert.deepEqual(parse(['  Fresh today  ', '<b>hi</b>', 'x'.repeat(90), '😀'.repeat(90), 'Ends with a newline\n']).data.messages,
    ['Fresh today', '<b>hi</b>', 'x'.repeat(90), '😀'.repeat(90), 'Ends with a newline'])
  for (const messages of [[], Array(9).fill('a'), ['x'.repeat(91)], ['   '], ['a\nb'], ['a\u2028b'], ['a\u2029b'], ['a\tb'],
    ['a\u0000b'], ['a\u007fb'], ['a\u0085b'], ['a\ud800b'], [5], [null], 'a']) {
    assert.equal(parse(messages).success, false, JSON.stringify(messages))
  }
  assert.equal(announcementInput.safeParse({ messages: ['a'], version: 0, extra: 1 }).success, false)
  assert.equal(announcementInput.safeParse({ messages: ['a'], version: -1 }).success, false)
  assert.equal(announcementInput.safeParse({ messages: ['a'], version: 1.5 }).success, false)
  // R6-1: a save writes version + 1 into an INTEGER column, so the largest accepted version is 2^31 - 2.
  assert.equal(announcementInput.safeParse({ messages: ['a'], version: 2_147_483_646 }).success, true)
  assert.equal(announcementInput.safeParse({ messages: ['a'], version: 2_147_483_647 }).success, false)
})

test('an admin-added Seasonal Fruits category gets its own picture; other new categories keep the default', async () => {
  const { postgresCatalog } = await import('./dist/server/infrastructure/postgresCatalog.js')
  const rows = [{ name: 'Seasonal Fruits', slug: 'seasonal-fruits' }, { name: 'Fixture', slug: 'fixture' }, { name: 'Gift Boxes', slug: 'gift-boxes' }, { name: 'Constructor', slug: 'constructor' }]
  const categories = await postgresCatalog({ category: { findMany: async () => rows } }).categories()
  assert.deepEqual(categories.map(item => item.image), ['/brand/seasonal-fruits.webp', '/brand/indian-sweets-hero.webp', '/brand/sweetbox.webp', '/brand/indian-sweets-hero.webp'], 'a slug that names an Object member still gets the default picture')
})

test('an admin picture beats the built-in and default pictures, and the public list keeps its shape', async () => {
  const { postgresCatalog } = await import('./dist/server/infrastructure/postgresCatalog.js')
  const custom = 'https://res.cloudinary.com/fixture/image/upload/category-1.webp'
  const rows = [
    { name: 'Gift Boxes', slug: 'gift-boxes', imageObjectKey: custom },
    { name: 'Seasonal Fruits', slug: 'seasonal-fruits', imageObjectKey: null },
    { name: 'Constructor', slug: 'constructor', imageObjectKey: custom },
  ]
  const categories = await postgresCatalog({ category: { findMany: async () => rows } }).categories()
  assert.deepEqual(categories.map(item => item.image), [custom, '/brand/seasonal-fruits.webp', custom])
  assert.deepEqual(categories.map(Object.keys), [['name', 'slug', 'image', 'route'], ['name', 'slug', 'image', 'route'], ['name', 'slug', 'image', 'route']])
})

// Origin lock (ported with its code from the MySQL line, plus the storefront-edge twin and the report-only evidence).
const lockSecret = 'FixtureOriginLock' + 'a'.repeat(32)
const lockPayments = () => commercePaymentRoutes({}, (_req, _res, next) => next(),
  { keyId: 'rzp_test_Fixture', keySecret: 'fixture-key-secret', webhookSecret: 'fixture-webhook-secret' })
const quiet = () => {}

test('the origin lock admits only edge-signed requests and keys limits by CF-Connecting-IP', async () => {
  const secret = lockSecret
  const payments = lockPayments()
  const locked = createApp(2, undefined, false, undefined, undefined, undefined, undefined, undefined, payments, undefined, false,
    undefined, { trustedProxies: ['127.0.0.1'], originLock: originLock({ secret, edge: 'cloudflare' }, quiet) }).listen(0, '127.0.0.1')
  try {
    await once(locked, 'listening')
    const base = 'http://127.0.0.1:' + locked.address().port
    const get = (headers, path = '/api/v1/categories') => fetch(base + path, { headers })
    const signed = (address, extra = {}) => ({ 'X-SKS-Origin-Lock': secret, 'CF-Connecting-IP': address, ...extra })
    for (const headers of [{}, { 'X-SKS-Origin-Lock': secret.slice(0, -1) + 'b' }, { 'X-SKS-Origin-Lock': 'short' },
      { 'X-SKS-Origin-Lock': '' }, { 'CF-Connecting-IP': '192.0.2.9' }, { 'X-Forwarded-For': '192.0.2.9' }]) {
      const refused = await get(headers)
      assert.equal(refused.status, 403)
      const text = await refused.text()
      assert.equal(JSON.parse(text).error.code, 'ORIGIN_LOCKED')
      assert.ok(!text.includes(secret) && !JSON.stringify([...refused.headers]).includes(secret))
    }
    assert.equal((await get({}, '/health/ready')).status, 403)
    assert.equal((await get(signed('not-an-address'))).status, 400)
    assert.equal((await get({ 'X-SKS-Origin-Lock': secret })).status, 400)
    // Two requests a minute per client: a forged X-Forwarded-For changes nothing, CF-Connecting-IP picks the bucket.
    assert.equal((await get(signed('192.0.2.1', { 'X-Forwarded-For': '198.51.100.1' }))).status, 200)
    assert.equal((await get(signed('192.0.2.1', { 'X-Forwarded-For': '198.51.100.2' }))).status, 200)
    assert.equal((await get(signed('192.0.2.1', { 'X-Forwarded-For': '198.51.100.3' }))).status, 429)
    assert.equal((await get(signed('2001:db8::1'))).status, 200)

    const live = await get({}, '/health/live')
    assert.equal(live.status, 200)
    assert.deepEqual(await live.json(), { status: 'ok' })
    const post = (path, headers = {}) => fetch(base + path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', ...headers } })
    // The Razorpay webhook passes the lock and is judged by its own signature.
    const webhook = await post('/api/v1/webhooks/razorpay', { 'X-Razorpay-Signature': 'f'.repeat(64) })
    assert.equal(webhook.status, 400)
    assert.equal((await webhook.json()).error.code, 'INVALID_SIGNATURE')
    for (const path of ['/api/v1/inquiries', '/api/v1/webhooks/razorpay/', '/api/v1/payments/webhooks/razorpay']) {
      const refused = await post(path)
      assert.equal(refused.status, 403)
      assert.equal((await refused.json()).error.code, 'ORIGIN_LOCKED')
    }
    // OL-1: edge-signed webhooks are limited per client, so unsigned junk shares one bucket and cannot fill theirs.
    const webhookStatus = async headers => (await post('/api/v1/webhooks/razorpay', { 'X-Razorpay-Signature': 'f'.repeat(64), ...headers })).status
    for (const address of ['198.51.100.10', '198.51.100.11', '198.51.100.12']) assert.equal(await webhookStatus(signed(address)), 400)
    assert.equal(await webhookStatus({}), 400)
    assert.equal(await webhookStatus({ 'CF-Connecting-IP': '198.51.100.13' }), 429)
    assert.equal(await webhookStatus(signed('198.51.100.14')), 400)
  } finally {
    await new Promise(resolve => locked.close(resolve))
  }
})

test('on the storefront edge the lock keys limits by the leftmost X-Forwarded-For entry and exempts only the exact health checks', async () => {
  const secret = lockSecret
  const payments = lockPayments()
  // No trusted proxies, as in production: the lock reads X-Forwarded-For before the app drops it.
  const locked = createApp(2, undefined, false, undefined, undefined, undefined, undefined, undefined, payments, undefined, false,
    undefined, { originLock: originLock({ secret, edge: 'vercel' }, quiet) }).listen(0, '127.0.0.1')
  try {
    await once(locked, 'listening')
    const base = 'http://127.0.0.1:' + locked.address().port
    const get = (headers, path = '/api/v1/categories', method = 'GET') => fetch(base + path, { method, headers })
    const signed = (forwarded, extra = {}) => ({ 'X-SKS-Origin-Lock': secret, 'X-Forwarded-For': forwarded, ...extra })
    for (const headers of [{}, { 'X-SKS-Origin-Lock': secret.slice(0, -1) + 'b' }, { 'X-SKS-Origin-Lock': 'short' },
      { 'X-SKS-Origin-Lock': '' }, { 'CF-Connecting-IP': '192.0.2.9' }, { 'X-Forwarded-For': '192.0.2.9' },
      { 'X-Forwarded-For': '192.0.2.9, 10.0.0.1' }, { 'X-Real-IP': '192.0.2.9' }]) {
      const refused = await get(headers)
      assert.equal(refused.status, 403)
      const text = await refused.text()
      assert.equal(JSON.parse(text).error.code, 'ORIGIN_LOCKED')
      assert.ok(!text.includes(secret) && !JSON.stringify([...refused.headers]).includes(secret))
    }
    assert.equal((await get({}, '/health/ready')).status, 200)
    for (const [method, path] of [['GET', '/health/ready/'], ['GET', '/Health/Ready'], ['HEAD', '/health/ready'], ['GET', '/health/live/']]) {
      assert.equal((await get({}, path, method)).status, 403, method + ' ' + path)
    }
    assert.equal((await get(signed('not-an-address, 10.0.0.1'))).status, 400)
    assert.equal((await get({ 'X-SKS-Origin-Lock': secret })).status, 400)
    // Two requests a minute per client: only the leftmost entry picks the bucket, whatever else is forged.
    const forged = n => ({ 'CF-Connecting-IP': '198.51.100.' + n, 'X-Real-IP': '198.51.100.' + n })
    assert.equal((await get(signed('192.0.2.1, 10.0.0.1', forged(1)))).status, 200)
    assert.equal((await get(signed('192.0.2.1, 10.0.0.2', forged(2)))).status, 200)
    assert.equal((await get(signed('192.0.2.1, 10.0.0.3', forged(3)))).status, 429)
    assert.equal((await get(signed('2001:db8::1, 10.0.0.1'))).status, 200)

    const live = await get({}, '/health/live')
    assert.equal(live.status, 200)
    assert.deepEqual(await live.json(), { status: 'ok' })
    const post = (path, headers = {}) => fetch(base + path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', ...headers } })
    const webhook = await post('/api/v1/webhooks/razorpay', { 'X-Razorpay-Signature': 'f'.repeat(64) })
    assert.equal(webhook.status, 400)
    assert.equal((await webhook.json()).error.code, 'INVALID_SIGNATURE')
    for (const path of ['/api/v1/inquiries', '/api/v1/webhooks/razorpay/', '/api/v1/payments/webhooks/razorpay']) {
      const refused = await post(path)
      assert.equal(refused.status, 403)
      assert.equal((await refused.json()).error.code, 'ORIGIN_LOCKED')
    }
    const webhookStatus = async headers => (await post('/api/v1/webhooks/razorpay', { 'X-Razorpay-Signature': 'f'.repeat(64), ...headers })).status
    for (const address of ['198.51.100.10', '198.51.100.11', '198.51.100.12']) assert.equal(await webhookStatus(signed(address + ', 10.0.0.1')), 400)
    assert.equal(await webhookStatus({}), 400)
    assert.equal(await webhookStatus({ 'X-Forwarded-For': '198.51.100.13' }), 429)
    assert.equal(await webhookStatus(signed('198.51.100.14, 10.0.0.1')), 400)
  } finally {
    await new Promise(resolve => locked.close(resolve))
  }
})

test('in report-only mode unsigned requests pass on the socket address while signed clients keep their own limits', async t => {
  const secret = lockSecret
  const locked = createApp(2, undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false,
    undefined, { originLock: originLock({ secret, edge: 'vercel', reportOnly: true }, quiet) }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => locked.close(resolve)))
  await once(locked, 'listening')
  const get = async headers => (await fetch('http://127.0.0.1:' + locked.address().port + '/api/v1/categories', { headers })).status
  const signed = forwarded => ({ 'X-SKS-Origin-Lock': secret, 'X-Forwarded-For': forwarded })
  // Signed without an address, then spoofed headers: all pass the lock and share the socket's bucket.
  assert.equal(await get({ 'X-SKS-Origin-Lock': secret }), 200)
  assert.equal(await get({ 'X-Forwarded-For': '192.0.2.1', 'X-Real-IP': '192.0.2.1' }), 200)
  assert.equal(await get({ 'X-SKS-Origin-Lock': 'wrong', 'CF-Connecting-IP': '192.0.2.2', 'X-Forwarded-For': '192.0.2.2' }), 429)
  for (const status of [200, 200, 429]) assert.equal(await get(signed('198.51.100.1, 10.0.0.1')), status)
  assert.equal(await get(signed('198.51.100.2, 10.0.0.1')), 200)
})

test('origin lock evidence counts refusals by reason, method and route, never an address or header value, and a flush empties it', async t => {
  const secret = lockSecret
  const lines = []
  const lock = originLock({ secret, edge: 'vercel' }, line => lines.push(line))
  const locked = createApp(undefined, undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false,
    undefined, { originLock: lock }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => locked.close(resolve)))
  await once(locked, 'listening')
  const base = 'http://127.0.0.1:' + locked.address().port
  const id = randomUUID()
  const send = (path, headers = {}, method = 'GET') => fetch(base + path, { method, headers })
  const spoofed = { 'X-Forwarded-For': '192.0.2.77', 'X-Real-IP': '198.51.100.88', 'X-SKS-Origin-Lock': 'wrong-' + id }
  assert.equal((await send('/api/v1/products/' + id, spoofed)).status, 403)
  assert.equal((await send('/api/v1/products/' + id + '?ref=' + id)).status, 403)
  assert.equal((await send('/api/v1/inquiries', spoofed, 'POST')).status, 403)
  assert.equal((await send('/health/ready/')).status, 403)
  assert.equal((await send('/health/live')).status, 200)
  assert.equal((await send('/api/v1/categories', { 'X-SKS-Origin-Lock': secret, 'X-Forwarded-For': 'not-' + id })).status, 400)
  assert.equal((await send('/api/v1/categories', { 'X-SKS-Origin-Lock': secret, 'X-Forwarded-For': '192.0.2.77, 10.0.0.1', 'X-Real-IP': '192.0.2.77' })).status, 200)
  assert.equal((await send('/api/v1/categories', { 'X-SKS-Origin-Lock': secret, 'X-Forwarded-For': '192.0.2.78, 10.0.0.1', 'X-Real-IP': '198.51.100.88' })).status, 200)
  lock.flush()
  const line = (reason, method, route, count) => ({ event: 'origin_lock_report', mode: 'enforced', reason, method, route, count })
  assert.deepEqual(lines.map(text => JSON.parse(text)), [
    line('unsigned', 'GET', '/api/:x/products/:x', 2),
    line('unsigned', 'POST', '/api/:x/inquiries', 1),
    line('unsigned', 'GET', '/health/ready/', 1),
    line('signed_no_address', 'GET', '/api/:x/categories', 1),
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed', count: 3 },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', count: 1, xff: 1, left: { doc: false, eq: [] },
      right: { doc: false, eq: [] }, right2: null, vff: null, rip: null, vpf: null },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', count: 1, xff: 2, left: { doc: true, eq: ['rip'] },
      right: { doc: false, eq: [] }, right2: { doc: true, eq: ['rip'] }, vff: null, rip: { n: 1, docFirst: true, docLast: true }, vpf: null },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', count: 1, xff: 2, left: { doc: true, eq: [] },
      right: { doc: false, eq: [] }, right2: { doc: true, eq: [] }, vff: null, rip: { n: 1, docFirst: true, docLast: true }, vpf: null },
  ])
  for (const value of [id, secret, '192.0.2.77', '192.0.2.78', '198.51.100.88', '10.0.0.1']) assert.ok(!lines.join('\n').includes(value), value)
  lines.length = 0
  lock.flush()
  assert.deepEqual(lines, [])
})

test('origin lock evidence stays bounded: about 50 routes then other, unknown methods as OTHER, odd segments as :x', () => {
  const lines = []
  const lock = originLock({ secret: lockSecret, edge: 'vercel' }, line => lines.push(line))
  const read = (method, path) => lock.read({ method, path, headers: {} }, { locals: {} }, () => {})
  const word = n => [...n.toString(26)].map(digit => String.fromCharCode(97 + parseInt(digit, 26))).join('')
  for (let n = 0; n < 1000; n++) read('GET', '/api/' + word(n))
  read('BREW', '/api/tea')
  lock.flush()
  const counted = lines.map(text => JSON.parse(text))
  assert.equal(counted.length, 52)
  assert.equal(counted.reduce((sum, entry) => sum + entry.count, 0), 1001)
  assert.deepEqual(counted.slice(-2).map(({ method, route, count }) => ({ method, route, count })),
    [{ method: 'GET', route: 'other', count: 950 }, { method: 'OTHER', route: 'other', count: 1 }])
  assert.equal(evidenceRoute('/api/v1/products/' + 'a'.repeat(33)), '/api/:x/products/:x')
  assert.equal(evidenceRoute('/api/' + 'a'.repeat(32)), '/api/' + 'a'.repeat(32))
  assert.equal(evidenceRoute('/a/b/c/d/e/f'), '/a/b/c/d/:more')
  assert.equal(evidenceRoute('/Health/Ready/'), '/Health/Ready/')
  assert.equal(evidenceRoute('/x%2Fy/a_b'), '/:x/:x')
})

// Where each forwarding header's entries land, as counts and flags only: the entry count, which edge header the leftmost,
// rightmost and second-from-right X-Forwarded-For entries equal, and whether each is a documentation address.
test('origin lock evidence counts signed forwarding layouts with documentation flags and never logs an address', () => {
  const lines = []
  const lock = originLock({ secret: lockSecret, edge: 'vercel' }, line => lines.push(line))
  const read = headers => {
    const req = { method: 'GET', path: '/api/v1/categories', headers }
    lock.read(req, { locals: {} }, () => {})
    return req
  }
  const layout = { 'x-sks-origin-lock': lockSecret, 'x-forwarded-for': '203.0.113.9, 10.1.2.3,10.9.9.9',
    'x-vercel-forwarded-for': '203.0.113.10, 10.1.2.3', 'x-real-ip': '10.9.9.9', 'x-vercel-proxied-for': '10.1.2.3' }
  const first = read({ ...layout })
  read({ ...layout })
  // The client is still the leftmost entry: this report changes nothing about how the client is chosen.
  assert.equal(first.ip, '203.0.113.9')
  assert.deepEqual(Object.keys(first.headers), [])
  read({ 'x-forwarded-for': '192.0.2.5' })
  read({ 'x-sks-origin-lock': lockSecret })
  lock.flush()
  const counted = lines.map(text => JSON.parse(text))
  assert.deepEqual(counted, [
    { event: 'origin_lock_report', mode: 'enforced', reason: 'unsigned', method: 'GET', route: '/api/:x/categories', count: 1 },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_no_address', method: 'GET', route: '/api/:x/categories', count: 1 },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed', count: 3 },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', count: 2, xff: 3, left: { doc: true, eq: [] },
      right: { doc: false, eq: ['rip'] }, right2: { doc: false, eq: ['vff.last', 'vpf'] },
      vff: { n: 2, docFirst: true, docLast: false }, rip: { n: 1, docFirst: false, docLast: false }, vpf: { n: 1, docFirst: false, docLast: false } },
    { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', count: 1, xff: 0, left: null, right: null, right2: null,
      vff: null, rip: null, vpf: null },
  ])
  for (const value of [lockSecret, '203.0.113', '10.1.2.3', '10.9.9.9', '192.0.2.5', '203.0.113.10']) assert.ok(!lines.join('\n').includes(value), value)
})

test('origin lock layouts stay bounded: about 30 distinct layouts, then other, and the Cloudflare edge counts none', () => {
  const lines = []
  const lock = originLock({ secret: lockSecret, edge: 'vercel' }, line => lines.push(line))
  const read = headers => lock.read({ method: 'GET', path: '/api/v1/categories', headers: { 'x-sks-origin-lock': lockSecret, ...headers } },
    { locals: {} }, () => {})
  let sent = 0
  for (let n = 1; n <= 12; n++) {
    const forwarded = Array.from({ length: n }, (_, i) => '10.0.0.' + (i + 1))
    for (const real of [undefined, forwarded[0], forwarded.at(-1), '198.51.100.1']) {
      for (const vercel of [undefined, '10.0.0.1', '203.0.113.1, 10.0.0.1']) {
        read({ 'x-forwarded-for': forwarded.join(', '), ...(real ? { 'x-real-ip': real } : {}), ...(vercel ? { 'x-vercel-forwarded-for': vercel } : {}) })
        sent++
      }
    }
  }
  lock.flush()
  const counted = lines.map(text => JSON.parse(text))
  const layouts = counted.filter(entry => entry.reason === 'signed_layout')
  assert.equal(layouts.length, 33)
  // Inputs that repeat a layout add to its count, so only the sum is fixed: 32 layouts, then everything else as other.
  assert.deepEqual(layouts.at(-1), { event: 'origin_lock_report', mode: 'enforced', reason: 'signed_layout', layout: 'other',
    count: sent - layouts.slice(0, -1).reduce((sum, entry) => sum + entry.count, 0) })
  assert.ok(layouts.at(-1).count > 0 && layouts.slice(0, -1).every(entry => entry.layout === undefined))
  assert.equal(layouts.reduce((sum, entry) => sum + entry.count, 0), sent)
  assert.deepEqual(counted.find(entry => entry.reason === 'signed'), { event: 'origin_lock_report', mode: 'enforced', reason: 'signed', count: sent })
  // More than ten entries read as ten.
  assert.ok(layouts.every(entry => entry.layout === 'other' || entry.xff <= 10))
  lines.length = 0
  lock.flush()
  assert.deepEqual(lines, [])

  const cloudflare = originLock({ secret: lockSecret, edge: 'cloudflare' }, line => lines.push(line))
  cloudflare.read({ method: 'GET', path: '/api/v1/categories', headers: { 'x-sks-origin-lock': lockSecret, 'cf-connecting-ip': '10.0.0.1',
    'x-forwarded-for': '10.0.0.1' } }, { locals: {} }, () => {})
  cloudflare.flush()
  assert.deepEqual(lines, [])
})

test('documentation addresses are the three IPv4 test networks only', () => {
  for (const value of ['192.0.2.0', '192.0.2.255', '198.51.100.7', '203.0.113.200']) assert.equal(documentationAddress(value), true, value)
  for (const value of ['192.0.3.1', '198.51.101.1', '203.0.113.256', '203.0.113.5:80', '10.0.0.1', '2001:db8::1', '', 'x192.0.2.1', '192.0.2.1x'])
    assert.equal(documentationAddress(value), false, value)
})

test('the lock and client headers never reach a route handler, with the lock enforced, report-only or off', async t => {
  const seen = []
  const probe = Router().get('/headers', (req, res) => { seen.push(Object.keys(req.headers)); res.json({}) })
  const headers = { 'X-SKS-Origin-Lock': lockSecret, 'X-Forwarded-For': '192.0.2.1, 10.0.0.1', 'X-Real-IP': '192.0.2.1', 'CF-Connecting-IP': '192.0.2.1',
    'X-Vercel-Forwarded-For': '192.0.2.1', 'X-Vercel-Proxied-For': '192.0.2.1' }
  for (const lock of [originLock({ secret: lockSecret, edge: 'vercel' }, quiet), originLock({ secret: lockSecret, edge: 'vercel', reportOnly: true }, quiet), undefined]) {
    const server = createApp(undefined, undefined, false, undefined, undefined, probe, undefined, undefined, undefined, undefined, false,
      undefined, { originLock: lock }).listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    await once(server, 'listening')
    assert.equal((await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/headers', { headers })).status, 200)
    const hidden = lock ? ['x-sks-origin-lock', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'x-vercel-forwarded-for', 'x-vercel-proxied-for']
      : ['x-sks-origin-lock', 'x-forwarded-for']
    assert.deepEqual(seen.pop().filter(name => hidden.includes(name)), [], lock ? 'lock on' : 'lock off')
  }
})

test('two signed clients get their own /api and enquiry limits', async t => {
  const signed = address => ({ 'X-SKS-Origin-Lock': lockSecret, 'X-Forwarded-For': address + ', 10.0.0.1' })
  const keys = response => (response.headers.get('ratelimit-policy') ?? '').match(/pk=:[^:]+:/g) ?? []
  const start = async app => {
    const server = app.listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  const api = await start(createApp(2, undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false,
    undefined, { originLock: originLock({ secret: lockSecret, edge: 'vercel' }, quiet) }))
  const first = await fetch(api + '/api/v1/categories', { headers: signed('192.0.2.1') })
  const second = await fetch(api + '/api/v1/categories', { headers: signed('192.0.2.2') })
  assert.equal(keys(first).length, 1)
  assert.notDeepEqual(keys(first), keys(second))
  assert.equal((await fetch(api + '/api/v1/categories', { headers: signed('192.0.2.1') })).status, 200)
  assert.equal((await fetch(api + '/api/v1/categories', { headers: signed('192.0.2.1') })).status, 429)
  assert.equal((await fetch(api + '/api/v1/categories', { headers: signed('192.0.2.2') })).status, 200)

  const catalog = catalogDatabase(':memory:')
  t.after(() => catalog.close())
  const captcha = { siteKey: 'fixture-site-key', verify: async token => token === 'fixture-valid' }
  const enquiries = await start(createApp(undefined, catalog, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, false,
    undefined, { originLock: originLock({ secret: lockSecret, edge: 'vercel' }, quiet) }, true, { captcha }))
  const post = address => fetch(enquiries + '/api/v1/inquiries', {
    method: 'POST', headers: { ...signed(address), 'Content-Type': 'application/json', 'X-Inquiry-Request': '1',
      'Idempotency-Key': randomUUID(), 'X-Captcha-Token': 'fixture-valid' },
    body: JSON.stringify({ name: 'Fixture Customer', email: 'customer@example.invalid', subject: 'Fixture enquiry', message: 'A test enquiry.' }),
  })
  const enquiryKeys = []
  for (let i = 0; i < 10; i++) {
    const response = await post('192.0.2.1')
    assert.equal(response.status, 201)
    enquiryKeys.push(keys(response))
  }
  assert.equal((await post('192.0.2.1')).status, 429)
  const other = await post('192.0.2.2')
  assert.equal(other.status, 201)
  assert.equal(enquiryKeys[0].length, 2)
  assert.deepEqual(keys(other).filter(key => enquiryKeys[0].includes(key)), [])
})
