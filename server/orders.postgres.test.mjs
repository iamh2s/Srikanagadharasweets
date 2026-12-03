import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createFoundation } from './dist/server/infrastructure/foundation.js'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createClient } from 'redis'
import { adminMappingStatus, firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { commercePaymentRoutes, createCommercePaymentService } from './dist/server/infrastructure/commercePayments.js'

test('PostgreSQL serializes stock holds and applies verified Razorpay captures once', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(() => db.$disconnect())
  assert.equal(await db.commerceOrder.count(), 0, 'Provide a fresh disposable database.')
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-a' }, { firebaseUid: 'fixture-b' }] })
  const day = new Date('2026-11-26T00:00:00Z')
  await db.product.create({ data: {
    name: 'Fixture sweet', slug: 'fixture-sweet', description: 'Stock exercise',
    category: { create: { name: 'Fixture', slug: 'fixture' } },
    variants: { create: [
      { sku: 'KS-1-250g', weightGrams: 250, pricePaise: 18000, inventory: { create: { dispatchDate: day, stock: 1 } } },
      { sku: 'KS-1-500g', weightGrams: 500, pricePaise: 35000 },
    ] },
  } })
  let now = Date.parse('2026-11-25T05:00:00Z')
  const fixtureCustomer = (req, res, next) => {
    const uid = req.get('X-Order-Test-Actor')
    if (!uid) return res.sendStatus(401)
    res.locals.customerUid = uid
    next()
  }
  const secret = randomUUID()
  const webhookSecret = randomUUID()
  const gatewayPayments = new Map()
  const failingProvider = new Set()
  let attemptsCreated = 0
  let refundRequests = 0
  let pendingRefund
  const provider = async (url, init) => {
    if (url.endsWith('/refund')) {
      refundRequests++
      const { amount, receipt } = JSON.parse(init.body)
      pendingRefund = { id: 'rfnd_fixture', payment_id: 'pay_fixture1', amount, receipt, currency: 'INR', status: 'pending' }
      return Response.json(pendingRefund)
    }
    if (url.endsWith('/refunds/rfnd_fixture')) return Response.json({ ...pendingRefund, status: 'processed' })
    if (url.endsWith('/orders')) return Response.json({ ...JSON.parse(init.body), id: 'order_fixture' + ++attemptsCreated })
    if (url.endsWith('/payments')) {
      const orderId = url.split('/').at(-2)
      if (failingProvider.has(orderId)) return new Response(null, { status: 503 })
      return Response.json({ items: [...gatewayPayments.values()].filter(payment => payment.order_id === orderId) })
    }
    return Response.json(gatewayPayments.get(url.split('/').at(-1)))
  }
  const orders = customerOrderRoutes(db, fixtureCustomer, () => now)
  const payments = commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret: secret, webhookSecret }, provider, () => now,
    (req, res, next) => {
      if (req.get('X-Order-Test-Admin') !== 'fixture-admin') return res.sendStatus(403)
      res.locals.adminUid = 'fixture-admin'
      next()
    })
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined, orders, payments)
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    catalog.close()
  })
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/orders'
  const order = {
    address: { recipient: 'Test Guest', contact: '+919000000000', street: 'Example Street',
      city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' },
    date: '2026-11-26', slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 1 }],
  }
  const post = (uid, key, input = order) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid, 'Idempotency-Key': key },
    body: JSON.stringify(input),
  })
  assert.equal((await fetch(endpoint)).status, 401)
  const attempts = [{ uid: 'fixture-a', key: randomUUID() }, { uid: 'fixture-b', key: randomUUID() }]
  const first = await Promise.all(attempts.map(({ uid, key }) => post(uid, key)))
  assert.deepEqual(first.map(response => response.status).sort(), [201, 409])
  const winner = first.findIndex(response => response.status === 201)
  const owner = attempts[winner]
  const other = attempts[1 - winner]
  const { data } = await first[winner].json()
  assert.equal(data.totalPaise, 23000)
  assert.equal(data.status, 'AWAITING_PAYMENT')
  assert.equal(data.deliveryAddress.contact, '+919000000000')
  assert.equal((await fetch(endpoint + '/' + data.id, { headers: { 'X-Order-Test-Actor': other.uid } })).status, 404)
  assert.equal((await post(owner.uid, owner.key)).status, 200)
  assert.equal((await post(owner.uid, owner.key, { ...order, slotId: 'afternoon' })).status, 409)
  assert.equal((await post(owner.uid, randomUUID(), { ...order, totalPaise: 1 })).status, 400)
  now += 16 * 60_000
  assert.equal((await (await post(owner.uid, owner.key)).json()).data.status, 'HOLD_EXPIRED')
  assert.equal((await post(other.uid, other.key, { ...order, items: [...order.items, { sku: 'KS-1-500g', quantity: 1 }] })).status, 409)
  assert.equal(await db.commerceOrder.count(), 1)
  assert.equal((await post(other.uid, other.key)).status, 201)
  now += 15 * 60_000
  const history = await fetch(endpoint, { headers: { 'X-Order-Test-Actor': owner.uid } })
  const { data: listed } = await history.json()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].status, 'EXPIRED')
  assert.equal(await db.commerceOrderLine.count(), 2)

  const readOnly = customerOrderRoutes(db, fixtureCustomer, () => now, false)
  const historyServer = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    readOnly, undefined, undefined, false, undefined, undefined, false).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => historyServer.close(resolve)))
  await once(historyServer, 'listening')
  const historyBase = 'http://127.0.0.1:' + historyServer.address().port + '/api/v1'
  const historyRequest = (uid, path, method = 'GET') =>
    fetch(historyBase + path, { method, headers: { 'X-Order-Test-Actor': uid } })
  assert.deepEqual((await (await historyRequest(owner.uid, '/orders')).json()).data.map(order => order.id), [data.id])
  assert.equal((await historyRequest(owner.uid, '/orders/' + data.id)).status, 200)
  assert.equal((await historyRequest(other.uid, '/orders/' + data.id)).status, 404)
  assert.equal((await historyRequest(owner.uid, '/orders', 'POST')).status, 404)
  assert.equal((await historyRequest(owner.uid, '/pincodes/600001')).status, 404)

  const api = endpoint.replace(/\/orders$/, '')
  const pay = (path, uid, body) => fetch(api + '/payments/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid }, body: JSON.stringify(body),
  })
  const createOrder = async () => {
    const response = await post(owner.uid, randomUUID())
    assert.equal(response.status, 201)
    return (await response.json()).data
  }
  const createPayment = async orderId => {
    const response = await pay('attempts', owner.uid, { orderId })
    assert.equal(response.status, 201)
    return (await response.json()).data
  }
  async function webhook(payment, eventId) {
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } })
    return fetch(api + '/webhooks/razorpay', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Razorpay-Event-Id': eventId,
      'X-Razorpay-Signature': createHmac('sha256', webhookSecret).update(body).digest('hex'),
    }, body })
  }
  const selected = await createOrder()
  assert.equal((await pay('attempts', other.uid, { orderId: selected.id })).status, 404)
  const attempt = await createPayment(selected.id)
  assert.equal(attempt.amountPaise, 23000)
  assert.equal((await pay('attempts', owner.uid, { orderId: selected.id })).status, 200)
  assert.equal(attemptsCreated, 1)
  const captured = { id: 'pay_fixture1', order_id: attempt.providerOrderId, amount: attempt.amountPaise, currency: 'INR', status: 'captured' }
  gatewayPayments.set(captured.id, { ...captured, status: 'authorized' })
  const verification = { orderId: selected.id, razorpay_order_id: captured.order_id, razorpay_payment_id: captured.id,
    razorpay_signature: createHmac('sha256', secret).update(captured.order_id + '|' + captured.id).digest('hex') }
  assert.equal((await pay('verify', owner.uid, { ...verification, razorpay_signature: '0'.repeat(64) })).status, 400)
  assert.equal((await (await pay('verify', owner.uid, verification)).json()).data.status, 'PENDING')
  gatewayPayments.set(captured.id, captured)
  const racing = await Promise.all([pay('verify', owner.uid, verification), webhook(captured, 'test_event_1')])
  assert.equal(racing[0].status, 200)
  assert.equal((await racing[0].json()).data.status, 'PAID')
  assert.equal(racing[1].status, 204)
  assert.equal((await webhook(captured, 'test_event_1')).status, 204)
  assert.equal(await db.commercePaymentEvent.count(), 1)
  assert.equal((await db.inventoryDay.findFirst()).stock, 0)
  assert.equal((await post(other.uid, randomUUID())).status, 409)
  const inventory = await db.inventoryDay.findFirstOrThrow()
  await db.inventoryDay.update({ where: { variantId_dispatchDate: { variantId: inventory.variantId, dispatchDate: day } }, data: { stock: 2 } })
  const wrong = await createOrder()
  const wrongAttempt = await createPayment(wrong.id)
  const wrongCapture = { ...captured, id: 'pay_fixture2', order_id: wrongAttempt.providerOrderId, amount: 1 }
  assert.equal((await webhook(wrongCapture, 'test_event_2')).status, 204)
  assert.equal((await db.commerceOrder.findUnique({ where: { id: wrong.id } })).paymentState, 'PAYMENT_REVIEW')
  const late = await createOrder()
  const lateAttempt = await createPayment(late.id)
  now += 16 * 60_000
  assert.equal((await webhook({ ...captured, id: 'pay_fixture3', order_id: lateAttempt.providerOrderId }, 'test_event_3')).status, 204)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: late.id } })).reviewReason, 'HOLD_EXPIRED')
  assert.equal((await db.inventoryDay.findFirst()).stock, 2)
  const reviewUrl = api + '/admin/payment-review'
  assert.equal((await fetch(reviewUrl)).status, 403)
  const adminHeaders = { 'X-Order-Test-Admin': 'fixture-admin' }
  const refundUrl = api + '/admin/refunds'
  const requestRefund = (key, amountPaise) => fetch(refundUrl, { method: 'POST', headers: {
    ...adminHeaders, 'Content-Type': 'application/json', 'Idempotency-Key': key,
  }, body: JSON.stringify({ orderId: selected.id, amountPaise, reason: 'CUSTOMER_REQUEST' }) })
  assert.equal((await fetch(refundUrl)).status, 403)
  const refundKey = randomUUID()
  const requests = await Promise.all([requestRefund(refundKey, 16000), requestRefund(refundKey, 16000)])
  assert.deepEqual(requests.map(result => result.status).sort(), [200, 201])
  const refund = (await requests[0].json()).data
  assert.equal(refundRequests, 1)
  assert.equal((await requestRefund(randomUUID(), 10000)).status, 409)
  const checked = await fetch(refundUrl + '/' + refund.id + '/check', { method: 'POST', headers: adminHeaders })
  assert.equal((await checked.json()).data.state, 'PROCESSED')
  const balances = (await (await fetch(refundUrl, { headers: adminHeaders })).json()).data
  assert.equal(balances.find(item => item.orderId === selected.id).remainingPaise, 7000)

  const review = (await (await fetch(reviewUrl, { headers: adminHeaders })).json()).data
  assert.ok(review.some(row => row.orderId === late.id && row.reviewReason === 'HOLD_EXPIRED'))
  assert.ok(review.some(row => row.orderId === wrong.id && row.reviewReason === 'AMOUNT_OR_CURRENCY'))
  const missed = await createOrder()
  const missedAttempt = await createPayment(missed.id)
  gatewayPayments.set('pay_fixture4', { ...captured, id: 'pay_fixture4', order_id: missedAttempt.providerOrderId })
  const reconcile = () => fetch(reviewUrl + '/' + missed.id + '/reconcile', { method: 'POST', headers: adminHeaders })
  assert.equal((await (await reconcile()).json()).data.outcome, 'paid')
  assert.equal((await (await reconcile()).json()).data.outcome, 'duplicate')
  assert.equal((await db.inventoryDay.findFirst()).stock, 1)
  const schedule = createCommercePaymentService(db, { keyId: 'rzp_test_fixture', keySecret: secret }, provider, () => now)
  const automatic = await createOrder()
  const automaticAttempt = await createPayment(automatic.id)
  gatewayPayments.set('pay_fixture5', { ...captured, id: 'pay_fixture5', order_id: automaticAttempt.providerOrderId })
  assert.equal((await schedule.reconcileDue()).checked, 0)
  now += 10 * 60_000
  const workers = await Promise.all([schedule.reconcileDue(), schedule.reconcileDue()])
  assert.deepEqual(workers.map(worker => worker.checked).sort(), [0, 1])
  assert.equal(workers.reduce((sum, worker) => sum + worker.paid, 0), 1)
  assert.equal((await db.inventoryDay.findFirst()).stock, 0)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: automatic.id } })).reconcileChecks, 1)

  await db.inventoryDay.update({ where: { variantId_dispatchDate: { variantId: inventory.variantId, dispatchDate: day } }, data: { stock: 1 } })
  const retry = await createOrder()
  const retryAttempt = await createPayment(retry.id)
  failingProvider.add(retryAttempt.providerOrderId)
  now += 10 * 60_000
  assert.equal((await schedule.reconcileDue()).failed, 1)
  assert.equal((await schedule.reconcileDue()).checked, 0)
  failingProvider.delete(retryAttempt.providerOrderId)
  gatewayPayments.set('pay_fixture6', { ...captured, id: 'pay_fixture6', order_id: retryAttempt.providerOrderId })
  now += 15 * 60_000
  assert.equal((await schedule.reconcileDue()).review, 1)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: retry.id } })).reviewReason, 'HOLD_EXPIRED')
  assert.equal((await db.inventoryDay.findFirst()).stock, 1)
})

test('identity adapter synchronizes customer records and stores sessions with expiry', {
  skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires disposable Redis',
}, async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const redis = createClient({ url: redisUrl.href, socket: { reconnectStrategy: false } })
  t.after(async () => { if (redis.isOpen) redis.destroy(); await db.$disconnect() })
  await redis.connect()
  const identity = firebaseIdentity(db, redis, 'fixture-auth-adapter', 'fixture-admin')
  const uid = 'fixture-' + randomUUID()
  const previous = randomUUID()
  const next = randomUUID()
  const session = { uid, role: 'customer', authTime: Math.floor(Date.now() / 1000),
    expiresAt: Date.now() + 60_000, mfa: false }
  assert.equal(await identity.allowSignIn(uid), true)
  assert.equal(await identity.registerCustomer(uid, 'fixture@example.invalid'), true)
  assert.equal(await identity.registerCustomer(uid, 'fixture@example.invalid'), true)
  assert.equal(await db.customer.count({ where: { firebaseUid: uid } }), 1)
  assert.equal(await identity.activeCustomer(uid), true)
  await identity.sessions.issue(previous, session)
  const restored = await identity.sessions.read(previous, false)
  assert.equal(restored?.uid, uid)
  assert.ok(restored.idleExpiresAt > Date.now() && restored.idleExpiresAt <= session.expiresAt)
  await identity.sessions.issue(next, session)
  assert.equal(await identity.sessions.read(previous), null)
  assert.equal((await identity.sessions.read(next))?.role, 'customer')
  await identity.sessions.revokeAll(uid)
  assert.equal(await identity.sessions.read(next), null)
})

test('foundation readiness tracks PostgreSQL and Redis outages while liveness stays up', { skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires disposable Redis' }, async t => {
  const database = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  const redis = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(database.hostname, '127.0.0.1')
  assert.match(database.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  assert.equal(redis.hostname, '127.0.0.1')
  // A local server that closes new sockets simulates an unavailable database.
  const unavailable = createServer(socket => socket.destroy()).listen(0, '127.0.0.1')
  await once(unavailable, 'listening')
  t.after(() => new Promise(resolve => unavailable.close(resolve)))
  for (const healthyDatabase of [true, false]) {
    const url = new URL(database)
    if (!healthyDatabase) url.port = String(unavailable.address().port)
    const stores = createFoundation(url.href, redis.href)
    const catalog = catalogDatabase()
    const app = createApp(100, catalog, false, undefined, stores.readiness).listen(0, '127.0.0.1')
    try {
      await once(app, 'listening')
      if (!stores.redis.isReady) await once(stores.redis, 'ready', { signal: AbortSignal.timeout(10000) })
      const probe = async path => {
        const response = await fetch('http://127.0.0.1:' + app.address().port + '/health/' + path)
        await response.arrayBuffer()
        return response.status
      }
      assert.equal(await probe('live'), 200)
      assert.equal(await probe('ready'), healthyDatabase ? 200 : 503)
      if (healthyDatabase) {
        stores.redis.destroy()
        assert.equal(await probe('ready'), 503)
        assert.equal(await probe('live'), 200)
        await stores.redis.connect()
        assert.equal(await probe('ready'), 200)
      }
    } finally {
      await new Promise(resolve => app.close(resolve))
      await stores.close()
      catalog.close()
    }
  }
})

test('admin mapping distinguishes missing, conflicting, inactive and revoked slots', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(() => db.$disconnect())
  const uid = 'fixture-admin-mapping'
  assert.equal(await adminMappingStatus(db, uid, 'other'), 'admin_uid_mismatch')
  assert.equal(await adminMappingStatus(db, uid, uid), 'administrator_missing')
  await db.administrator.create({ data: { id: 1, firebaseUid: uid, active: false } })
  assert.equal(await adminMappingStatus(db, 'other', 'other'), 'administrator_conflict')
  assert.equal(await adminMappingStatus(db, uid, uid), 'administrator_inactive')
  await db.administrator.update({ where: { id: 1 }, data: { active: true, revokedAt: new Date() } })
  assert.equal(await adminMappingStatus(db, uid, uid), 'administrator_revoked')
  await db.administrator.update({ where: { id: 1 }, data: { revokedAt: null } })
  assert.equal(await adminMappingStatus(db, uid, uid), 'active')
})
