import { provision, provisionVerifiedOwner } from './dist/server/provisionAdmin.js'
import { identityRoutes } from './dist/server/security/identity.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { reconcilePass } from './dist/server/reconcilePayments.js'
import { readFile, readdir } from 'node:fs/promises'
import pg from 'pg'
import { createServer } from 'node:net'
import { createFoundation } from './dist/server/infrastructure/foundation.js'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createClient } from 'redis'
import { adminMappingStatus, firebaseIdentity } from './dist/server/infrastructure/firebaseIdentity.js'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { giftRoutes, receiptRoutes } from './dist/server/infrastructure/couponStore.js'
import { deliveryZoneStore } from './dist/server/infrastructure/deliveryZoneStore.js'
import { commercePaymentRoutes, createCommercePaymentService } from './dist/server/infrastructure/commercePayments.js'

// First, while the database is still empty, so the pass has nothing due and calls no one.
test('the payment reconciler with --once runs one pass on a reachable database and exits 0', async () => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, APP_MODE: 'foundation', CATALOG_SOURCE: 'postgres',
    DATABASE_URL: connectionString, REDIS_URL: 'redis://127.0.0.1:1', FIREBASE_PROJECT_ID: 'fixture-project',
    SUPER_ADMIN_UID: 'fixture-owner', AUTH_ORIGIN: 'http://127.0.0.1:5173', ORDER_TEST_DATA: '1', PAYMENT_TEST_DATA: '1',
    RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture-secret' }
  const child = spawn(process.execPath, ['server/dist/server/reconcilePayments.js', '--once'], { env })
  let stdout = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  const timer = setTimeout(() => child.kill(), 60_000)
  const [status] = await once(child, 'exit')
  clearTimeout(timer)
  assert.equal(status, 0)
  assert.deepEqual(JSON.parse(stdout.trim()), { event: 'payment_reconcile_tick', checked: 0, paid: 0, review: 0, pending: 0,
    unchanged: 0, failed: 0 })
})

test('PostgreSQL serializes stock holds and applies verified Razorpay captures once', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  assert.equal(await db.commerceOrder.count(), 0, 'Provide a fresh disposable database.')
  // Every zone starts closed; this test delivers locally at a fixture charge of 5000 paise, and closes it again.
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  t.after(async () => { await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } }); await db.$disconnect() })
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-a' }, { firebaseUid: 'fixture-b' }] })
  const day = new Date('2026-11-26T00:00:00Z')
  await db.product.create({ data: {
    name: 'Fixture sweet', slug: 'fixture-sweet', description: 'Stock exercise', stockLeftGrams: 250,
    category: { create: { name: 'Fixture', slug: 'fixture' } },
    variants: { create: [
      { sku: 'KS-1-250g', weightGrams: 250, pricePaise: 18000 },
      // No stock row means unlimited (sweets are made fresh); this weight is refused because the admin ticked it.
      { sku: 'KS-1-500g', weightGrams: 500, pricePaise: 35000, outOfStock: true },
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
    if (url.endsWith('/refunds?count=100')) return Response.json({ entity: 'collection', items: pendingRefund ? [pendingRefund] : [] })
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
      city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' },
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
  for (const extra of [{ totalPaise: 1 }, { deliveryPaise: 0 }]) assert.equal((await post(owner.uid, randomUUID(), { ...order, ...extra })).status, 400)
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

  let api = endpoint.replace(/\/orders$/, '')
  const openApi = api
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
  // PG2-L2: this attempt was opened before the shop switched to closing, and completes after it. The same database and
  // Razorpay behind a closing shop: the attempt answers with its Razorpay order, and the callback and webhook confirm it.
  const closingServer = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, fixtureCustomer, () => now, true, undefined, false, false, undefined, true),
    commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret: secret, webhookSecret }, provider, () => now,
      undefined, true)).listen(0, '127.0.0.1')
  await once(closingServer, 'listening')
  t.after(() => new Promise(resolve => closingServer.close(resolve)))
  api = 'http://127.0.0.1:' + closingServer.address().port + '/api/v1'
  const reopened = await pay('attempts', owner.uid, { orderId: selected.id })
  assert.equal(reopened.status, 200)
  assert.equal((await reopened.json()).data.providerOrderId, attempt.providerOrderId)
  assert.equal(attemptsCreated, 1)
  // created_at (Unix seconds) judges the hold; the webhook always fetches the payment again (docs/delivery-quotes-spec.md §4).
  const captured = { id: 'pay_fixture1', order_id: attempt.providerOrderId, amount: attempt.amountPaise, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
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
  api = openApi
  assert.equal(await db.commercePaymentEvent.count(), 1)
  // The amount left is in grams on the sweet; one 250 g box is one unit here.
  const units = async () => (await db.product.findUniqueOrThrow({ where: { slug: 'fixture-sweet' } })).stockLeftGrams / 250
  const setUnits = count => db.product.update({ where: { slug: 'fixture-sweet' }, data: { stockLeftGrams: count * 250 } })
  assert.equal(await units(), 0)
  assert.equal((await post(other.uid, randomUUID())).status, 409)
  await setUnits(2)
  const wrong = await createOrder()
  const wrongAttempt = await createPayment(wrong.id)
  const wrongCapture = { ...captured, id: 'pay_fixture2', order_id: wrongAttempt.providerOrderId, amount: 1 }
  gatewayPayments.set(wrongCapture.id, wrongCapture)
  assert.equal((await webhook(wrongCapture, 'test_event_2')).status, 204)
  assert.equal((await db.commerceOrder.findUnique({ where: { id: wrong.id } })).paymentState, 'PAYMENT_REVIEW')
  const late = await createOrder()
  const lateAttempt = await createPayment(late.id)
  now += 16 * 60_000
  const lateCapture = { ...captured, id: 'pay_fixture3', order_id: lateAttempt.providerOrderId, created_at: Math.floor(now / 1000) }
  gatewayPayments.set(lateCapture.id, lateCapture)
  assert.equal((await webhook(lateCapture, 'test_event_3')).status, 204)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: late.id } })).reviewReason, 'HOLD_EXPIRED')
  assert.equal(await units(), 2)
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
  // The caller that loses the Razorpay claim answers 202, so either request may be the one that sends it.
  assert.ok([[200, 201], [201, 202], [200, 202]].some(pair => String(pair) === String(requests.map(result => result.status).sort())))
  const [refund, repeated] = await Promise.all(requests.map(async result => (await result.json()).data))
  assert.equal(repeated.id, refund.id)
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
  assert.equal(await units(), 1)
  const schedule = createCommercePaymentService(db, { keyId: 'rzp_test_fixture', keySecret: secret }, provider, () => now)
  const automatic = await createOrder()
  const automaticAttempt = await createPayment(automatic.id)
  gatewayPayments.set('pay_fixture5', { ...captured, id: 'pay_fixture5', order_id: automaticAttempt.providerOrderId })
  assert.equal((await schedule.reconcileDue()).checked, 0)
  now += 10 * 60_000
  const workers = await Promise.all([schedule.reconcileDue(), schedule.reconcileDue()])
  assert.deepEqual(workers.map(worker => worker.checked).sort(), [0, 1])
  assert.equal(workers.reduce((sum, worker) => sum + worker.paid, 0), 1)
  assert.equal(await units(), 0)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: automatic.id } })).reconcileChecks, 1)

  await setUnits(1)
  const retry = await createOrder()
  const retryAttempt = await createPayment(retry.id)
  failingProvider.add(retryAttempt.providerOrderId)
  now += 10 * 60_000
  assert.equal((await schedule.reconcileDue()).failed, 1)
  assert.equal((await schedule.reconcileDue()).checked, 0)
  failingProvider.delete(retryAttempt.providerOrderId)
  now += 15 * 60_000
  gatewayPayments.set('pay_fixture6', { ...captured, id: 'pay_fixture6', order_id: retryAttempt.providerOrderId, created_at: Math.floor(now / 1000) })
  assert.equal((await schedule.reconcileDue()).review, 1)
  assert.equal((await db.commercePayment.findUnique({ where: { orderId: retry.id } })).reviewReason, 'HOLD_EXPIRED')
  assert.equal(await units(), 1)

  // The shared applyCapture for FIXED orders (docs/delivery-quotes-spec.md §4 rules 3, 5, 6). A payment Razorpay made before
  // heldUntil, applied after it: PAID while the unit is still free...
  const capturedRow = async id => (await db.commerceCapture.findUnique({ where: { providerPaymentId: id } }))?.reason
  const stillFree = await createOrder()
  const stillFreeAttempt = await createPayment(stillFree.id)
  const onTime = { ...captured, id: 'pay_fixture7', order_id: stillFreeAttempt.providerOrderId, created_at: Math.floor(now / 1000) }
  gatewayPayments.set(onTime.id, onTime)
  now += 16 * 60_000
  assert.equal((await webhook(onTime, 'test_event_7')).status, 204)
  assert.deepEqual([(await db.commerceOrder.findUnique({ where: { id: stillFree.id } })).paymentState, await units(),
    await capturedRow('pay_fixture7')], ['PAID', 0, 'APPLIED'])
  // ...and REVIEW STOCK_UNAVAILABLE when another order's open hold took it meanwhile.
  await setUnits(1)
  const released = await createOrder()
  const releasedAttempt = await createPayment(released.id)
  const beforeRelease = { ...captured, id: 'pay_fixture8', order_id: releasedAttempt.providerOrderId, created_at: Math.floor(now / 1000) }
  gatewayPayments.set(beforeRelease.id, beforeRelease)
  now += 16 * 60_000
  await createOrder()
  assert.equal((await webhook(beforeRelease, 'test_event_8')).status, 204)
  assert.deepEqual([(await db.commerceOrder.findUnique({ where: { id: released.id } })).paymentState,
    (await db.commercePayment.findUnique({ where: { orderId: released.id } })).reviewReason, await units(),
    await capturedRow('pay_fixture8')], ['PAYMENT_REVIEW', 'STOCK_UNAVAILABLE', 1, 'APPLIED'])
  // A second payment id is DUPLICATE_CAPTURE, kept with its id for a refund, on a PAID order and on a REVIEW order alike.
  for (const [placed, attempt, id, state, reviewReason] of [[stillFree, stillFreeAttempt, 'pay_fixture9', 'PAID', 'DUPLICATE_CAPTURE'],
    [released, releasedAttempt, 'pay_fixture10', 'PAYMENT_REVIEW', 'STOCK_UNAVAILABLE']]) {
    const second = { ...captured, id, order_id: attempt.providerOrderId, created_at: Math.floor(now / 1000) }
    gatewayPayments.set(id, second)
    assert.equal((await webhook(second, 'test_event_' + id)).status, 204)
    const payment = await db.commercePayment.findUnique({ where: { orderId: placed.id } })
    assert.deepEqual([(await db.commerceOrder.findUnique({ where: { id: placed.id } })).paymentState, payment.reviewReason,
      payment.providerPaymentId === id, await capturedRow(id)], [state, reviewReason, false, 'DUPLICATE_CAPTURE'], id)
  }
  assert.equal(await units(), 1)

  // A --once pass exits 1 only when every due check failed (auditor RC-L2): two due payments, Razorpay refusing both,
  // then refusing one of them.
  await setUnits(3)
  const due = []
  for (let i = 0; i < 2; i++) due.push((await createPayment((await createOrder()).id)).providerOrderId)
  assert.equal(await db.commercePayment.count({ where: { state: 'PENDING' } }), 2)
  for (const id of due) failingProvider.add(id)
  now += 10 * 60_000
  assert.equal(await reconcilePass(schedule), 1)
  failingProvider.delete(due[1])
  now += 15 * 60_000
  assert.equal(await reconcilePass(schedule), 0)
  // Both were claimed again, so the 0 is a pass with one failure, not an empty pass.
  assert.deepEqual((await db.commercePayment.findMany({ where: { providerOrderId: { in: due } } })).map(row => row.reconcileChecks), [2, 2])
  failingProvider.delete(due[0])
})

// On a slow machine the first retry after a lock holder commits can still hit these tests' 300 ms statement timeout:
// another 503, and nothing sent. Retry it at most 5 times, as a client honouring Retry-After would.
async function untilNot503(send) {
  let response = await send()
  for (let tries = 1; response.status === 503 && tries < 5; tries++) {
    await new Promise(resolve => setTimeout(resolve, 200))
    response = await send()
  }
  return response
}

test('a busy payment or refund row gives same-key refunds a 503 retry, and nothing reaches Razorpay', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  // Production uses a 1500 ms statement timeout; 300 ms keeps the test quick. Only the routes under test use it: the
  // fixtures and checks use a default client, so a slow first insert on a loaded machine can't fail the setup (audit PL-4).
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const routeDb = new PrismaClient({ adapter: new PrismaPg({ connectionString, statement_timeout: 300 }) })
  const holder = new pg.Client({ connectionString })
  await holder.connect()
  const catalog = catalogDatabase(':memory:')
  t.after(async () => { await holder.end(); await routeDb.$disconnect(); await db.$disconnect(); catalog.close() })
  const customer = await db.customer.create({ data: { firebaseUid: 'fixture-busy-' + randomUUID() } })
  const order = await db.commerceOrder.create({ data: {
    customerId: customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: new Date('2026-12-10'),
    deliverySlot: 'morning', deliveryAddress: {}, subtotalPaise: 23000, deliveryPaise: 0, totalPaise: 23000,
    heldUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 120_000),
  } })
  // Unique provider IDs, so the test can run again on the same database.
  const suffix = randomUUID().replaceAll('-', '')
  await db.commercePayment.create({ data: { orderId: order.id, providerOrderId: 'order_' + suffix, providerPaymentId: 'pay_' + suffix,
    state: 'CAPTURED', verifiedAt: new Date() } })
  let refundCalls = 0
  let refuseNext = false
  const provider = async (_url, init) => {
    if (!init.body) return Response.json({ entity: 'collection', items: [] })
    if (refuseNext) { refuseNext = false; return new Response(null, { status: 503 }) }
    refundCalls++
    const { amount, receipt } = JSON.parse(init.body)
    return Response.json({ id: 'rfnd_' + receipt.replaceAll('-', ''), payment_id: 'pay_' + suffix, amount, receipt, currency: 'INR', status: 'pending' })
  }
  const payments = commercePaymentRoutes(routeDb, (_req, res) => res.sendStatus(401),
    { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret: randomUUID() }, provider, Date.now,
    (_req, res, next) => { res.locals.adminUid = 'fixture-admin'; next() })
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined, undefined, payments)
    .listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const key = randomUUID()
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/admin/refunds'
  const request = (idempotencyKey, amountPaise) => fetch(base, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ orderId: order.id, amountPaise, reason: 'CUSTOMER_REQUEST' }) })
  const refund = () => request(key, 16000)
  await holder.query('BEGIN')
  await holder.query('SELECT 1 FROM "CommercePayment" WHERE "orderId" = $1 FOR UPDATE', [order.id])
  const busy = await Promise.all([refund(), refund()])
  await holder.query('COMMIT')
  assert.deepEqual(busy.map(response => [response.status, response.headers.get('retry-after')]), [[503, '3'], [503, '3']])
  assert.equal((await busy[0].json()).error.code, 'DEPENDENCY_UNAVAILABLE')
  assert.equal(await db.commerceRefund.count({ where: { idempotencyKey: key } }), 0)
  assert.equal(refundCalls, 0)
  const first = await untilNot503(refund)
  assert.deepEqual([first.status, refundCalls], [201, 1])
  assert.deepEqual([(await refund()).status, refundCalls], [200, 1])

  // Razorpay refused this one, so once its lease runs out, its same-key retry and /check both run the claim. A locked
  // refund row makes the claim time out: both answer 503 with Retry-After, and nothing reaches Razorpay.
  const slowKey = randomUUID()
  refuseNext = true
  const accepted = await request(slowKey, 1000)
  assert.equal(accepted.status, 202)
  const { id } = (await accepted.json()).data
  await db.$executeRaw`UPDATE "CommerceRefund" SET "checkingUntil" = now() - interval '1 second' WHERE "id" = ${id}::uuid`
  await holder.query('BEGIN')
  await holder.query('SELECT 1 FROM "CommerceRefund" WHERE "id" = $1 FOR UPDATE', [id])
  const claimBusy = [await request(slowKey, 1000), await fetch(base + '/' + id + '/check', { method: 'POST' })]
  await holder.query('COMMIT')
  assert.deepEqual(claimBusy.map(response => [response.status, response.headers.get('retry-after')]), [[503, '3'], [503, '3']])
  assert.equal(refundCalls, 1)
  const checked = await untilNot503(() => fetch(base + '/' + id + '/check', { method: 'POST' }))
  assert.deepEqual([checked.status, (await checked.json()).data.state, refundCalls], [200, 'PENDING', 2])
})

test('refunds look up their receipt before any POST, and one caller at a time talks to Razorpay', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const catalog = catalogDatabase(':memory:')
  t.after(async () => { await db.$disconnect(); catalog.close() })
  const customer = await db.customer.create({ data: { firebaseUid: 'fixture-ledger-' + randomUUID() } })
  const order = await db.commerceOrder.create({ data: {
    customerId: customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: new Date('2026-12-10'),
    deliverySlot: 'morning', deliveryAddress: {}, subtotalPaise: 23000, deliveryPaise: 0, totalPaise: 23000,
    heldUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 120_000),
  } })
  // Unique provider IDs, so the test can run again on the same database.
  const suffix = randomUUID().replaceAll('-', '')
  await db.commercePayment.create({ data: { orderId: order.id, providerOrderId: 'order_' + suffix,
    providerPaymentId: 'pay_' + suffix, state: 'CAPTURED', verifiedAt: new Date() } })
  // A fake Razorpay ledger. It refuses a duplicate receipt, and the next POSTs can fail before (refuse) or after
  // (lose) it records the refund, or wait for the test (hold).
  const ledger = []
  let posts = 0
  let refuse = 0
  let lose = 0
  let hold
  let release = () => {}
  const provider = async (url, init) => {
    if (url.endsWith('/payments/pay_' + suffix + '/refunds?count=100')) return Response.json({ entity: 'collection', items: ledger })
    if (url.endsWith('/payments/pay_' + suffix + '/refund')) {
      posts++
      if (refuse > 0) { refuse--; return new Response(null, { status: 503 }) }
      const { amount, receipt } = JSON.parse(init.body)
      if (ledger.some(item => item.receipt === receipt)) return new Response(null, { status: 400 })
      const item = { id: 'rfnd_' + suffix + (ledger.length + 1), payment_id: 'pay_' + suffix, amount, receipt, currency: 'INR', status: 'pending' }
      ledger.push(item)
      await hold
      if (lose > 0) { lose--; throw new TypeError('fetch failed') }
      return Response.json(item)
    }
    return Response.json({ ...ledger.find(item => url.endsWith('/refunds/' + item.id)), status: 'processed' })
  }
  const payments = commercePaymentRoutes(db, (_req, res) => res.sendStatus(401),
    { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret: randomUUID() }, provider, Date.now,
    (_req, res, next) => { res.locals.adminUid = 'fixture-admin'; next() })
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined, undefined, payments)
    .listen(0, '127.0.0.1')
  t.after(() => { release(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/admin/refunds'
  const request = key => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ orderId: order.id, amountPaise: 1000, reason: 'CUSTOMER_REQUEST' }) })
  const check = id => fetch(base + '/' + id + '/check', { method: 'POST' })
  const reply = async response => [response.status, (await response.json()).data]
  const dayOld = id => db.commerceRefund.update({ where: { id }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60_000) } })
  const lease = (id, seconds) => db.$executeRaw`UPDATE "CommerceRefund"
    SET "checkingUntil" = now() + make_interval(secs => ${seconds}) WHERE "id" = ${id}::uuid`

  // G2: Razorpay refused the first POST, so once its lease runs out (RL-2), a same-key retry sends it.
  const sentKey = randomUUID()
  refuse = 1
  const [refused, unsent] = await reply(await request(sentKey))
  assert.deepEqual([refused, unsent.state, unsent.providerRefundId], [202, 'UNCONFIRMED', null])
  await lease(unsent.id, -1)
  const [retried, sent] = await reply(await request(sentKey))
  assert.deepEqual([retried, sent.id, sent.state, sent.providerRefundId], [200, unsent.id, 'PENDING', 'rfnd_' + suffix + 1])
  assert.equal('checkingUntil' in sent, false)
  assert.equal(posts, 2)

  // G1: Razorpay recorded a refund but its reply was lost. RL-2: the sender keeps its lease, so a check right away
  // calls nothing. A check a day later finds it by receipt and sends nothing.
  lose = 1
  const [lost, unknown] = await reply(await request(randomUUID()))
  assert.deepEqual([lost, unknown.providerRefundId, ledger.length], [202, null, 2])
  assert.deepEqual([(await check(unknown.id)).status, posts], [409, 3])
  await lease(unknown.id, -1)
  await dayOld(unknown.id)
  const [found, recorded] = await reply(await check(unknown.id))
  assert.deepEqual([found, recorded.state, recorded.providerRefundId], [200, 'PENDING', 'rfnd_' + suffix + 2])
  assert.equal(posts, 3)

  // Past 24 hours with nothing at Razorpay, a check or a same-key retry only looks.
  const staleKey = randomUUID()
  refuse = 1
  const [, stale] = await reply(await request(staleKey))
  await lease(stale.id, -1)
  await dayOld(stale.id)
  for (const response of [await check(stale.id), await request(staleKey)]) {
    const [status, row] = await reply(response)
    assert.deepEqual([status, row.state, row.providerRefundId], [200, 'UNCONFIRMED', null])
  }
  assert.equal(posts, 4)

  // Two racing checks: one holds the claim through its POST, the other gets 409 and calls nothing.
  refuse = 1
  const [, raced] = await reply(await request(randomUUID()))
  await lease(raced.id, -1)
  hold = new Promise(resolve => { release = resolve })
  const checks = [check(raced.id), check(raced.id)]
  const loser = await Promise.race(checks)
  assert.equal(loser.status, 409)
  assert.equal((await loser.json()).error.code, 'REFUND_CHECK_IN_PROGRESS')
  await lease(raced.id, 60) // as if the winner's lease ran out and another caller claimed the refund
  release()
  hold = undefined
  const winner = (await Promise.all(checks)).find(response => response !== loser)
  const [won, raceRow] = await reply(winner)
  assert.deepEqual([won, raceRow.state, posts], [200, 'PENDING', 6])
  assert.ok((await db.commerceRefund.findUniqueOrThrow({ where: { id: raced.id } })).checkingUntil, 'a check clears only its own lease')
  await db.commerceRefund.update({ where: { id: raced.id }, data: { checkingUntil: null } })

  // A holder that crashed keeps others out only until its lease runs out.
  refuse = 1
  const [, orphan] = await reply(await request(randomUUID()))
  await lease(orphan.id, 30)
  assert.equal((await check(orphan.id)).status, 409)
  assert.ok((await db.commerceRefund.findUniqueOrThrow({ where: { id: orphan.id } })).checkingUntil, 'a busy caller leaves the lease alone')
  assert.equal(posts, 7)
  await lease(orphan.id, -1)
  const [resumed, revived] = await reply(await check(orphan.id))
  assert.deepEqual([resumed, revived.state, posts], [200, 'PENDING', 8])

  // RL-1: a listed refund with our receipt that fails the schema, or a second one, stops the check before any POST.
  refuse = 1
  const [, odd] = await reply(await request(randomUUID()))
  await lease(odd.id, -1)
  const listed = { id: 'rfnd_' + suffix + 'odd', payment_id: 'pay_' + suffix, amount: 1000, receipt: odd.id, currency: 'INR' }
  ledger.push({ ...listed, status: 'unknown' })
  assert.deepEqual([(await check(odd.id)).status, posts], [503, 9])
  ledger.splice(-1, 1, { ...listed, status: 'pending' }, { ...listed, id: 'rfnd_' + suffix + 'twin', status: 'pending' })
  assert.deepEqual([(await check(odd.id)).status, posts], [503, 9])
  assert.equal((await db.commerceRefund.findUniqueOrThrow({ where: { id: odd.id } })).state, 'UNCONFIRMED')
  ledger.splice(-2)

  assert.equal(new Set(ledger.map(item => item.receipt)).size, ledger.length)
  assert.equal(await db.commerceRefund.count({ where: { orderId: order.id, checkingUntil: { not: null } } }), 0)
})

test('a lost Razorpay order save is adopted by receipt, and racing attempts create one order', { timeout: 30_000 }, async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  // Production uses a 1500 ms statement timeout; 300 ms keeps the test quick. Only the routes under test use it: the
  // fixtures and checks use a default client, so a slow first insert on a loaded machine can't fail the setup (audit PL-4).
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const routeDb = new PrismaClient({ adapter: new PrismaPg({ connectionString, statement_timeout: 300 }) })
  const holder = new pg.Client({ connectionString })
  await holder.connect()
  const catalog = catalogDatabase(':memory:')
  let hold
  let release = () => {}
  t.after(async () => { release(); await holder.end(); await routeDb.$disconnect(); await db.$disconnect(); catalog.close() })
  const customer = await db.customer.create({ data: { firebaseUid: 'fixture-attempt-' + randomUUID() } })
  const newOrder = () => db.commerceOrder.create({ data: {
    customerId: customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: new Date('2026-12-10'),
    deliverySlot: 'morning', deliveryAddress: {}, subtotalPaise: 23000, deliveryPaise: 0, totalPaise: 23000,
    heldUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 120_000),
  } })
  const lostSave = await newOrder()
  const raced = await newOrder()
  // A fake Razorpay order ledger with the documented receipt filter. The next create can lock the payment row before it
  // replies, so saving the order ID times out, lose its reply before Razorpay lists the order, or wait for the test (hold).
  const ledger = []
  const unlisted = []
  let creates = 0
  let lockOnCreate = false
  let lose = false
  let started
  const provider = async (url, init) => {
    const receipt = new URL(url).searchParams.get('receipt')
    if (receipt) return Response.json({ entity: 'collection', items: ledger.filter(order => order.receipt === receipt) })
    if (!url.endsWith('/orders')) return new Response(null, { status: 404 })
    started?.()
    await hold
    // Unique per receipt and per create, so reruns on one database never collide on providerOrderId.
    const body = JSON.parse(init.body)
    const order = { ...body, id: 'order_' + body.receipt.replaceAll('-', '') + ++creates }
    if (lose) { lose = false; unlisted.push(order); throw new TypeError('fetch failed') }
    ledger.push(order)
    if (lockOnCreate) {
      lockOnCreate = false
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM "CommercePayment" WHERE "orderId" = $1 FOR UPDATE', [order.receipt])
    }
    return Response.json(order)
  }
  const payments = commercePaymentRoutes(routeDb, (_req, res, next) => { res.locals.customerUid = customer.firebaseUid; next() },
    { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret: randomUUID() }, provider, Date.now,
    (_req, res) => res.sendStatus(403))
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined, undefined, payments)
    .listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const attempt = orderId => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/payments/attempts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId }) })
  const orders = orderId => ledger.filter(order => order.receipt === orderId).map(order => order.id)

  // Razorpay creates the order, but saving its ID times out on a locked row: 503. The retry finds the order by
  // receipt and adopts it, even inside the first request's lease, and creates nothing.
  lockOnCreate = true
  const busy = await attempt(lostSave.id)
  await holder.query('COMMIT')
  assert.deepEqual([busy.status, busy.headers.get('retry-after')], [503, '3'])
  assert.equal((await db.commercePayment.findUniqueOrThrow({ where: { orderId: lostSave.id } })).providerOrderId, null)
  const adopted = await untilNot503(() => attempt(lostSave.id))
  assert.deepEqual([adopted.status, [(await adopted.json()).data.providerOrderId]], [200, orders(lostSave.id)])

  // Two racing first attempts: the one without the claim finds no order yet and answers 409. One order is created.
  hold = new Promise(resolve => { release = resolve })
  const racing = [attempt(raced.id), attempt(raced.id)]
  const loser = await Promise.race(racing)
  assert.deepEqual([loser.status, (await loser.json()).error.code], [409, 'PAYMENT_UNCONFIRMED'])
  release()
  hold = undefined
  const winner = (await Promise.all(racing)).find(response => response !== loser)
  assert.deepEqual([winner.status, [(await winner.json()).data.providerOrderId]], [201, orders(raced.id)])
  const again = await attempt(raced.id)
  assert.deepEqual([again.status, [(await again.json()).data.providerOrderId]], [200, orders(raced.id)])

  // A crashed holder's expired lease lets the next attempt look up the receipt and create the order. The lease is set
  // on the database clock, as the route compares it there; a host clock ahead of the database would keep it live.
  const stale = await newOrder()
  await db.commercePayment.create({ data: { orderId: stale.id } })
  await db.$executeRaw`UPDATE "CommercePayment" SET "nextReconcileAt" = now() - interval '1 second' WHERE "orderId" = ${stale.id}::uuid`
  const resumed = await attempt(stale.id)
  assert.deepEqual([resumed.status, [(await resumed.json()).data.providerOrderId]], [201, orders(stale.id)])

  // PL-1 (audit O2): Razorpay records the order but its reply is lost: 503. The sender keeps its lease, so a retry
  // before Razorpay lists the order answers 409 and creates nothing. Once it is listed, the next attempt adopts it.
  const lostReply = await newOrder()
  lose = true
  const cut = await attempt(lostReply.id)
  assert.deepEqual([cut.status, (await cut.json()).error.code], [503, 'PAYMENT_UNCONFIRMED'])
  const sentCreates = creates
  const early = await attempt(lostReply.id)
  assert.deepEqual([early.status, (await early.json()).error.code, creates], [409, 'PAYMENT_UNCONFIRMED', sentCreates])
  ledger.push(unlisted.pop())
  const late = await attempt(lostReply.id)
  assert.deepEqual([late.status, [(await late.json()).data.providerOrderId], creates], [200, orders(lostReply.id), sentCreates])

  // PL-1 (audit O6): while the lease holder waits on its create, another attempt adopts an order Razorpay already lists
  // for this receipt. The holder's bind then changes nothing, so both callers get the adopted order.
  const midCreate = await newOrder()
  const entered = new Promise(resolve => { started = resolve })
  hold = new Promise(resolve => { release = resolve })
  const holding = attempt(midCreate.id)
  await entered
  started = undefined
  const listedFirst = { id: 'order_' + midCreate.id.replaceAll('-', '') + 'early', amount: 23000, currency: 'INR', receipt: midCreate.id }
  ledger.push(listedFirst)
  const adopter = await attempt(midCreate.id)
  release()
  hold = undefined
  for (const response of [adopter, await holding]) {
    assert.deepEqual([response.status, (await response.json()).data.providerOrderId], [200, listedFirst.id])
  }
  assert.equal((await db.commercePayment.findUniqueOrThrow({ where: { orderId: midCreate.id } })).providerOrderId, listedFirst.id)

  // RL-1: a listed order with our receipt that fails the schema stops the attempt before any create.
  const odd = await newOrder()
  await db.commercePayment.create({ data: { orderId: odd.id } })
  ledger.push({ id: 'order_' + odd.id.replaceAll('-', '') + 'x', amount: 23000, currency: 'USD', receipt: odd.id })
  const blocked = await attempt(odd.id)
  assert.deepEqual([blocked.status, orders(odd.id).length], [503, 1])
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
  const identity = firebaseIdentity(db, redis, 'fixture-auth-adapter')
  const uid = 'fixture-' + randomUUID()
  const previous = randomUUID()
  const next = randomUUID()
  const session = { uid, role: 'customer', authTime: Math.floor(Date.now() / 1000),
    expiresAt: Date.now() + 60_000, mfa: false }
  // Reading the count never adds to it; the tenth recorded refusal closes the window.
  for (let i = 0; i < 12; i++) assert.equal(await identity.allowSignIn(uid), true)
  for (let i = 0; i < 9; i++) await identity.recordFailedSignIn(uid)
  assert.equal(await identity.allowSignIn(uid), true)
  await identity.recordFailedSignIn(uid)
  assert.equal(await identity.allowSignIn(uid), false)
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

test('one UID keeps an admin and a storefront session in Redis, and a revoke ends both (audit R3-1)', {
  skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires disposable Redis',
}, async t => {
  const database = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(database.hostname, '127.0.0.1')
  assert.match(database.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.href }) })
  const redis = createClient({ url: redisUrl.href, disableOfflineQueue: true, socket: { reconnectStrategy: false } })
  const catalog = catalogDatabase(':memory:')
  const origin = 'https://fixture.example.invalid'
  const uid = 'fixture-scope-' + randomUUID()
  await db.administrator.create({ data: { firebaseUid: uid } })
  const network = randomUUID()
  const services = firebaseIdentity(db, redis, 'fixture-session-scope')
  const auth = identityRoutes({
    ...services, allowSignIn: ip => services.allowSignIn(network + ':' + ip),
    recordFailedSignIn: ip => services.recordFailedSignIn(network + ':' + ip), revokeFirebase: async () => {},
    verify: async () => ({ uid, email: 'fixture.scope@gmail.com', provider: 'google.com', emailVerified: true, mfa: false,
      authTime: Math.floor(Date.now() / 1000) }),
    account: async () => ({ disabled: false, validAfter: 0 }),
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-proof' } })
  const server = createApp(200, catalog, false, undefined, undefined, auth.router).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (redis.isOpen) redis.destroy()
    await db.$disconnect()
    catalog.close()
  })
  await once(server, 'listening')
  await redis.connect()
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/auth'
  const headers = { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' }
  const signIn = async intent => {
    const response = await fetch(endpoint + '/session', { method: 'POST', headers,
      body: JSON.stringify({ idToken: randomUUID(), intent, captchaToken: 'fixture-proof' }) })
    assert.equal(response.status, 200)
    return { ...headers, Cookie: response.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await response.json()).data.csrfToken }
  }
  const adminStatus = async session => (await fetch(endpoint + '/admin', { headers: session })).status
  const storefront = async session => (await (await fetch(endpoint + '/me?intent=customer', { headers: session })).json()).data
  const firstAdmin = await signIn('admin')
  assert.equal(await adminStatus(firstAdmin), 200)
  const customer = await signIn('customer')
  assert.equal(await adminStatus(firstAdmin), 200)
  const secondAdmin = await signIn('admin')
  assert.equal((await storefront(customer))?.role, 'customer')
  assert.equal(await adminStatus(secondAdmin), 200)
  assert.equal(await adminStatus(firstAdmin), 403)
  assert.equal((await fetch(endpoint + '/session/revoke?intent=customer', { method: 'POST', headers: customer })).status, 204)
  assert.equal(await adminStatus(secondAdmin), 403)
  assert.equal(await storefront(customer), null)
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

test('with POSTGRES_ADMIN_ENABLED=1, readiness fails while a column it names is missing (audit PC-1)', { skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires disposable Redis' }, async t => {
  const database = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(database.hostname, '127.0.0.1')
  assert.match(database.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  // The third argument is what server/index.ts passes for POSTGRES_ADMIN_ENABLED=1.
  const stores = createFoundation(database.href, process.env.SKS_RATE_LIMIT_TEST_REDIS_URL, true)
  const admin = new pg.Client({ connectionString: database.href })
  await admin.connect()
  t.after(async () => { await admin.end(); await stores.close() })
  if (!stores.redis.isReady) await once(stores.redis, 'ready', { signal: AbortSignal.timeout(10000) })
  assert.equal(await stores.readiness(), true)
  for (const [table, column] of [['CustomerEnquiry', 'source'], ['CommerceRefund', 'checkingUntil'], ['AnnouncementBar', 'version'],
    ['CommerceOrder', 'whatsappOptInAt'], ['CommerceNotification', 'leaseUntil']]) {
    await admin.query(`ALTER TABLE "${table}" RENAME COLUMN "${column}" TO "${column}_missing"`)
    try {
      assert.equal(await stores.readiness(), false, table + '.' + column)
    } finally {
      await admin.query(`ALTER TABLE "${table}" RENAME COLUMN "${column}_missing" TO "${column}"`)
    }
    assert.equal(await stores.readiness(), true)
  }
})

test('admin mapping distinguishes missing, inactive, revoked and stale sessions', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  const url = new URL(connectionString)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(() => db.$disconnect())
  const uid = 'fixture-admin-mapping'
  assert.equal(await adminMappingStatus(db, uid), 'administrator_missing')
  await db.administrator.create({ data: { firebaseUid: uid, active: false } })
  assert.equal(await adminMappingStatus(db, uid), 'administrator_inactive')
  await db.administrator.update({ where: { firebaseUid: uid }, data: { active: true, revokedAt: new Date() } })
  assert.equal(await adminMappingStatus(db, uid), 'administrator_revoked')
  await db.administrator.update({ where: { firebaseUid: uid }, data: { revokedAt: null, sessionVersion: 1 } })
  assert.equal(await adminMappingStatus(db, uid, 0), 'administrator_session_changed')
  assert.equal(await adminMappingStatus(db, uid, 1), 'active')
})

test('the additive administrator migration preserves the provisioned owner', async t => {
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const schema = 'admin_migration_' + randomUUID().replaceAll('-', '')
  const db = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await db.connect()
  t.after(() => db.end())
  await db.query('CREATE SCHEMA "' + schema + '"')
  const migrations = new URL('./prisma/migrations/', import.meta.url)
  const change = '20261205000100_multiple_super_admins'
  const previous = (await readdir(migrations, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name < change).map(entry => entry.name).sort()
  for (const revision of previous) {
    await db.query(await readFile(new URL(revision + '/migration.sql', migrations), 'utf8'))
  }
  const ownerUid = 'fixture-existing-owner'
  await db.query('INSERT INTO "Administrator" ("firebaseUid", "lastLoginAt") VALUES ($1, CURRENT_TIMESTAMP)', [ownerUid])
  const loadOwner = async () => (await db.query('SELECT "id", "firebaseUid", "active", "role", "createdAt", "lastLoginAt" FROM "Administrator" WHERE "id" = 1')).rows[0]
  const prior = await loadOwner()
  await db.query(await readFile(new URL(change + '/migration.sql', migrations), 'utf8'))
  assert.deepEqual(await loadOwner(), prior)
  const readonly = new PrismaClient({ adapter: new PrismaPg(
    { connectionString: url.href, options: '-c default_transaction_read_only=on' }, { schema },
  ) })
  t.after(() => readonly.$disconnect())
  // The read-only session proves verifying an existing owner performs no writes.
  await assert.rejects(readonly.$executeRaw`UPDATE "Administrator" SET "displayName" = NULL WHERE false`, /read-only transaction/)
  assert.deepEqual(await provisionVerifiedOwner(readonly, ownerUid), { ok: true, code: 'OWNER_VERIFIED' })
  assert.deepEqual(await provisionVerifiedOwner(readonly, 'fixture-other-owner'), { ok: false, code: 'OWNER_UID_MISMATCH' })
  assert.deepEqual(await loadOwner(), prior)
  assert.deepEqual((await db.query('SELECT "isOwner", "sessionVersion" FROM "Administrator" WHERE "id" = 1')).rows[0], {
    isOwner: true, sessionVersion: 0,
  })
  assert.deepEqual((await db.query('INSERT INTO "Administrator" ("firebaseUid") VALUES ($1) RETURNING "id", "isOwner"',
    ['fixture-additional-admin'])).rows[0], { id: 2, isOwner: false })
  await assert.rejects(db.query('DELETE FROM "Administrator" WHERE "id" = 1'), { code: '23514' })
  await assert.rejects(db.query('UPDATE "Administrator" SET "firebaseUid" = $1 WHERE "id" = 1', ['fixture-other-owner']), { code: '23514' })
})

test('concurrent verified bootstrap attempts provision exactly one owner', async t => {
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const schema = 'admin_bootstrap_' + randomUUID().replaceAll('-', '')
  const db = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await db.connect()
  t.after(() => db.end())
  await db.query('CREATE SCHEMA "' + schema + '"')
  const migrations = new URL('./prisma/migrations/', import.meta.url)
  const revisions = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  for (const revision of revisions) {
    await db.query(await readFile(new URL(revision + '/migration.sql', migrations), 'utf8'))
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }, { schema }) })
  t.after(() => prisma.$disconnect())
  const candidates = ['fixture-owner-first', 'fixture-owner-second']
  const results = await Promise.all(candidates.map(uid => provisionVerifiedOwner(prisma, uid)))
  assert.deepEqual(results.map(result => result.code).sort(), ['OWNER_CREATED', 'OWNER_UID_MISMATCH'])
  const rows = await prisma.administrator.findMany({ select: { firebaseUid: true, isOwner: true } })
  assert.deepEqual(rows, [{ firebaseUid: candidates[results.findIndex(result => result.ok)], isOwner: true }])
})

// A schema with every migration, an owner row holding an earlier UID, and access records that point at it.
async function mismatchedOwner(t, prefix, { active = true } = {}) {
  const url = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const schema = prefix + randomUUID().replaceAll('-', '')
  const db = new pg.Client({ connectionString: url.href, options: '-c search_path=' + schema })
  await db.connect()
  t.after(() => db.end())
  await db.query('CREATE SCHEMA "' + schema + '"')
  const migrations = new URL('./prisma/migrations/', import.meta.url)
  const revisions = (await readdir(migrations, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  for (const revision of revisions) await db.query(await readFile(new URL(revision + '/migration.sql', migrations), 'utf8'))
  await db.query(`INSERT INTO "Administrator" ("firebaseUid", "isOwner", "active", "email", "displayName", "photoUrl", "sessionVersion")
    VALUES ('fixture-previous-owner', true, $1, 'previous.owner@gmail.com', 'Previous Owner', 'https://fixture.example/p.png', 3),
           ('fixture-second-admin', false, true, 'second.admin@gmail.com', 'Second Admin', NULL, 0)`, [active])
  await db.query(`INSERT INTO "AdminPasskey" ("id", "adminUid", "publicKey", "counter") VALUES
    ('fixture-previous-key', 'fixture-previous-owner', '\\x00', 0), ('fixture-second-key', 'fixture-second-admin', '\\x00', 0)`)
  await db.query(`INSERT INTO "AdminInvitation" ("id", "email", "invitedBy", "expiresAt", "acceptedAt") VALUES
    (gen_random_uuid(), 'pending.owner.invite@gmail.com', 'fixture-previous-owner', now() + interval '1 day', NULL),
    (gen_random_uuid(), 'accepted.owner.invite@gmail.com', 'fixture-previous-owner', now() + interval '1 day', now()),
    (gen_random_uuid(), 'pending.second.invite@gmail.com', 'fixture-second-admin', now() + interval '1 day', NULL)`)
  const state = async () => ({
    admins: (await db.query('SELECT * FROM "Administrator" ORDER BY "id"')).rows,
    invitations: (await db.query('SELECT "email", "revokedAt" FROM "AdminInvitation" ORDER BY "email"')).rows,
    audit: (await db.query('SELECT * FROM "AdminAuditEvent"')).rows,
    passkeys: (await db.query('SELECT "id", "adminUid", "revokedAt" FROM "AdminPasskey" ORDER BY "id"')).rows,
    trigger: (await db.query(`SELECT "tgenabled" FROM pg_trigger WHERE "tgname" = 'Administrator_protect_owner'
      AND "tgrelid" = '"Administrator"'::regclass`)).rows[0].tgenabled,
  })
  const startup = async (repair, options = '') => {
    const lines = []
    t.mock.method(console, 'info', line => lines.push(JSON.parse(line)))
    t.mock.method(console, 'error', line => lines.push(JSON.parse(line)))
    const source = {
      APP_MODE: 'foundation', NODE_ENV: 'test', DATABASE_URL: url.href, REDIS_URL: 'redis://127.0.0.1:1',
      FIREBASE_PROJECT_ID: 'fixture-project', SUPER_ADMIN_UID: 'fixture-new-owner', AUTH_ORIGIN: 'https://fixture.example',
      ...repair === undefined ? {} : { OWNER_UID_REPAIR: repair },
    }
    const verified = async () => ({ disabled: false, emailVerified: true, providerData: [{ providerId: 'google.com' }], displayName: 'New Owner' })
    const proceed = await provision(source, verified, () => new PrismaClient({ adapter: new PrismaPg(
      { connectionString: url.href, options: '-c search_path=' + schema + options }, { schema },
    ) }))
    t.mock.restoreAll()
    return { proceed, lines }
  }
  return { db, schema, state, startup }
}
const provisionLine = (ok, stage, code, blocking) => [{ event: 'super_admin_provision', ok, stage, code, blocking }]

test('OWNER_UID_REPAIR replaces a mismatched owner UID once and the trigger protects the new UID', async t => {
  const { db, state, startup } = await mismatchedOwner(t, 'owner_repair_')
  // Audit R18: a passkey revoked before the repair keeps its original revokedAt and isn't counted again.
  const earlierRevocation = new Date('2026-01-02T03:04:05.678Z')
  await db.query(`INSERT INTO "AdminPasskey" ("id", "adminUid", "publicKey", "counter", "revokedAt")
    VALUES ('fixture-revoked-key', 'fixture-previous-owner', '\\x00', 0, $1)`, [earlierRevocation])
  const before = await state()
  const repaired = await startup('fixture-new-owner')
  assert.deepEqual(repaired, { proceed: true, lines: provisionLine(true, 'postgres_owner_repair', 'OWNER_UID_REPAIRED', false) })
  const after = await state()
  const [owner, second] = after.admins
  assert.equal(owner.id, before.admins[0].id)
  assert.equal(owner.firebaseUid, 'fixture-new-owner')
  assert.equal(owner.isOwner, true)
  assert.equal(owner.sessionVersion, 4)
  assert.ok(owner.authNotBefore instanceof Date)
  // The earlier account's mailbox and photo go; the admin screen reads the new identity from Firebase.
  assert.deepEqual([owner.email, owner.photoUrl, owner.displayName], [null, null, 'New Owner'])
  // ON UPDATE CASCADE moves the earlier identity's passkeys to the new UID, so the repair revokes them (audit RP-2).
  assert.equal(owner.passkeyEpoch, before.admins[0].passkeyEpoch + 1)
  assert.deepEqual(after.passkeys.map(key => [key.id, key.adminUid, key.revokedAt instanceof Date]), [
    ['fixture-previous-key', 'fixture-new-owner', true], ['fixture-revoked-key', 'fixture-new-owner', true],
    ['fixture-second-key', 'fixture-second-admin', false],
  ])
  assert.deepEqual(after.passkeys[1].revokedAt, earlierRevocation)
  assert.deepEqual(second, before.admins[1])
  assert.deepEqual(after.invitations.map(invite => [invite.email, invite.revokedAt instanceof Date]), [
    ['accepted.owner.invite@gmail.com', false], ['pending.owner.invite@gmail.com', true], ['pending.second.invite@gmail.com', false],
  ])
  assert.equal(after.audit.length, 1)
  assert.equal(after.audit[0].action, 'Administrator owner identity replaced')
  assert.equal(after.audit[0].reference, String(owner.id))
  assert.equal(after.audit[0].detail, 'Pending invitations revoked: 1; passkeys revoked: 1')
  assert.doesNotMatch(JSON.stringify(after.audit), /fixture-(previous|new)-owner|@gmail/)
  assert.equal(after.trigger, 'O')
  await assert.rejects(db.query(`UPDATE "Administrator" SET "firebaseUid" = 'fixture-third-owner' WHERE "isOwner"`), /protected/)
  // Left set, the variable does nothing once the row matches.
  assert.deepEqual(await startup('fixture-new-owner'), { proceed: true, lines: provisionLine(true, 'postgres_owner_provisioning', 'OWNER_VERIFIED', false) })
  assert.deepEqual(await state(), after)
})

test('the owner repair never touches an inactive owner row (audit RP-5)', async t => {
  // provisionVerifiedOwner reports the UID before the active flag, so only the repair's own re-check stops this.
  const { state, startup } = await mismatchedOwner(t, 'owner_repair_inactive_', { active: false })
  const before = await state()
  assert.deepEqual(await startup('fixture-new-owner'), { proceed: false, lines: provisionLine(false, 'postgres_owner_repair', 'OWNER_INACTIVE', true) })
  assert.deepEqual(await state(), before)
})

test('a repair that waits on a held Administrator lock gives up before the deadline and blocks', async t => {
  const { schema, state, startup } = await mismatchedOwner(t, 'owner_repair_locked_')
  const holder = new pg.Client({ connectionString: process.env.SKS_ORDER_TEST_DATABASE_URL, options: '-c search_path=' + schema })
  await holder.connect()
  t.after(() => holder.end())
  await holder.query('BEGIN')
  await holder.query('LOCK TABLE "Administrator" IN ROW EXCLUSIVE MODE')
  const before = await state()
  const started = Date.now()
  const blocked = await startup('fixture-new-owner')
  const elapsed = Date.now() - started
  await holder.query('ROLLBACK')
  assert.deepEqual(blocked, { proceed: false, lines: provisionLine(false, 'postgres_owner_repair', 'OWNER_UID_MISMATCH', true) })
  // The lock timeout answers, not the 10 s deadline.
  assert.ok(elapsed < 8_000, 'repair waited ' + elapsed + ' ms')
  assert.deepEqual(await state(), before)
})

test('the repair locks the table before its re-check, so a racing administrator insert is a conflict (audit RP-5)', async t => {
  const { db, schema, state, startup } = await mismatchedOwner(t, 'owner_repair_race_')
  const racer = new pg.Client({ connectionString: process.env.SKS_ORDER_TEST_DATABASE_URL, options: '-c search_path=' + schema })
  await racer.connect()
  t.after(() => racer.end())
  await racer.query('BEGIN')
  await racer.query(`INSERT INTO "Administrator" ("firebaseUid") VALUES ('fixture-new-owner')`)
  const repair = startup('fixture-new-owner')
  // Commit the racing row only once the repair waits on a lock. Locked first, the repair then re-checks and sees it;
  // without the lock it would already have checked, and its UPDATE would fail on the unique UID instead.
  const waiting = async () => (await db.query(
    `SELECT 1 FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`)).rowCount > 0
  for (const end = Date.now() + 5_000; !(await waiting());) {
    assert.ok(Date.now() < end, 'the repair never waited on a lock')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await racer.query('COMMIT')
  assert.deepEqual(await repair, { proceed: false, lines: provisionLine(false, 'postgres_owner_repair', 'OWNER_REPAIR_CONFLICT', true) })
  const after = await state()
  assert.equal(after.admins[0].firebaseUid, 'fixture-previous-owner')
  assert.deepEqual([after.audit, after.trigger], [[], 'O'])
})

test('a missing or different OWNER_UID_REPAIR leaves a mismatched owner blocking startup', async t => {
  const { state, startup } = await mismatchedOwner(t, 'owner_no_repair_')
  const before = await state()
  for (const repair of [undefined, 'fixture-previous-owner', 'fixture-someone-else']) {
    assert.deepEqual(await startup(repair), { proceed: false, lines: provisionLine(false, 'postgres_owner_provisioning', 'OWNER_UID_MISMATCH', true) })
  }
  assert.deepEqual(await state(), before)
})

test('the owner repair refuses a UID that another administrator row holds and changes nothing', async t => {
  const { db, state, startup } = await mismatchedOwner(t, 'owner_repair_conflict_')
  await db.query(`UPDATE "Administrator" SET "firebaseUid" = 'fixture-new-owner' WHERE "firebaseUid" = 'fixture-second-admin'`)
  const before = await state()
  assert.deepEqual(await startup('fixture-new-owner'), { proceed: false, lines: provisionLine(false, 'postgres_owner_repair', 'OWNER_REPAIR_CONFLICT', true) })
  assert.deepEqual(await state(), before)
})

test('a database role that does not own the table cannot repair the owner', async t => {
  const { db, schema, state, startup } = await mismatchedOwner(t, 'owner_repair_denied_')
  const role = 'sks_repair_' + schema.slice(-12)
  await db.query(`CREATE ROLE "${role}" NOLOGIN`)
  try {
    await db.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`)
    await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`)
    const before = await state()
    assert.deepEqual(await startup('fixture-new-owner', ' -c role=' + role),
      { proceed: false, lines: provisionLine(false, 'postgres_owner_repair', 'OWNER_REPAIR_DENIED', true) })
    assert.deepEqual(await state(), before)
  } finally {
    await db.query(`DROP OWNED BY "${role}"`)
    await db.query(`DROP ROLE "${role}"`)
  }
})

test('administrator invitations require verified Google sign-in and revocation invalidates Redis sessions', {
  skip: !process.env.SKS_RATE_LIMIT_TEST_REDIS_URL && 'requires disposable Redis',
}, async t => {
  const database = new URL(process.env.SKS_ORDER_TEST_DATABASE_URL)
  const redisUrl = new URL(process.env.SKS_RATE_LIMIT_TEST_REDIS_URL)
  assert.equal(database.hostname, '127.0.0.1')
  assert.match(database.pathname, /^\/sks_order_test_[a-z0-9]+$/)
  assert.equal(redisUrl.hostname, '127.0.0.1')
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.href }) })
  const redis = createClient({ url: redisUrl.href, disableOfflineQueue: true, socket: { reconnectStrategy: false } })
  const catalog = catalogDatabase()
  const origin = 'https://fixture.example.invalid'
  const uid = 'fixture-owner-management'
  const owner = await db.administrator.create({ data: { firebaseUid: uid, isOwner: true } })
  const existing = { uid: 'fixture-existing-google', email: 'fixture.existing@gmail.com', displayName: 'Fixture Admin' }
  const newcomer = { uid: 'fixture-new-google', email: 'fixture.new@gmail.com' }
  const accountMap = new Map([[existing.uid, existing]])
  const directory = {
    async byEmail(email) { return [...accountMap.values()].find(account => account.email === email) ?? null },
    async byUid(uid) { return accountMap.get(uid) ?? null },
  }
  const claims = new Map()
  const createToken = (account, overrides = {}) => {
    const token = randomUUID()
    claims.set(token, { ...account, provider: 'google.com', authTime: Math.floor(Date.now() / 1000),
      emailVerified: true, mfa: false, ...overrides })
    return token
  }
  const services = firebaseIdentity(db, redis, 'fixture-management-suite', directory)
  let network = randomUUID()
  const auth = identityRoutes({
    ...services, allowSignIn: ip => services.allowSignIn(network + ':' + ip),
    recordFailedSignIn: ip => services.recordFailedSignIn(network + ':' + ip), verify: async token => claims.get(token) ?? null,
    account: async uid => ({ disabled: accountMap.get(uid) === 'ineligible', validAfter: 0 }),
  }, { authOrigin: origin, secure: true, captcha: { siteKey: 'fixture', verify: async token => token === 'fixture-proof' } })
  const admin = postgresAdminRoutes(db, catalog.specialOffers(), auth.adminOnly, undefined, directory)
  const server = createApp(200, catalog, false, undefined, undefined, auth.router,
    undefined, undefined, undefined, undefined, false, auth.customerOnly, undefined, false, undefined,
    { admin, enquiries: postgresEnquiries(db), origin }).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    if (redis.isOpen) redis.destroy()
    await db.$disconnect()
    catalog.close()
  })
  await once(server, 'listening')
  await redis.connect()
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const adminPath = '/admin/administrators'
  const baseHeaders = { Origin: origin, 'X-SKS-Auth': '1', 'Content-Type': 'application/json' }
  const signIn = (idToken, intent = 'admin', captchaToken = 'fixture-proof') =>
    fetch(endpoint + '/auth/session', { method: 'POST', headers: baseHeaders, body: JSON.stringify({ idToken, intent, captchaToken }) })
  const session = async response => {
    assert.equal(response.status, 200)
    return { ...baseHeaders, Cookie: response.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': (await response.json()).data.csrfToken }
  }
  const get = (path, headers) => fetch(endpoint + path, { headers })
  const write = (path, method, data, headers) => fetch(endpoint + path, { method, headers, body: JSON.stringify(data) })
  const actor = await session(await signIn(createToken({ uid, email: 'fixture.owner@gmail.com' })))
  const customer = await session(await signIn(createToken({ uid: 'fixture-only-customer', email: 'fixture.customer@gmail.com' }), 'customer'))
  const invite = (email, headers = actor) => write(adminPath, 'POST', { email }, headers)
  const transition = (entry, action, headers = actor) => write(adminPath + '/' + entry.kind + '/' + entry.id, 'PATCH', { action }, headers)
  assert.equal((await get(adminPath, customer)).status, 403)
  assert.equal((await invite(existing.email, customer)).status, 403)
  assert.equal((await invite(existing.email, { ...actor, 'X-CSRF-Token': 'invalid' })).status, 403)
  assert.equal((await invite(existing.email, { ...actor, Origin: 'https://other.invalid' })).status, 403)
  assert.equal((await invite(existing.email)).status, 201)
  assert.equal((await db.adminInvitation.findUnique({ where: { email: existing.email } })).expectedUid, existing.uid)
  assert.equal((await invite(existing.email.toUpperCase())).status, 409)
  assert.equal((await invite('other@example.test')).status, 400)
  assert.equal((await signIn(createToken(existing, { emailVerified: false }))).status, 401)
  assert.equal((await signIn(createToken(existing, { provider: 'password' }))).status, 403)
  assert.equal((await signIn(createToken(existing), 'admin', 'bad')).status, 403)
  assert.equal((await signIn(createToken(existing, { authTime: Math.floor(Date.now() / 1000) - 600 }))).status, 403)
  assert.equal(await db.administrator.count({ where: { firebaseUid: existing.uid } }), 0)

  const secondUid = { ...existing, uid: 'fixture-other-google' }
  accountMap.set(secondUid.uid, secondUid)
  assert.equal((await signIn(createToken(secondUid))).status, 403)
  accountMap.delete(secondUid.uid)
  const accepted = await Promise.all([signIn(createToken(existing)), signIn(createToken(existing))])
  const credentials = await Promise.all(accepted.map(session))
  assert.equal(await db.administrator.count({ where: { firebaseUid: existing.uid } }), 1)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Administrator invitation accepted', actor: existing.uid } }), 1)
  const valid = await Promise.all(credentials.map(value => get(adminPath, value)))
  const adminSession = credentials[valid.findIndex(value => value.status === 200)]
  assert(adminSession)
  assert.equal((await signIn(createToken(secondUid))).status, 403)
  // Five counted refusals so far; the refused security check above is not counted (CN-L1), and successful sign-ins never count. Five more reach ten, then the window is closed.
  for (let i = 0; i < 5; i++) assert.equal((await signIn(createToken(secondUid))).status, 403)
  assert.equal((await signIn(createToken(secondUid))).status, 429)
  network = randomUUID()

  accountMap.set(existing.uid, 'ineligible')
  assert.equal((await get(adminPath, adminSession)).status, 403)
  assert.equal((await invite(newcomer.email, adminSession)).status, 403)
  accountMap.set(existing.uid, existing)
  // Only the owner manages access (audit M-2); other Super Admins are refused before any change.
  const refused = await invite(newcomer.email, adminSession)
  assert.equal(refused.status, 403)
  assert.equal((await refused.json()).error.code, 'OWNER_REQUIRED')
  assert.equal(await db.adminInvitation.count({ where: { email: newcomer.email } }), 0)
  assert.equal((await (await get(adminPath, adminSession)).json()).data.canManage, false)
  assert.equal((await (await get(adminPath, actor)).json()).data.canManage, true)
  assert.equal((await invite(newcomer.email)).status, 201)
  let pending = await db.adminInvitation.findUnique({ where: { email: newcomer.email } })
  assert.equal(pending.expectedUid, null)
  assert.equal(pending.invitedBy, uid)
  accountMap.set(newcomer.uid, newcomer)
  const yesterday = new Date(Date.now() - 48 * 60 * 60_000)
  await db.adminInvitation.update({ where: { id: pending.id }, data: { createdAt: yesterday, expiresAt: new Date(yesterday.getTime() + 60_000) } })
  assert.equal((await signIn(createToken(newcomer))).status, 403)
  pending = { ...pending, kind: 'invitation' }
  assert.equal((await transition(pending, 'restore', adminSession)).status, 403)
  assert.equal((await transition(pending, 'restore')).status, 204)
  assert.equal((await transition(pending, 'revoke')).status, 204)
  assert.equal((await signIn(createToken(newcomer))).status, 403)
  assert.equal((await transition(pending, 'restore')).status, 204)
  assert.equal((await signIn(createToken(newcomer))).status, 200)
  // Gmail ignores dots and +tags: a respelled mailbox is a duplicate, and an invitation accepts its other spelling.
  const respelled = await invite('fixturenew+alias@gmail.com')
  assert.equal(respelled.status, 409)
  assert.equal((await respelled.json()).error.code, 'ADMIN_ALREADY_EXISTS')
  const dotted = { uid: 'fixture-dotted-google', email: 'fixturedotted@gmail.com' }
  assert.equal((await invite('fixture.dotted@gmail.com')).status, 201)
  accountMap.set(dotted.uid, dotted)
  assert.equal((await signIn(createToken(dotted))).status, 200)
  const newcomerAccount = { ...(await db.administrator.findUnique({ where: { firebaseUid: newcomer.uid } })), kind: 'account' }
  assert.equal((await transition(newcomerAccount, 'revoke', adminSession)).status, 403)
  assert.equal((await db.administrator.findUnique({ where: { firebaseUid: newcomer.uid } })).active, true)
  // An invitation a Super Admin sent before owner-only management must still end with their access.
  const stranded = { uid: 'fixture-stranded-google', email: 'fixture.stranded@gmail.com' }
  await db.adminInvitation.create({ data: { email: stranded.email, invitedBy: existing.uid, expiresAt: new Date(Date.now() + 60 * 60_000) } })

  const added = { ...(await db.administrator.findUnique({ where: { firebaseUid: existing.uid } })), kind: 'account' }
  assert.equal((await transition(added, 'revoke', adminSession)).status, 403)
  assert.equal((await transition({ ...owner, kind: 'account' }, 'revoke', adminSession)).status, 403)
  await assert.rejects(db.administrator.delete({ where: { id: owner.id } }))
  await assert.rejects(db.administrator.update({ where: { id: owner.id }, data: { active: false } }))
  const digest = createHash('sha256').update(actor.Cookie.split('=')[1]).digest('hex')
  const prior = JSON.parse(await redis.get('sks:auth:session:' + digest))
  await services.sessions.issue(digest, { ...prior, authTime: Math.floor(Date.now() / 1000) - 600 })
  const stale = await transition(added, 'revoke')
  assert.equal(stale.status, 403)
  assert.equal((await stale.json()).error.code, 'RECENT_ADMIN_AUTH_REQUIRED')
  await services.sessions.issue(digest, prior)
  assert.equal((await transition(added, 'revoke')).status, 204)
  assert.equal((await get(adminPath, adminSession)).status, 403)
  // Revoking an administrator revokes their pending invitations, and acceptance requires an active inviter.
  const strandedInvite = await db.adminInvitation.findUnique({ where: { email: stranded.email } })
  assert(strandedInvite.revokedAt)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Administrator invitation revoked', reference: strandedInvite.id } }), 1)
  await db.adminInvitation.update({ where: { email: stranded.email }, data: { revokedAt: null } })
  accountMap.set(stranded.uid, stranded)
  network = randomUUID()
  assert.equal((await signIn(createToken(stranded))).status, 403)
  network = randomUUID()
  assert.equal((await signIn(createToken(existing))).status, 403)
  assert.equal((await transition(added, 'restore')).status, 204)
  assert.equal((await get(adminPath, adminSession)).status, 403)
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal((await signIn(createToken(existing))).status, 200)
  // Only the owner's invitations can be accepted (audit M2-1), even one inserted directly by an active Super Admin.
  assert.equal((await signIn(createToken(stranded))).status, 403)
  assert.equal(await db.administrator.count({ where: { firebaseUid: stranded.uid } }), 0)
  assert.equal((await get('/auth/me', customer)).status, 200)
  const open = await db.adminInvitation.count({ where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } })
  await db.adminInvitation.createMany({ data: Array.from({ length: 10 - open }, (_, index) => ({
    email: 'fixture.cap' + index + '@gmail.com', invitedBy: uid, expiresAt: new Date(Date.now() + 60 * 60_000),
  })) })
  const capped = await invite('fixture.capped@gmail.com')
  assert.equal(capped.status, 409)
  assert.equal((await capped.json()).error.code, 'ADMIN_INVITATION_LIMIT')
  const freed = { ...(await db.adminInvitation.findUnique({ where: { email: 'fixture.cap0@gmail.com' } })), kind: 'invitation' }
  assert.equal((await transition(freed, 'revoke')).status, 204)
  assert.equal((await invite('fixture.capped@gmail.com')).status, 201)
  assert.equal((await transition(freed, 'restore')).status, 409)
  await redis.quit()
  assert.equal((await get(adminPath, actor)).status, 503)
})

// docs/delivery-charges-spec.md: the charge comes only from the zone row; closed zones take no order and hold no stock.
test('delivery zones price orders on the server, refuse closed zones and snapshot the window', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const closeAll = () => db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
  t.after(async () => { await closeAll(); await db.$disconnect() })
  // The courier-charge release opens every zone at no charge (days kept, or these defaults; earlier tests close local again);
  // this test starts them closed.
  assert.deepEqual((await db.deliveryZone.findMany({ where: { id: { not: 'local' } }, orderBy: { id: 'asc' } })).map(zone => [zone.id, zone.mode,
    zone.chargePaise, zone.minDays, zone.maxDays]), [['far', 'FIXED', 0, 5, 10], ['india', 'FIXED', 0, 3, 7], ['south', 'FIXED', 0, 2, 4],
    ['tamil-nadu', 'FIXED', 0, 1, 3]], 'seeded open at no charge')
  await closeAll()
  await db.customer.create({ data: { firebaseUid: 'fixture-zones' } })
  await db.product.create({ data: { name: 'Zone fixture sweet', slug: 'zone-fixture-sweet', description: 'Delivery zones',
    category: { create: { name: 'Zone fixture', slug: 'zone-fixture' } },
    variants: { create: [{ sku: 'KS-77-250g', weightGrams: 250, pricePaise: 10000 }] } } })
  // The lookups use the real clock, so dates come from the earliest date they return.
  const addDays = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)
  const actor = (req, res, next) => { res.locals.customerUid = 'fixture-zones'; next() }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, actor), undefined, undefined, false, undefined, undefined, true, undefined, undefined, undefined,
    deliveryZoneStore(db).find).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const lookup = async path => (await (await fetch(api + path)).json()).data
  let date = '2026-12-31'
  const order = (pincode, slotId, extra = {}) => fetch(api + '/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ address: { recipient: 'Zone Guest', contact: '+919000000077', street: 'Example Street', city: 'Example',
      state: 'Example', pincode }, date, slotId, items: [{ sku: 'KS-77-250g', quantity: 1 }], ...extra }) })
  const ordersBefore = await db.commerceOrder.count()

  // Closed and unknown: nothing to pay for, no order and no hold.
  assert.deepEqual(await lookup('/pincodes/635802'), { pincode: '635802', serviceable: false, zone: 'local', zoneName: 'Ambur and nearby',
    mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null, slots: 'timed', earliestDate: null, reason: 'ZONE_CLOSED' })
  assert.equal((await lookup('/pincodes/999999')).reason, 'NO_ZONE')
  assert.deepEqual((await lookup('/delivery/slots?pincode=635802&date=' + addDays(new Date().toISOString(), 2))).slots, [])
  for (const [pincode, slot] of [['635802', 'morning'], ['999999', 'morning'], ['560001', 'dispatch']]) {
    const refused = await order(pincode, slot)
    assert.deepEqual([refused.status, (await refused.json()).error.code], [409, 'DELIVERY_UNAVAILABLE'], pincode)
  }
  // South with a charge but no days stays closed.
  await db.deliveryZone.update({ where: { id: 'south' }, data: { mode: 'FIXED', chargePaise: 12000 } })
  assert.equal((await order('560001', 'dispatch')).status, 409)
  assert.equal(await db.commerceOrder.count(), ordersBefore)

  // Open: the lookups show the zone's charge and window, and the order's total includes the server's charge.
  await db.deliveryZone.update({ where: { id: 'south' }, data: { minDays: 2, maxDays: 4 } })
  const open = await lookup('/pincodes/560001')
  date = open.earliestDate
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/)
  assert.deepEqual(open, { pincode: '560001', serviceable: true, zone: 'south', zoneName: 'South India', mode: 'FIXED',
    chargePaise: 12000, minDays: 2, maxDays: 4, slots: 'dispatch', earliestDate: date })
  assert.deepEqual((await lookup('/delivery/slots?pincode=560001&date=' + date)).slots,
    [{ id: 'dispatch', date, expectedFrom: addDays(date, 2), expectedTo: addDays(date, 4) }])
  const variant = await db.productVariant.findUniqueOrThrow({ where: { sku: 'KS-77-250g' } })
  await db.inventoryDay.create({ data: { variantId: variant.id, dispatchDate: new Date(date + 'T00:00:00Z'), stock: 20 } })
  const placed = await order('560001', 'dispatch')
  assert.equal(placed.status, 201)
  const { data: south } = await placed.json()
  assert.deepEqual([south.deliveryPaise, south.subtotalPaise, south.totalPaise, south.deliveryZone, south.expectedFrom, south.expectedTo],
    [12000, 10000, 22000, 'south', addDays(date, 2), addDays(date, 4)])
  const timedSouth = await order('560001', 'morning')
  assert.deepEqual([timedSouth.status, (await timedSouth.json()).error.code], [409, 'SLOT_UNAVAILABLE'])
  assert.equal((await order('560001', 'dispatch', { deliveryPaise: 0 })).status, 400)

  // An admin change after the lookup prices the next order; the placed order keeps its snapshot.
  await db.deliveryZone.update({ where: { id: 'south' }, data: { chargePaise: 15000, minDays: 5, maxDays: 9 } })
  const { data: repriced } = await (await order('560001', 'dispatch')).json()
  assert.deepEqual([repriced.deliveryPaise, repriced.totalPaise, repriced.expectedTo], [15000, 25000, addDays(date, 9)])
  const kept = await db.commerceOrder.findUniqueOrThrow({ where: { id: south.id } })
  assert.deepEqual([kept.deliveryPaise, kept.deliveryZone, kept.deliveryMinDays, kept.deliveryMaxDays], [12000, 'south', 2, 4])
  // An admin save still in its transaction holds the row: the order waits for it (FOR SHARE) and prices with the saved charge.
  const admin = new pg.Client({ connectionString })
  await admin.connect()
  t.after(() => admin.end())
  await admin.query('BEGIN')
  await admin.query(`UPDATE "DeliveryZone" SET "chargePaise" = 17000 WHERE "id" = 'south'`)
  const waiting = order('560001', 'dispatch')
  await new Promise(resolve => setTimeout(resolve, 500))
  await admin.query('COMMIT')
  const { data: waited } = await (await waiting).json()
  assert.deepEqual([waited.deliveryPaise, waited.totalPaise], [17000, 27000])

  // Local delivery keeps the timed slots; a charge of 0 is the admin's choice.
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 0 } })
  assert.deepEqual((await lookup('/delivery/slots?pincode=635802&date=' + date)).slots.map(slot => slot.id), ['morning', 'afternoon'])
  assert.equal((await order('635802', 'dispatch')).status, 409)
  const { data: local } = await (await order('635802', 'afternoon')).json()
  assert.deepEqual([local.deliveryPaise, local.totalPaise, local.deliveryZone, local.expectedFrom, local.expectedTo], [0, 10000, 'local', null, null])
})

// docs/delivery-quotes-spec.md §1, §2: a QUOTE zone takes orders at delivery 0 that wait for the shop's charge.
test('sweets are made fresh: no stock rows are needed, and a weight is refused only while the admin marks it out of stock', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(async () => {
    await db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
    await db.$disconnect()
  })
  await db.customer.create({ data: { firebaseUid: 'fixture-fresh' } })
  await db.product.create({ data: { name: 'Fresh fixture sweet', slug: 'fresh-fixture-sweet', description: 'Made fresh',
    category: { create: { name: 'Fresh fixture', slug: 'fresh-fixture' } },
    variants: { create: [{ sku: 'KS-93-250g', weightGrams: 250, pricePaise: 10000 }, { sku: 'KS-93-500g', weightGrams: 500, pricePaise: 19000 }] } } })
  await db.deliveryZone.update({ where: { id: 'south' }, data: { mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4 } })
  const actor = (req, res, next) => { res.locals.customerUid = 'fixture-fresh'; next() }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, actor), undefined, undefined, false, undefined, undefined, true, undefined, undefined, undefined,
    deliveryZoneStore(db).find).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const date = (await (await fetch(api + '/pincodes/560001')).json()).data.earliestDate
  const order = (sku, quantity) => fetch(api + '/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ address: { recipient: 'Fresh Guest', contact: '+919000000078', street: 'Example Street', city: 'Example',
      state: 'Example', pincode: '560001' }, date, slotId: 'dispatch', items: [{ sku, quantity }] }) })
  const variants = await db.productVariant.findMany({ where: { sku: { startsWith: 'KS-93-' } }, orderBy: { weightGrams: 'asc' } })
  assert.deepEqual(variants.map(variant => variant.outOfStock), [false, false])
  assert.equal(await db.inventoryDay.count({ where: { variantId: { in: variants.map(variant => variant.id) } } }), 0)
  // No stock row and a large quantity: always available.
  const placed = await order('KS-93-250g', 40)
  assert.equal(placed.status, 201)
  assert.equal((await placed.json()).data.subtotalPaise, 400_000)
  // Ticked out of stock: refused with the usual answer, and no order is made.
  await db.productVariant.update({ where: { sku: 'KS-93-500g' }, data: { outOfStock: true } })
  const before = await db.commerceOrder.count()
  const refused = await order('KS-93-500g', 1)
  assert.deepEqual([refused.status, (await refused.json()).error.code], [409, 'STOCK_UNAVAILABLE'])
  assert.equal(await db.commerceOrder.count(), before)
  // The other weight is untouched, and un-ticking makes it orderable again.
  assert.equal((await order('KS-93-250g', 1)).status, 201)
  await db.productVariant.update({ where: { sku: 'KS-93-500g' }, data: { outOfStock: false } })
  assert.equal((await order('KS-93-500g', 1)).status, 201)
})

test('a sweet with an amount left: grams across its weights, one winner in a race, and old day stock rows ignored', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(async () => {
    await db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
    await db.$disconnect()
  })
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-left' }, { firebaseUid: 'fixture-left-b' }] })
  const sweet = await db.product.create({ data: { name: 'Left fixture sweet', slug: 'left-fixture-sweet', description: 'Amount left',
    stockLeftGrams: 1000, category: { create: { name: 'Left fixture', slug: 'left-fixture' } },
    variants: { create: [{ sku: 'KS-94-250g', weightGrams: 250, pricePaise: 10000 }, { sku: 'KS-94-500g', weightGrams: 500, pricePaise: 19000 },
      { sku: 'KS-94-1kg', weightGrams: 1000, pricePaise: 36000 }] } }, include: { variants: true } })
  await db.deliveryZone.update({ where: { id: 'south' }, data: { mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4 } })
  const actor = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor') ?? 'fixture-left'; next() }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, actor), undefined, undefined, false, undefined, undefined, true, undefined, undefined, undefined,
    deliveryZoneStore(db).find).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const date = (await (await fetch(api + '/pincodes/560001')).json()).data.earliestDate
  // An old per-day row of 0 is no longer read: only the amount on the sweet counts.
  await db.inventoryDay.create({ data: { variantId: sweet.variants[0].id, dispatchDate: new Date(date + 'T00:00:00Z'), stock: 0 } })
  const order = (items, uid = 'fixture-left') => fetch(api + '/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Order-Test-Actor': uid },
    body: JSON.stringify({ address: { recipient: 'Left Guest', contact: '+919000000094', street: 'Example Street', city: 'Example',
      state: 'Example', pincode: '560001' }, date, slotId: 'dispatch', items }) })
  const left = (sku, quantity) => ({ sku: 'KS-94-' + sku, quantity })
  const before = await db.commerceOrder.count()
  // 1000 g left, two buyers at once want 1 kg each (one as 500 g + 2 × 250 g): exactly one order is made.
  const race = await Promise.all([order([left('1kg', 1)]), order([left('500g', 1), left('250g', 2)], 'fixture-left-b')])
  assert.deepEqual(race.map(response => response.status).sort(), [201, 409])
  assert.equal((await race.find(response => response.status === 409).json()).error.code, 'STOCK_UNAVAILABLE')
  assert.equal(await db.commerceOrder.count(), before + 1)
  // The open hold keeps it: even 250 g more is refused, and an unpaid hold takes nothing from the amount itself.
  assert.equal((await order([left('250g', 1)])).status, 409)
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: sweet.id } })).stockLeftGrams, 1000)
  // More made: 750 g fits exactly beside the hold, then nothing more.
  await db.product.update({ where: { id: sweet.id }, data: { stockLeftGrams: 1750 } })
  assert.equal((await order([left('500g', 1), left('250g', 1)])).status, 201)
  assert.equal((await order([left('250g', 1)])).status, 409)
  // None set: always available again.
  await db.product.update({ where: { id: sweet.id }, data: { stockLeftGrams: null } })
  assert.equal((await order([left('1kg', 20)])).status, 201)
})

test('a refused order says which sweets are missing, what is left, and only the own order that holds one', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  t.after(async () => {
    await db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
    await db.$disconnect()
  })
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-miss' }, { firebaseUid: 'fixture-miss-b' }] })
  const category = await db.category.create({ data: { name: 'Missing fixture', slug: 'missing-fixture' } })
  const sweet = (number, fields) => db.product.create({ data: { name: 'Missing sweet ' + number, slug: 'missing-sweet-' + number, description: 'Missing',
    categoryId: category.id, variants: { create: [['250g', 250], ['500g', 500], ['1kg', 1000]].map(([weight, weightGrams]) =>
      ({ sku: `KS-${number}-${weight}`, weightGrams, pricePaise: weightGrams * 40 })) }, ...fields } })
  const limited = await sweet(95, { stockLeftGrams: 1000 })
  await sweet(96)
  const soldOut = await sweet(97)
  await db.productVariant.update({ where: { sku: 'KS-97-500g' }, data: { outOfStock: true } })
  await db.deliveryZone.update({ where: { id: 'south' }, data: { mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4 } })
  const actor = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, actor), undefined, undefined, false, undefined, undefined, true, undefined, undefined, undefined,
    deliveryZoneStore(db).find).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const date = (await (await fetch(api + '/pincodes/560001')).json()).data.earliestDate
  const order = async (items, uid = 'fixture-miss') => {
    const response = await fetch(api + '/orders', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Order-Test-Actor': uid },
      body: JSON.stringify({ address: { recipient: 'Missing Guest', contact: '+919000000095', street: 'Example Street', city: 'Example',
        state: 'Example', pincode: '560001' }, date, slotId: 'dispatch', items: items.map(([sku, quantity]) => ({ sku: 'KS-' + sku, quantity })) }) })
    return { status: response.status, ...await response.json() }
  }
  const refused = async (items, missing, heldByOrder, uid) => {
    const { status, error } = await order(items, uid)
    assert.equal(status, 409)
    assert.deepEqual(error, { code: 'STOCK_UNAVAILABLE', message: 'One or more items are unavailable in the requested quantity.',
      items: missing.map(([sku, leftGrams]) => ({ sku: 'KS-' + sku, leftGrams })), ...(heldByOrder && { heldByOrder }) })
  }
  const before = await db.commerceOrder.count()

  // Not for sale: the weight, the sweet, its category, or no such sweet. Nothing of it can be had, whatever is left.
  await refused([['97-500g', 1]], [['97-500g', 0]])
  await refused([['9999-1kg', 1]], [['9999-1kg', 0]])
  await db.product.update({ where: { id: soldOut.id }, data: { inStock: false } })
  await refused([['97-250g', 1]], [['97-250g', 0]])
  await db.category.update({ where: { id: category.id }, data: { active: false } })
  await refused([['95-250g', 1]], [['95-250g', 0]])
  await db.category.update({ where: { id: category.id }, data: { active: true } })

  // Two weights of one sweet, each fine alone and together too much: both lines, in the order asked.
  await refused([['95-500g', 2], ['95-250g', 1]], [['95-500g', 1000], ['95-250g', 1000]])
  // A mixed bag names only the bad lines, both kinds in one answer.
  await refused([['97-250g', 1], ['96-1kg', 3], ['95-1kg', 2]], [['97-250g', 0], ['95-1kg', 1000]])
  assert.equal(await db.commerceOrder.count(), before)

  // Another customer's hold lowers what is left and is never mentioned.
  const theirs = await order([['95-500g', 1]], 'fixture-miss-b')
  assert.equal(theirs.status, 201)
  await refused([['95-1kg', 1]], [['95-1kg', 500]])
  // The own open order is named, the newest one if there are more; the other customer still sees no id.
  const own = await order([['95-250g', 1]])
  assert.equal(own.status, 201)
  await refused([['95-1kg', 1]], [['95-1kg', 250]], own.data.id)
  await db.commerceOrder.update({ where: { id: own.data.id }, data: { createdAt: new Date(Date.now() - 1000) } })
  const newest = await order([['95-250g', 1]])
  assert.equal(newest.status, 201)
  await refused([['95-1kg', 1]], [['95-1kg', 0]], newest.data.id)
  await refused([['95-1kg', 1]], [['95-1kg', 0]], theirs.data.id, 'fixture-miss-b')
  // It holds none of the missing sweets: not named.
  await refused([['97-250g', 1]], [['97-250g', 0]])
  // Fewer grams left than are held: never below 0.
  await db.product.update({ where: { id: limited.id }, data: { stockLeftGrams: 100 } })
  await refused([['95-250g', 1]], [['95-250g', 0]], newest.data.id)
  await db.product.update({ where: { id: limited.id }, data: { stockLeftGrams: 1000 } })

  // A cancelled, an ended or a paid own order is not one that can be paid.
  const ended = new Date(Date.now() - 1)
  await db.commerceOrder.update({ where: { id: newest.data.id }, data: { cancelledAt: new Date(), cancelReason: 'customer' } })
  await db.commerceOrder.update({ where: { id: own.data.id }, data: { createdAt: new Date(Date.now() - 60_000), heldUntil: ended } })
  await refused([['95-1kg', 1]], [['95-1kg', 250]])
  await db.commerceOrder.update({ where: { id: newest.data.id }, data: { cancelledAt: null, cancelReason: null, paymentState: 'PAID', paidAt: new Date() } })
  await refused([['95-1kg', 1]], [['95-1kg', 500]])
})

test('a QUOTE zone places orders that wait for the shop\'s charge, at most two open per customer', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  const closeAll = () => db.deliveryZone.updateMany({ data: { mode: 'CLOSED', chargePaise: null, minDays: null, maxDays: null } })
  t.after(async () => { await closeAll(); await db.$disconnect() })
  await closeAll()
  await db.deliveryZone.update({ where: { id: 'tamil-nadu' }, data: { mode: 'QUOTE', minDays: 1, maxDays: 2 } })
  await db.deliveryZone.update({ where: { id: 'south' }, data: { mode: 'FIXED', chargePaise: 12000, minDays: 2, maxDays: 4 } })
  const uid = 'fixture-quotes-' + randomUUID()
  const { id: customerId } = await db.customer.create({ data: { firebaseUid: uid } })
  await db.product.create({ data: { name: 'Quote fixture sweet', slug: 'quote-fixture-sweet', description: 'Delivery quotes',
    category: { create: { name: 'Quote fixture', slug: 'quote-fixture' } },
    variants: { create: [{ sku: 'KS-78-250g', weightGrams: 250, pricePaise: 10000 }] } } })
  const actor = (req, res, next) => { res.locals.customerUid = uid; next() }
  const catalog = catalogDatabase(':memory:')
  // A quote order never reaches Razorpay from the pay-attempt route.
  const payments = commercePaymentRoutes(db, actor, { keyId: 'rzp_test_fixture', keySecret: 'fixture-secret' },
    async () => { throw new Error('unexpected Razorpay call') })
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, actor), payments, undefined, false, undefined, undefined, true, undefined, undefined, undefined,
    deliveryZoneStore(db).find).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const lookup = async path => (await (await fetch(api + path)).json()).data
  const quoteZone = await lookup('/pincodes/600001')
  const date = quoteZone.earliestDate
  // A QUOTE zone shows no charge or days, even when it keeps days from an earlier FIXED setting.
  assert.deepEqual(quoteZone, { pincode: '600001', serviceable: true, zone: 'tamil-nadu', zoneName: 'Tamil Nadu and Puducherry',
    mode: 'QUOTE', chargePaise: null, minDays: null, maxDays: null, slots: 'quote', earliestDate: date })
  assert.deepEqual((await lookup('/delivery/slots?pincode=600001&date=' + date)).slots, [{ id: 'quote', date }])
  const variant = await db.productVariant.findUniqueOrThrow({ where: { sku: 'KS-78-250g' } })
  await db.inventoryDay.create({ data: { variantId: variant.id, dispatchDate: new Date(date + 'T00:00:00Z'), stock: 20 } })
  const order = (pincode, slotId) => fetch(api + '/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ address: { recipient: 'Quote Guest', contact: '+919000000078', street: 'Example Street', city: 'Example',
      state: 'Example', pincode }, date, slotId, items: [{ sku: 'KS-78-250g', quantity: 1 }] }) })
  const code = async response => [response.status, (await response.json()).error?.code]

  // "quote" is the only slot of a QUOTE zone and never a slot of a FIXED one.
  for (const [pincode, slot] of [['600001', 'dispatch'], ['600001', 'morning'], ['560001', 'quote']]) {
    assert.deepEqual(await code(await order(pincode, slot)), [409, 'SLOT_UNAVAILABLE'], pincode + ' ' + slot)
  }
  const placed = await order('600001', 'quote')
  assert.equal(placed.status, 201)
  const { data: first } = await placed.json()
  assert.deepEqual([first.status, first.quoteState, first.deliveryPaise, first.subtotalPaise, first.totalPaise, first.deliveryZone,
    first.expectedFrom, first.quote, first.quoteEndReason, first.dispatch], ['AWAITING_QUOTE', 'AWAITING_QUOTE', 0, 10000, 10000,
    'tamil-nadu', null, null, null, null])
  const created = Date.parse(first.createdAt)
  // The shop has 24 hours to quote; the order's deadline is its stock hold.
  assert.deepEqual([first.quoteDeadline, Date.parse(first.heldUntil) - created, Date.parse(first.expiresAt) - created],
    [first.heldUntil, 24 * 3_600_000, 24.5 * 3_600_000])

  // Two open quote orders at most, counted under the customer lock: of two racing orders for the last place, one wins.
  const racing = await Promise.all([order('600001', 'quote'), order('600001', 'quote')])
  assert.deepEqual((await Promise.all(racing.map(code))).map(([status, error]) => status + (error ?? '')).sort(), ['201', '409QUOTE_LIMIT'])
  assert.deepEqual(await code(await order('600001', 'quote')), [409, 'QUOTE_LIMIT'])
  assert.equal((await order('560001', 'dispatch')).status, 201, 'the limit counts quote orders only')
  // An order whose hold has ended no longer counts.
  await db.commerceOrder.update({ where: { id: first.id }, data: { heldUntil: new Date(created + 1) } })
  assert.equal((await order('600001', 'quote')).status, 201)
  assert.equal(await db.commerceOrder.count({ where: { customerId, quoteState: 'AWAITING_QUOTE' } }), 3)

  // A quote order is paid only through its link.
  const attempt = await fetch(api + '/payments/attempts', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: first.id }) })
  assert.deepEqual(await code(attempt), [409, 'QUOTE_ORDER'])

  // The database refuses a charge on an order still waiting for its quote, a sent unpaid order and an end without its reason.
  const raw = new pg.Client({ connectionString })
  await raw.connect()
  t.after(() => raw.end())
  for (const statement of [
    `UPDATE "CommerceOrder" SET "deliveryPaise" = 500, "totalPaise" = "totalPaise" + 500 WHERE "id" = $1`,
    `UPDATE "CommerceOrder" SET "dispatchedAt" = now() WHERE "id" = $1`,
    `UPDATE "CommerceOrder" SET "quoteState" = 'EXPIRED' WHERE "id" = $1`,
    `UPDATE "CommerceOrder" SET "quoteState" = 'EXPIRED', "quoteEndReason" = 'NOT_DELIVERABLE' WHERE "id" = $1`,
    `UPDATE "CommerceOrder" SET "quoteEndReason" = 'LINK_EXPIRED' WHERE "id" = $1`,
    `UPDATE "CommerceOrder" SET "quoteVersion" = 21 WHERE "id" = $1`,
    `UPDATE "DeliveryZone" SET "chargePaise" = 100 WHERE "id" = 'tamil-nadu'`,
    `UPDATE "DeliveryZone" SET "mode" = 'OPEN' WHERE "id" = 'tamil-nadu'`,
  ]) await assert.rejects(raw.query(statement, statement.includes('$1') ? [first.id] : []), /check constraint/, statement)
  await raw.query(`UPDATE "CommerceOrder" SET "quoteState" = 'EXPIRED', "quoteEndReason" = 'NOT_CONFIRMED' WHERE "id" = $1`, [first.id])
})

// docs/coupon-codes-spec.md: the server reads the coupon inside the order, keeps a copy, and Razorpay is asked for that total.
test('coupon codes: the server prices the discount, keeps a copy on the order and refuses bad codes alike', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  t.after(async () => { await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } }); await db.$disconnect() })
  const day = new Date('2026-11-26T00:00:00Z')
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-coupon-a' }, { firebaseUid: 'fixture-coupon-b' }] })
  const stock = { create: { dispatchDate: day, stock: 50 } }
  await db.product.create({ data: { name: 'Coupon fixture sweet', slug: 'coupon-fixture-sweet', description: 'Coupon codes',
    category: { create: { name: 'Coupon fixture', slug: 'coupon-fixture' } },
    variants: { create: [{ sku: 'KS-79-250g', weightGrams: 250, pricePaise: 10000, inventory: stock },
      { sku: 'KS-79-500g', weightGrams: 500, pricePaise: 500, inventory: stock },
      { sku: 'KS-79-1kg', weightGrams: 1000, pricePaise: 1000, inventory: stock }] } } })
  await db.coupon.createMany({ data: [['TEST10', 10, true], ['OFF10', 10, false], ['MAX90', 90, true], ['GONE10', 10, true]]
    .map(([code, percentOff, active]) => ({ code, percentOff, active, updatedBy: 'fixture-admin' })) })
  const now = Date.parse('2026-11-25T05:00:00Z')
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const webhookSecret = randomUUID()
  const gatewayPayments = new Map()
  let attempts = 0
  let pendingRefund
  const provider = async (target, init) => {
    if (target.endsWith('/refunds?count=100')) return Response.json({ entity: 'collection', items: pendingRefund ? [pendingRefund] : [] })
    if (target.endsWith('/refund')) {
      const { amount, receipt } = JSON.parse(init.body)
      pendingRefund = { id: 'rfnd_coupon1', payment_id: 'pay_coupon1', amount, receipt, currency: 'INR', status: 'pending' }
      return Response.json(pendingRefund)
    }
    if (target.endsWith('/orders')) return Response.json({ ...JSON.parse(init.body), id: 'order_coupon' + ++attempts })
    if (target.endsWith('/payments')) {
      return Response.json({ items: [...gatewayPayments.values()].filter(payment => payment.order_id === target.split('/').at(-2)) })
    }
    return Response.json(gatewayPayments.get(target.split('/').at(-1)))
  }
  const payments = commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret },
    provider, () => now, (req, res, next) => {
      if (req.get('X-Order-Test-Admin') !== 'fixture-admin') return res.sendStatus(403)
      res.locals.adminUid = 'fixture-admin'
      next()
    })
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, fixtureCustomer, () => now), payments).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const body = (extra = {}, items = [{ sku: 'KS-79-250g', quantity: 3 }]) => ({ address: { recipient: 'Coupon Guest',
    contact: '+919000000078', street: 'Example Street', city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' },
    date: '2026-11-26', slotId: 'morning', items, ...extra })
  const post = async (input, key = randomUUID(), uid = 'fixture-coupon-a') => {
    const response = await fetch(api + '/orders', { method: 'POST', body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid, 'Idempotency-Key': key } })
    return { status: response.status, body: await response.json() }
  }

  // A good code in any case: 10% off ₹300 of sweets, never off the ₹50 delivery.
  const key = randomUUID()
  const placed = await post(body({ couponCode: 'test10' }), key)
  assert.equal(placed.status, 201, JSON.stringify(placed.body))
  const first = placed.body.data
  assert.deepEqual([first.subtotalPaise, first.discountPaise, first.deliveryPaise, first.totalPaise, first.coupon],
    [30000, 3000, 5000, 32000, { code: 'TEST10', percentOff: 10 }])
  const stored = await db.commerceOrder.findUniqueOrThrow({ where: { id: first.id } })
  assert.deepEqual([stored.couponCode, stored.couponPercent, stored.discountPaise, stored.totalPaise], ['TEST10', 10, 3000, 32000])
  // The same key replays it, also with the code typed in another case; another code, or none, is a changed order.
  const replay = await post(body({ couponCode: 'Test10' }), key)
  assert.deepEqual([replay.status, replay.body.data.id], [200, first.id])
  assert.deepEqual([(await post(body({ couponCode: 'MAX90' }), key)).body.error.code, (await post(body(), key)).body.error.code],
    ['ORDER_CHANGED', 'ORDER_CHANGED'])
  // The browser never sends a percent or a discount: either one is refused before anything is read.
  for (const extra of [{ couponCode: 'TEST10', percentOff: 90 }, { discountPaise: 30000 }]) {
    assert.equal((await post(body(extra))).status, 400, JSON.stringify(extra))
  }
  // An order without a code keeps the hash it had before coupons existed.
  const plain = (await post(body())).body.data
  assert.deepEqual([plain.discountPaise, plain.coupon, plain.totalPaise], [0, null, 35000])
  assert.equal((await db.commerceOrder.findUniqueOrThrow({ where: { id: plain.id } })).intentHash,
    '5899d16715cd78fb698eff6a0fd7c1d8a14e794b21dc9cab38ae0176daf0d730')

  // Unknown, turned off, deleted, and a discount that would leave under ₹1 of sweets: one answer, and nothing is written.
  await db.coupon.delete({ where: { code: 'GONE10' } })
  const rows = async () => [await db.commerceOrder.count(), await db.commerceOrderLine.count(), await db.commercePayment.count()]
  const before = await rows()
  const refusals = []
  for (const input of [body({ couponCode: 'NOPE10' }), body({ couponCode: 'off10' }), body({ couponCode: 'GONE10' }),
    body({ couponCode: 'MAX90' }, [{ sku: 'KS-79-500g', quantity: 1 }])]) {
    const refused = await post(input, randomUUID(), 'fixture-coupon-b')
    refusals.push([refused.status, refused.body.error])
  }
  assert.deepEqual(refusals, Array(4).fill([409, { code: 'COUPON_INVALID', message: "This coupon code doesn't work for this order." }]))
  assert.deepEqual(await rows(), before)
  // Exactly ₹1 left is allowed: 90% off ₹10.
  const floor = (await post(body({ couponCode: 'MAX90' }, [{ sku: 'KS-79-1kg', quantity: 1 }]))).body.data
  assert.deepEqual([floor.subtotalPaise, floor.discountPaise, floor.totalPaise], [1000, 900, 5100])

  // An admin change still in its transaction holds the coupon row: the order waits for it (FOR SHARE) and uses the saved percent.
  const admin = new pg.Client({ connectionString })
  await admin.connect()
  t.after(() => admin.end())
  await admin.query('BEGIN')
  await admin.query(`UPDATE "Coupon" SET "percentOff" = 25, "version" = "version" + 1 WHERE "code" = 'TEST10'`)
  const waiting = post(body({ couponCode: 'TEST10' }))
  await new Promise(resolve => setTimeout(resolve, 500))
  await admin.query('COMMIT')
  const second = (await waiting).body.data
  assert.deepEqual([second.discountPaise, second.totalPaise, second.coupon], [7500, 27500, { code: 'TEST10', percentOff: 25 }])
  // The first order keeps its own copy after the code changes and after it is deleted.
  await db.coupon.delete({ where: { code: 'TEST10' } })
  const kept = await db.commerceOrder.findUniqueOrThrow({ where: { id: first.id } })
  assert.deepEqual([kept.couponCode, kept.couponPercent, kept.discountPaise, kept.totalPaise], ['TEST10', 10, 3000, 32000])

  // The table refuses a coupon copy that doesn't add up, whatever writes it.
  const refusedBy = async (constraint, sql, values) => assert.rejects(admin.query(sql, values),
    error => error.code === '23514' && error.constraint === constraint, sql)
  const update = set => `UPDATE "CommerceOrder" SET ${set} WHERE "id" = $1`
  await refusedBy('CommerceOrder_coupon_snapshot', update(`"discountPaise" = 100, "totalPaise" = "totalPaise" - 100`), [plain.id])
  await refusedBy('CommerceOrder_coupon_snapshot', update(`"couponCode" = 'TEST10'`), [plain.id])
  await refusedBy('CommerceOrder_coupon_snapshot', update(`"couponPercent" = 10`), [plain.id])
  await refusedBy('CommerceOrder_coupon_snapshot', update(`"couponCode" = 'test10'`), [first.id])
  await refusedBy('CommerceOrder_coupon_snapshot', update(`"discountPaise" = "discountPaise" + 1, "totalPaise" = "totalPaise" - 1`), [first.id])
  await refusedBy('CommerceOrder_valid_totals_v2', update(`"totalPaise" = "totalPaise" + 1`), [first.id])
  const insertCoupon = `INSERT INTO "Coupon" ("code", "percentOff", "updatedAt", "updatedBy") VALUES ($1, $2, now(), 'fixture-admin')`
  await refusedBy('Coupon_code_shape', insertCoupon, ['lower10', 10])
  for (const percent of [0, 91]) await refusedBy('Coupon_percent_range', insertCoupon, ['PCT' + percent, percent])

  // Razorpay is asked for the discounted total, the capture checks pass against it, and a refund never exceeds it.
  const attempt = await fetch(api + '/payments/attempts', { method: 'POST', body: JSON.stringify({ orderId: first.id }),
    headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': 'fixture-coupon-a' } })
  const { data: started } = await attempt.json()
  assert.deepEqual([attempt.status, started.amountPaise], [201, 32000])
  const captured = { id: 'pay_coupon1', order_id: started.providerOrderId, amount: 32000, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
  gatewayPayments.set(captured.id, captured)
  const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: captured } } })
  assert.equal((await fetch(api + '/webhooks/razorpay', { method: 'POST', body: event, headers: { 'Content-Type': 'application/json',
    'X-Razorpay-Event-Id': 'coupon_event_1', 'X-Razorpay-Signature': createHmac('sha256', webhookSecret).update(event).digest('hex') } })).status, 204)
  assert.equal((await db.commerceOrder.findUniqueOrThrow({ where: { id: first.id } })).paymentState, 'PAID')
  const refund = amountPaise => fetch(api + '/admin/refunds', { method: 'POST', body: JSON.stringify({ orderId: first.id, amountPaise,
    reason: 'CUSTOMER_REQUEST' }), headers: { 'Content-Type': 'application/json', 'X-Order-Test-Admin': 'fixture-admin', 'Idempotency-Key': randomUUID() } })
  assert.equal((await refund(32001)).status, 409)
  assert.equal((await refund(32000)).status, 201)
})

// R19 (docs/offer-checkout-spec.md): a published offer is paid through the same order route, priced from its row only.
test('special offers: priced from the offer row, kept as a snapshot, never discounted, and paid without stock (R19)', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  t.after(async () => { await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } }); await db.$disconnect() })
  const day = new Date('2026-11-28T00:00:00Z')
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-offer-a' }, { firebaseUid: 'fixture-offer-b' }] })
  const sweet = await db.product.create({ data: { name: 'Offer fixture sweet', slug: 'offer-fixture-sweet', description: 'Offer checkout',
    category: { create: { name: 'Offer fixture', slug: 'offer-fixture' } },
    stockLeftGrams: 50 * 250, variants: { create: [{ sku: 'KS-81-250g', weightGrams: 250, pricePaise: 10000 }] } },
    include: { variants: true } })
  const variantId = sweet.variants[0].id
  const offer = data => db.specialOffer.create({ data: { kind: 'special', description: 'd', details: 'x', published: true, ...data } })
  const box = await offer({ title: 'Fixture assorted box', basePricePaise: 75000 })
  const discounted = await offer({ title: 'Fixture festival box', basePricePaise: 100000, discountPercent: 10 })
  const archived = await offer({ title: 'Fixture old box', basePricePaise: 50000, archived: true, published: false })
  const draft = await offer({ title: 'Fixture draft box', basePricePaise: 50000, published: false })
  const unpriced = await offer({ kind: 'combo', title: 'Fixture custom combo', basePricePaise: null })
  await db.coupon.create({ data: { code: 'OFFERS10', percentOff: 10, updatedBy: 'fixture-admin' } })
  const now = Date.parse('2026-11-27T05:00:00Z')
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const webhookSecret = randomUUID()
  const gatewayPayments = new Map()
  let attempts = 0
  const provider = async (target, init) => {
    if (target.endsWith('/orders')) return Response.json({ ...JSON.parse(init.body), id: 'order_offer' + ++attempts })
    if (target.endsWith('/payments')) {
      return Response.json({ items: [...gatewayPayments.values()].filter(payment => payment.order_id === target.split('/').at(-2)) })
    }
    return Response.json(gatewayPayments.get(target.split('/').at(-1)))
  }
  const payments = commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret },
    provider, () => now)
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, fixtureCustomer, () => now), payments).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const sku = row => 'OFFER-' + row.id
  const body = (items, extra = {}) => ({ address: { recipient: 'Offer Guest', contact: '+919000000081', street: 'Example Street',
    city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' }, date: '2026-11-28', slotId: 'morning', items, ...extra })
  const post = async (input, key = randomUUID(), uid = 'fixture-offer-a') => {
    const response = await fetch(api + '/orders', { method: 'POST', body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid, 'Idempotency-Key': key } })
    return { status: response.status, body: await response.json() }
  }
  const stock = async () => (await db.product.findUniqueOrThrow({ where: { id: sweet.id } })).stockLeftGrams / 250
  const rows = async () => [await db.commerceOrder.count(), await db.commerceOrderLine.count(), await db.commerceOrderOfferLine.count()]

  // Offer only: the price comes from the row (₹750 × 2), the delivery from the zone; nothing touches the sweets' stock.
  const key = randomUUID()
  const alone = await post(body([{ sku: sku(box), quantity: 2 }]), key)
  assert.equal(alone.status, 201, JSON.stringify(alone.body))
  const first = alone.body.data
  assert.deepEqual([first.subtotalPaise, first.discountPaise, first.deliveryPaise, first.totalPaise, first.coupon],
    [150000, 0, 5000, 155000, null])
  assert.deepEqual(first.items, [{ sku: sku(box), productName: 'Fixture assorted box', weightGrams: null, quantity: 2,
    unitPricePaise: 75000, lineTotalPaise: 150000 }])
  const stored = await db.commerceOrder.findUniqueOrThrow({ where: { id: first.id }, include: { lines: true, offerLines: true } })
  assert.deepEqual([stored.offerPaise, stored.lines.length], [150000, 0])
  assert.deepEqual(stored.offerLines.map(({ offerId, title, quantity, unitPricePaise, lineTotalPaise }) =>
    [offerId, title, quantity, unitPricePaise, lineTotalPaise]), [[box.id, 'Fixture assorted box', 2, 75000, 150000]])
  assert.equal(await stock(), 50)
  // The same key replays it; another quantity under that key is a changed order.
  assert.deepEqual([(await post(body([{ sku: sku(box), quantity: 2 }]), key)).status], [200])
  assert.equal((await post(body([{ sku: sku(box), quantity: 3 }]), key)).body.error.code, 'ORDER_CHANGED')

  // With sweets and a coupon: 10% off the ₹300 of sweets only, never off the ₹900 box (₹1,000 less 10%) or the delivery.
  const mixed = await post(body([{ sku: 'KS-81-250g', quantity: 3 }, { sku: sku(discounted), quantity: 1 }], { couponCode: 'offers10' }))
  assert.equal(mixed.status, 201, JSON.stringify(mixed.body))
  const second = mixed.body.data
  assert.deepEqual([second.subtotalPaise, second.discountPaise, second.deliveryPaise, second.totalPaise, second.coupon],
    [120000, 3000, 5000, 122000, { code: 'OFFERS10', percentOff: 10 }])
  assert.deepEqual(second.items.map(item => [item.sku, item.weightGrams, item.unitPricePaise, item.lineTotalPaise]),
    [['KS-81-250g', 250, 10000, 30000], [sku(discounted), null, 90000, 90000]])
  assert.equal((await db.commerceOrder.findUniqueOrThrow({ where: { id: second.id } })).offerPaise, 90000)

  // The browser never sends a price, title or total; a quantity past 10 boxes, a repeated offer or a zero id is not an order.
  const before = await rows()
  const bad = [
    body([{ sku: sku(box), quantity: 1, unitPricePaise: 1 }]), body([{ sku: sku(box), quantity: 1, title: 'Free' }]),
    body([{ sku: sku(box), quantity: 1 }], { totalPaise: 100 }), body([{ sku: sku(box), quantity: 11 }]),
    body([{ sku: sku(box), quantity: 1 }, { sku: sku(box), quantity: 2 }]), body([{ sku: 'OFFER-0', quantity: 1 }]),
    body([{ sku: 'OFFER-12345678901', quantity: 1 }]),
  ]
  for (const input of bad) assert.equal((await post(input)).status, 400, JSON.stringify(input.items))
  // Archived, unpublished, unpriced, unknown and past int4 (audit O-1): one answer, alone or beside sweets, and nothing is written.
  const refusals = []
  for (const items of [[{ sku: sku(archived), quantity: 1 }], [{ sku: sku(draft), quantity: 1 }], [{ sku: sku(unpriced), quantity: 1 }],
    [{ sku: 'OFFER-99999999', quantity: 1 }], [{ sku: 'OFFER-9999999999', quantity: 1 }],
    [{ sku: 'KS-81-250g', quantity: 1 }, { sku: sku(archived), quantity: 1 }]]) {
    const refused = await post(body(items), randomUUID(), 'fixture-offer-b')
    refusals.push([refused.status, refused.body.error])
  }
  assert.deepEqual(refusals, Array(6).fill([409, { code: 'OFFER_UNAVAILABLE',
    message: 'This offer is no longer available. Please remove it from your bag.' }]))
  // A coupon with only offer boxes has nothing to take its percent from.
  const couponOnly = await post(body([{ sku: sku(box), quantity: 1 }], { couponCode: 'OFFERS10' }), randomUUID(), 'fixture-offer-b')
  assert.deepEqual([couponOnly.status, couponOnly.body.error.code], [409, 'COUPON_INVALID'])
  assert.deepEqual(await rows(), before)
  assert.equal(await stock(), 50)

  // An admin edit still in its transaction holds the offer row: the order waits (FOR SHARE) and uses the saved price.
  const admin = new pg.Client({ connectionString })
  await admin.connect()
  t.after(() => admin.end())
  await admin.query('BEGIN')
  await admin.query(`UPDATE "SpecialOffer" SET "basePricePaise" = 70000 WHERE "id" = $1`, [box.id])
  const waiting = post(body([{ sku: sku(box), quantity: 1 }]))
  await new Promise(resolve => setTimeout(resolve, 500))
  await admin.query('COMMIT')
  const third = (await waiting).body.data
  assert.deepEqual([third.subtotalPaise, third.items[0].unitPricePaise, third.totalPaise], [70000, 70000, 75000])
  // Archiving the offer later never changes a placed order.
  await db.specialOffer.update({ where: { id: box.id }, data: { archived: true, published: false } })
  const kept = await db.commerceOrder.findUniqueOrThrow({ where: { id: first.id }, include: { offerLines: true } })
  assert.deepEqual([kept.totalPaise, kept.offerPaise, kept.offerLines[0].unitPricePaise], [155000, 150000, 75000])

  // The table refuses an offer part that doesn't add up, whatever writes it.
  const refusedBy = async (constraint, sql, values) => assert.rejects(admin.query(sql, values),
    error => error.code === '23514' && error.constraint === constraint, sql)
  await refusedBy('CommerceOrder_offer_part', `UPDATE "CommerceOrder" SET "offerPaise" = "subtotalPaise" + 1 WHERE "id" = $1`, [first.id])
  await refusedBy('CommerceOrder_offer_part', `UPDATE "CommerceOrder" SET "offerPaise" = -1 WHERE "id" = $1`, [first.id])
  // The coupon copy is 10% of the sweets (₹300), never of the whole ₹1,200 subtotal.
  await refusedBy('CommerceOrder_coupon_snapshot', `UPDATE "CommerceOrder" SET "discountPaise" = 12000, "totalPaise" = 113000 WHERE "id" = $1`, [second.id])
  await refusedBy('CommerceOrderOfferLine_amounts', `UPDATE "CommerceOrderOfferLine" SET "lineTotalPaise" = 1 WHERE "orderId" = $1`, [first.id])
  await refusedBy('CommerceOrderOfferLine_quantity_range', `UPDATE "CommerceOrderOfferLine" SET "quantity" = 11, "lineTotalPaise" = 825000 WHERE "orderId" = $1`, [first.id])

  // Paying: Razorpay is asked for the server total; an offer-only capture is PAID with no stock change (it used to go to
  // review), and a mixed capture takes the sweets' units once.
  const pay = async (order, n) => {
    const attempt = await fetch(api + '/payments/attempts', { method: 'POST', body: JSON.stringify({ orderId: order.id }),
      headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': 'fixture-offer-a' } })
    const { data: started } = await attempt.json()
    assert.deepEqual([attempt.status, started.amountPaise], [201, order.totalPaise])
    const captured = { id: 'pay_offer' + n, order_id: started.providerOrderId, amount: order.totalPaise, currency: 'INR', status: 'captured',
      created_at: Math.floor(now / 1000) }
    gatewayPayments.set(captured.id, captured)
    const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: captured } } })
    assert.equal((await fetch(api + '/webhooks/razorpay', { method: 'POST', body: event, headers: { 'Content-Type': 'application/json',
      'X-Razorpay-Event-Id': 'offer_event_' + n, 'X-Razorpay-Signature': createHmac('sha256', webhookSecret).update(event).digest('hex') } })).status, 204)
    return db.commerceOrder.findUniqueOrThrow({ where: { id: order.id }, include: { payment: true } })
  }
  const paidAlone = await pay(first, 1)
  assert.deepEqual([paidAlone.paymentState, paidAlone.payment.state, paidAlone.payment.reviewReason], ['PAID', 'CAPTURED', null])
  assert.equal(await stock(), 50)
  const paidMixed = await pay(second, 2)
  assert.deepEqual([paidMixed.paymentState, paidMixed.payment.state], ['PAID', 'CAPTURED'])
  assert.equal(await stock(), 47)
  // The buyer's order list reads the snapshot, after the offer was archived.
  const listed = await (await fetch(api + '/orders/' + first.id, { headers: { 'X-Order-Test-Actor': 'fixture-offer-a' } })).json()
  assert.deepEqual([listed.data.status, listed.data.items[0].productName, listed.data.items[0].lineTotalPaise], ['PAID', 'Fixture assorted box', 150000])
})

// Every order the admin list shows, page by page, for one query.
async function adminOrders(adminApi, query = {}) {
  const rows = []
  let cursor
  do {
    const response = await fetch(adminApi + '/orders?' + new URLSearchParams({ ...query, ...(cursor && { cursor }) }),
      { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })
    assert.equal(response.status, 200)
    const body = await response.json()
    rows.push(...body.data)
    cursor = body.nextCursor
  } while (cursor)
  return rows
}

// The stage filter runs in the database: for every stage, it lists exactly the orders whose read names that stage.
async function stageFilterAgrees(adminApi) {
  const all = await adminOrders(adminApi)
  const byStage = {}
  for (const stage of ['delivered', 'sent', 'confirmed', 'review', 'processing', 'cancelled', 'timed_out', 'awaiting_quote', 'pending']) {
    byStage[stage] = (await adminOrders(adminApi, { stage })).map(order => order.reference).sort()
    assert.deepEqual(byStage[stage], all.filter(order => order.stage === stage).map(order => order.reference).sort(), stage)
  }
  assert.equal(Object.values(byStage).flat().length, all.length)
  return byStage
}

test('order stages: payment failures, the processing marker, DB-only reads and the admin stage filter (order-status spec)', async t => {
  // The Razorpay order that gets no answer.
  let silent
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  t.after(async () => { await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } }); await db.$disconnect() })
  const day = new Date('2026-12-02T00:00:00Z')
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-stage-a', name: 'Stage Fixture', email: 'stage.fixture@example.test' },
    { firebaseUid: 'fixture-stage-b' }] })
  await db.product.create({ data: { name: 'Stage fixture sweet', slug: 'stage-fixture-sweet', description: 'Order stages',
    category: { create: { name: 'Stage fixture', slug: 'stage-fixture' } },
    variants: { create: [{ sku: 'KS-91-250g', weightGrams: 250, pricePaise: 10000, inventory: { create: { dispatchDate: day, stock: 50 } } }] } } })
  let now = Date.parse('2026-12-01T05:00:00Z')
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const fixtureAdmin = (req, res, next) => {
    if (req.get('X-Order-Test-Admin') !== 'fixture-admin') return res.sendStatus(403)
    res.locals.adminUid = 'fixture-admin'
    next()
  }
  const keySecret = randomUUID()
  const webhookSecret = randomUUID()
  const gatewayPayments = new Map()
  let providerCalls = 0
  let created = 0
  const provider = async (target, init) => {
    providerCalls++
    if (silent && target.includes(silent)) return new Promise(() => {})
    if (target.endsWith('/orders')) return Response.json({ ...JSON.parse(init.body), id: 'order_stage' + ++created })
    if (target.endsWith('/payments')) {
      return Response.json({ items: [...gatewayPayments.values()].filter(payment => payment.order_id === target.split('/').at(-2)) })
    }
    return Response.json(gatewayPayments.get(target.split('/').at(-1)))
  }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, fixtureCustomer, () => now),
    commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret, webhookSecret }, provider, () => now))
    .listen(0, '127.0.0.1')
  const { default: express } = await import('express')
  const adminServer = express().use('/api/v1/admin', postgresAdminRoutes(db, catalog.specialOffers(), fixtureAdmin,
    undefined, undefined, undefined, undefined, () => now)).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await new Promise(resolve => adminServer.close(resolve))
    catalog.close()
  })
  await Promise.all([once(server, 'listening'), once(adminServer, 'listening')])
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const adminApi = 'http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin'
  const as = uid => ({ 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid })
  const place = async () => {
    const response = await fetch(api + '/orders', { method: 'POST', headers: { ...as('fixture-stage-a'), 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ address: { recipient: 'Stage Guest', contact: '+919000000091', street: 'Example Street', city: 'Ambur',
        state: 'Tamil Nadu', pincode: '635802' }, date: '2026-12-02', slotId: 'morning', items: [{ sku: 'KS-91-250g', quantity: 1 }] }) })
    assert.equal(response.status, 201)
    return (await response.json()).data
  }
  const attempt = async order => {
    const response = await fetch(api + '/payments/attempts', { method: 'POST', headers: as('fixture-stage-a'), body: JSON.stringify({ orderId: order.id }) })
    assert.equal(response.status, 201)
    return (await response.json()).data.providerOrderId
  }
  const hook = (body, eventId, secret = webhookSecret) => fetch(api + '/webhooks/razorpay', { method: 'POST', body, headers: {
    'Content-Type': 'application/json', 'X-Razorpay-Event-Id': eventId,
    ...(secret && { 'X-Razorpay-Signature': createHmac('sha256', secret).update(body).digest('hex') }) } })
  const read = async (order, uid = 'fixture-stage-a') => {
    const response = await fetch(api + '/orders/' + order.id, { headers: as(uid) })
    return response.status === 200 ? (await response.json()).data : response.status
  }
  const paymentRow = order => db.commercePayment.findUniqueOrThrow({ where: { orderId: order.id } })
  // A failed payment as Razorpay sends it: method, VPA, contact and bank text that must not be kept.
  const failure = (orderId, n, reason) => JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: {
    id: 'pay_stagefail' + n, order_id: orderId, amount: 15000, currency: 'INR', status: 'failed', method: 'upi', vpa: 'fixture.vpa@upi',
    email: 'stage.fixture@example.test', contact: '+919000000092', error_code: 'BAD_REQUEST_ERROR',
    error_description: 'Fixture bank said no', error_source: 'customer', error_step: 'payment_authorization', error_reason: reason,
    created_at: Math.floor(now / 1000) } } } })

  // M1: payment.failed is signed, deduplicated, marks only its own order and keeps only a code from the list.
  const failing = await place()
  const failingProvider = await attempt(failing)
  const failed = failure(failingProvider, 1, 'insufficient_funds')
  assert.equal((await hook(failed, 'stage_fail_1', null)).status, 400)
  assert.equal((await hook(failed, 'stage_fail_1', randomUUID())).status, 400)
  assert.deepEqual([(await paymentRow(failing)).failedAt, await db.commercePaymentEvent.count({ where: { eventId: 'stage_fail_1' } })], [null, 0])
  assert.equal((await hook(failed, 'stage_fail_1')).status, 204)
  const marked = await paymentRow(failing)
  assert.deepEqual([marked.failureCode, marked.failedAt.getTime(), marked.state, marked.reportedAt], ['insufficient_funds', now, 'PENDING', null])
  now += 60_000
  assert.equal((await hook(failed, 'stage_fail_1')).status, 204)
  assert.equal((await paymentRow(failing)).failedAt.getTime(), marked.failedAt.getTime())
  assert.equal(await db.commercePaymentEvent.count({ where: { eventId: 'stage_fail_1' } }), 1)
  assert.equal((await hook(failure(failingProvider, 1, 'card_declined'), 'stage_fail_1')).status, 409)
  assert.equal((await paymentRow(failing)).failureCode, 'insufficient_funds')
  assert.equal((await hook(failure(failingProvider, 2, 'a reason nobody listed'), 'stage_fail_2')).status, 204)
  assert.equal((await paymentRow(failing)).failureCode, 'other')
  const events = await db.commercePaymentEvent.count()
  assert.equal((await hook(failure('order_stageUnknown1', 3, 'card_declined'), 'stage_fail_3')).status, 204)
  assert.equal(await db.commercePaymentEvent.count(), events)
  const kept = JSON.stringify([await db.commerceOrder.findUniqueOrThrow({ where: { id: failing.id }, include: { payment: true, captures: true } }),
    await db.commercePaymentEvent.findMany({ where: { paymentId: failing.id } })])
  for (const text of ['Fixture bank', 'fixture.vpa', '+919000000092', 'pay_stagefail', 'BAD_REQUEST', 'upi"']) assert.ok(!kept.includes(text), text)
  const unpaid = await db.commerceOrder.findUniqueOrThrow({ where: { id: failing.id } })
  assert.deepEqual([unpaid.paymentState, unpaid.heldUntil.toISOString(), unpaid.quoteState], ['UNPAID', failing.heldUntil, null])
  const failedView = await read(failing)
  assert.deepEqual([failedView.status, failedView.stage, failedView.lastPayment], ['AWAITING_PAYMENT', 'pending', 'failed'])
  assert.ok(!JSON.stringify(failedView).includes('insufficient') && !('failureCode' in failedView))
  // Another customer's order is not found; the stage never shows it.
  assert.equal(await read(failing, 'fixture-stage-b'), 404)
  // O-1: pressing Pay again is a new try on the same Razorpay order, so the earlier failure no longer shows; a later one does.
  const retry = await fetch(api + '/payments/attempts', { method: 'POST', headers: as('fixture-stage-a'), body: JSON.stringify({ orderId: failing.id }) })
  assert.deepEqual([retry.status, (await retry.json()).data.providerOrderId], [200, failingProvider])
  assert.deepEqual([(await paymentRow(failing)).failedAt, (await paymentRow(failing)).failureCode], [null, null])
  const retriedView = await read(failing)
  assert.deepEqual([retriedView.stage, retriedView.lastPayment], ['pending', null])
  assert.equal((await hook(failure(failingProvider, 5, 'card_declined'), 'stage_fail_retry')).status, 204)
  assert.deepEqual([(await read(failing)).lastPayment, (await paymentRow(failing)).failureCode], ['failed', 'declined'])
  // The payment check records a failure that no message told us, but never one from before "Pay" was pressed again.
  const checker = createCommercePaymentService(db, { keyId: 'rzp_test_checker', keySecret }, provider, () => now)
  const seen = async () => { const { failedAt, failureCode } = await paymentRow(failing); return [failedAt?.getTime() ?? null, failureCode] }
  const tried = (n, status, createdAt, reason = 'card_declined') => gatewayPayments.set('pay_stagetry' + n, { id: 'pay_stagetry' + n, order_id: failingProvider,
    amount: 15000, currency: 'INR', status, created_at: Math.floor(createdAt / 1000), ...(status === 'failed' && { error_code: 'BAD_REQUEST_ERROR', error_reason: reason }) })
  tried(1, 'failed', now)
  now += 60_000
  await fetch(api + '/payments/attempts', { method: 'POST', headers: as('fixture-stage-a'), body: JSON.stringify({ orderId: failing.id }) })
  assert.equal(await checker.reconcile(failingProvider), 'pending')
  const lateMessage = JSON.parse(failure(failingProvider, 6, 'card_declined'))
  lateMessage.payload.payment.entity.created_at -= 60
  assert.equal((await hook(JSON.stringify(lateMessage), 'stage_fail_late')).status, 204)
  assert.deepEqual(await seen(), [null, null])
  // The newest try counts: one that is still open or has the money is no failure.
  for (const status of ['created', 'authorized']) {
    tried(2, status, now)
    await checker.reconcile(failingProvider)
    assert.deepEqual(await seen(), [null, null], status)
  }
  tried(2, 'failed', now, 'insufficient_funds')
  await checker.reconcile(failingProvider)
  const found = now
  now += 60_000
  await checker.reconcile(failingProvider)
  assert.deepEqual(await seen(), [found, 'insufficient_funds'])
  // Right before the "payment failed" email: money, whenever it was tried, or a later open try stops it. An old bank page doesn't.
  const before = () => checker.stillFailed(failing.id)
  assert.equal(await before(), 'failed')
  for (const [status, at, answer] of [['captured', found, 'no'], ['authorized', found, 'no'], ['refunded', found, 'no'], ['created', found, 'failed'], ['created', now, 'no'], ['failed', found, 'failed']]) {
    tried(3, status, at)
    assert.equal(await before(), answer, status)
  }
  // Two failed tries, the second after the first check: it is the failure we know now, whoever asks first.
  tried(3, 'failed', now)
  now += 60_000
  assert.equal(await before(), 'later')
  assert.deepEqual([await seen(), await before()], [[now, 'declined'], 'failed'])
  tried(4, 'failed', now + 1000, 'insufficient_funds')
  now += 60_000
  await checker.reconcile(failingProvider)
  assert.deepEqual([await seen(), await before()], [[now, 'insufficient_funds'], 'failed'])
  // "Pay" pressed while Razorpay answers.
  const pressedMeanwhile = createCommercePaymentService(db, { keyId: 'rzp_test_checker', keySecret }, async (...args) => {
    await db.commercePayment.update({ where: { orderId: failing.id }, data: { failedAt: null } })
    return provider(...args)
  }, () => now)
  assert.equal(await pressedMeanwhile.stillFailed(failing.id), 'later')
  // No try at all at Razorpay: nothing failed there.
  await db.commercePayment.update({ where: { orderId: failing.id }, data: { failedAt: new Date(now) } })
  const theirs = [...gatewayPayments].filter(([, item]) => item.order_id === failingProvider)
  for (const [id] of theirs) gatewayPayments.delete(id)
  assert.equal(await before(), 'no')
  for (const [id, item] of theirs) gatewayPayments.set(id, item)
  await assert.rejects(createCommercePaymentService(db, { keyId: 'rzp_test_checker', keySecret }, async () => new Response(null, { status: 503 }), () => now).reconcile(failingProvider))

  // M4: "processing" only from a verified signature on this order's own Razorpay order.
  const verifying = await place()
  const verifyingProvider = await attempt(verifying)
  const authorized = { id: 'pay_stageauth1', order_id: verifyingProvider, amount: verifying.totalPaise, currency: 'INR', status: 'authorized',
    created_at: Math.floor(now / 1000) }
  gatewayPayments.set(authorized.id, authorized)
  const verify = (signature, orderId = verifyingProvider) => fetch(api + '/payments/verify', { method: 'POST', headers: as('fixture-stage-a'),
    body: JSON.stringify({ orderId: verifying.id, razorpay_order_id: orderId, razorpay_payment_id: authorized.id, razorpay_signature: signature }) })
  const sign = (secret, orderId) => createHmac('sha256', secret).update(orderId + '|' + authorized.id).digest('hex')
  assert.equal((await verify(sign(randomUUID(), verifyingProvider))).status, 400)
  assert.equal((await verify(sign(keySecret, failingProvider), failingProvider)).status, 400)
  assert.equal((await paymentRow(verifying)).reportedAt, null)
  assert.equal((await read(verifying)).stage, 'pending')
  assert.equal((await verify(sign(keySecret, verifyingProvider))).status, 200)
  assert.equal((await paymentRow(verifying)).reportedAt.getTime(), now)
  assert.deepEqual([(await read(verifying)).stage, (await paymentRow(verifying)).state], ['processing', 'PENDING'])

  // A signed capture webhook marks too, even before Razorpay confirms it; an unsigned one marks nothing.
  const hooked = await place()
  const hookedProvider = await attempt(hooked)
  const capture = { id: 'pay_stagehook1', order_id: hookedProvider, amount: hooked.totalPaise, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
  gatewayPayments.set(capture.id, { ...capture, status: 'authorized' })
  const captured = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: capture } } })
  assert.equal((await hook(captured, 'stage_hook_1', randomUUID())).status, 400)
  assert.equal((await paymentRow(hooked)).reportedAt, null)
  assert.equal((await hook(captured, 'stage_hook_1')).status, 503)
  assert.equal((await read(hooked)).stage, 'processing')
  gatewayPayments.set(capture.id, capture)
  assert.equal((await hook(captured, 'stage_hook_1')).status, 204)
  assert.deepEqual([(await read(hooked)).stage, (await read(hooked)).lastPayment], ['confirmed', null])
  // A failure for a paid order changes nothing that matters: still PAID and confirmed.
  assert.equal((await hook(failure(hookedProvider, 4, 'card_declined'), 'stage_fail_4')).status, 204)
  const stillPaid = await db.commerceOrder.findUniqueOrThrow({ where: { id: hooked.id }, include: { payment: true } })
  assert.deepEqual([stillPaid.paymentState, stillPaid.payment.state, (await read(hooked)).stage], ['PAID', 'CAPTURED', 'confirmed'])

  // Review (a wrong amount) and sent (dispatched), then the hold runs out for the first order.
  const reviewed = await place()
  const reviewedProvider = await attempt(reviewed)
  const short = { id: 'pay_stagereview1', order_id: reviewedProvider, amount: reviewed.totalPaise - 100, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
  gatewayPayments.set(short.id, short)
  assert.equal((await hook(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: short } } }), 'stage_review_1')).status, 204)
  assert.deepEqual([(await read(reviewed)).stage, (await read(reviewed)).afterClose], ['review', false])
  const sent = await place()
  const sentProvider = await attempt(sent)
  const sentPayment = { id: 'pay_stagesent1', order_id: sentProvider, amount: sent.totalPaise, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
  gatewayPayments.set(sentPayment.id, sentPayment)
  assert.equal((await hook(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: sentPayment } } }), 'stage_sent_1')).status, 204)
  await db.commerceOrder.update({ where: { id: sent.id }, data: { dispatchedAt: new Date(now) } })
  now += 16 * 60_000
  const pending = await place()
  assert.deepEqual(await Promise.all([failing, verifying, hooked, reviewed, sent, pending].map(async order => (await read(order)).stage)),
    ['timed_out', 'processing', 'confirmed', 'review', 'sent', 'pending'])

  // M3: status reads come from the database only.
  const calls = providerCalls
  await read(verifying)
  await fetch(api + '/orders', { headers: as('fixture-stage-a') })
  assert.equal((await fetch(api + '/payments/attempts/' + verifying.id + '/status', { headers: as('fixture-stage-a') })).status, 200)
  await adminOrders(adminApi, { stage: 'processing' })
  assert.equal(providerCalls, calls)

  // M6: the admin filter is a server-side enum; admin reads carry the account and are never cached; others are refused.
  const byStage = await stageFilterAgrees(adminApi)
  for (const [order, stage] of [[failing, 'timed_out'], [verifying, 'processing'], [hooked, 'confirmed'], [reviewed, 'review'],
    [sent, 'sent'], [pending, 'pending']]) {
    assert.ok(byStage[stage].includes(order.id), stage)
  }
  const adminRead = async query => fetch(adminApi + '/orders?' + query, { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })
  for (const bad of ['stage=PAID', 'stage=Confirmed', 'stage=', 'stage=pending&stage=sent', 'stage=other']) {
    const refused = await adminRead(bad)
    assert.deepEqual([refused.status, (await refused.json()).error.code], [400, 'INVALID_QUERY'], bad)
  }
  assert.deepEqual((await (await adminRead('stage=confirmed&state=UNPAID')).json()).data, [])
  const listed = await adminRead('stage=sent')
  assert.match(listed.headers.get('cache-control'), /no-store/)
  const sentRow = (await listed.json()).data.find(order => order.reference === sent.id)
  assert.deepEqual([sentRow.account, sentRow.sentAt !== null, sentRow.paidAt !== null, sentRow.cancel],
    [{ uid: 'fixture-stage-a', name: 'Stage Fixture', email: 'stage.fixture@example.test' }, true, true, null])
  assert.equal((await fetch(adminApi + '/orders?stage=sent')).status, 403)

  // The customer's page asks once after Razorpay's window: a failure or a late success shows at once.
  const check = async (body, uid = 'fixture-stage-a') => {
    const before = providerCalls
    const response = await fetch(api + '/payments/check', { method: 'POST', headers: as(uid), body: JSON.stringify(body) })
    return { status: response.status, body: await response.json(), asked: providerCalls - before }
  }
  const status = async order => (await fetch(api + '/payments/attempts/' + order.id + '/status', { headers: as('fixture-stage-a') })).json()
  const checked = await place(), checkedProvider = await attempt(checked)
  now += 5_000
  const tryOf = { id: 'pay_stagecheck1', order_id: checkedProvider, amount: checked.totalPaise, currency: 'INR', created_at: Math.floor(now / 1000) }
  gatewayPayments.set(tryOf.id, { ...tryOf, status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_reason: 'card_declined' })
  for (const [body, uid, code] of [[{ orderId: checked.id }, 'fixture-stage-b', 404], [{ orderId: randomUUID() }, 'fixture-stage-a', 404],
    [{ orderId: checked.id, status: 'PAID' }, 'fixture-stage-a', 400], [{ orderId: 'x' }, 'fixture-stage-a', 400], [{}, 'fixture-stage-a', 400]]) {
    const refused = await check(body, uid)
    assert.deepEqual([refused.status, refused.asked], [code, 0])
  }
  assert.equal((await read(checked)).lastPayment, null)
  const first = await check({ orderId: checked.id })
  assert.deepEqual([first.status, first.asked, first.body, (await read(checked)).lastPayment], [200, 1, await status(checked), 'failed'])
  assert.deepEqual(Object.keys(first.body.data).sort(), ['amountPaise', 'currency', 'keyId', 'orderId', 'providerOrderId', 'status', 'whatsappOptIn'])
  // Within 10 seconds Razorpay isn't asked again; another order still is. Then a late success confirms the order.
  gatewayPayments.set(tryOf.id, { ...tryOf, status: 'captured' })
  const other = await place()
  await attempt(other)
  now += 9_999
  assert.deepEqual([(await check({ orderId: checked.id })).asked, (await check({ orderId: other.id })).asked, (await read(checked)).stage], [0, 1, 'pending'])
  now += 1
  const late = await check({ orderId: checked.id })
  assert.deepEqual([late.status, late.asked > 0, late.body.data.status, (await read(checked)).stage], [200, true, 'PAID', 'confirmed'])
  now += 10_000
  assert.deepEqual([(await check({ orderId: checked.id })).asked, (await check({ orderId: pending.id })).asked], [0, 0])
  // Neither money nor a failure yet: asked again after 3 seconds.
  const open = []
  for (const wait of [0, 2_999, 1, 3_000]) {
    now += wait
    open.push((await check({ orderId: other.id })).asked)
  }
  assert.deepEqual(open, [1, 0, 1, 1])
  now += 3_000
  // Razorpay is silent: the answer comes after 3 seconds with the state we have.
  silent = (await status(other)).data.providerOrderId
  const started = Date.now()
  const quiet = await check({ orderId: other.id })
  assert.deepEqual([quiet.status, quiet.asked, quiet.body.data.status], [200, 1, 'PENDING'])
  assert.ok(Date.now() - started >= 2_900 && Date.now() - started < 8_000)
  now += 3_000
  assert.equal((await check({ orderId: other.id })).asked, 0)
})

test('the customer cancel (S2): own pending direct orders only, stock back at once, a repeat is a read, later money goes to review', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  t.after(async () => { await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } }); await db.$disconnect() })
  const day = new Date('2026-12-02T00:00:00Z')
  await db.customer.createMany({ data: [{ firebaseUid: 'fixture-cancel-a' }, { firebaseUid: 'fixture-cancel-b' }] })
  await db.product.create({ data: { name: 'Cancel fixture sweet', slug: 'cancel-fixture-sweet', description: 'Customer cancel',
    category: { create: { name: 'Cancel fixture', slug: 'cancel-fixture' } },
    stockLeftGrams: 250, variants: { create: [{ sku: 'KS-92-250g', weightGrams: 250, pricePaise: 10000 },
      { sku: 'KS-92-500g', weightGrams: 500, pricePaise: 20000 }] } } })
  let now = Date.parse('2026-12-01T06:00:00Z')
  const minute = 60_000
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const keySecret = randomUUID()
  const gatewayPayments = new Map()
  let providerCalls = 0
  let created = 0
  const provider = async (target, init) => {
    providerCalls++
    if (target.endsWith('/orders')) return Response.json({ ...JSON.parse(init.body), id: 'order_cancel' + ++created })
    if (target.endsWith('/payments')) {
      return Response.json({ items: [...gatewayPayments.values()].filter(payment => payment.order_id === target.split('/').at(-2)) })
    }
    return Response.json(gatewayPayments.get(target.split('/').at(-1)))
  }
  const credentials = { keyId: 'rzp_test_fixture', keySecret, webhookSecret: randomUUID() }
  const service = createCommercePaymentService(db, credentials, provider, () => now)
  const catalog = catalogDatabase(':memory:')
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, fixtureCustomer, () => now), commercePaymentRoutes(db, fixtureCustomer, credentials, provider, () => now))
    .listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const as = uid => ({ 'Content-Type': 'application/json', 'X-Order-Test-Actor': 'fixture-cancel-' + uid })
  const send = async (path, uid, body, headers = {}) => {
    const response = await fetch(api + path, { method: 'POST', headers: { ...as(uid), ...headers }, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const place = (uid, sku = 'KS-92-500g') => send('/orders', uid, { address: { recipient: 'Cancel Guest', contact: '+919000000094',
    street: 'Example Street', city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' }, date: '2026-12-02', slotId: 'morning',
    items: [{ sku, quantity: 1 }] }, { 'Idempotency-Key': randomUUID() })
  const placed = async (uid, sku) => {
    const response = await place(uid, sku)
    assert.equal(response.status, 201, JSON.stringify(response.body))
    return response.body.data
  }
  const attempt = async order => {
    const response = await send('/payments/attempts', 'a', { orderId: order.id })
    assert.equal(response.status, 201)
    return response.body.data.providerOrderId
  }
  const cancel = (order, uid = 'a') => send('/orders/' + order.id + '/cancel', uid)
  const refused = async order => assert.deepEqual(await cancel(order).then(answer => [answer.status, answer.body.error?.code]),
    [409, 'ORDER_NOT_CANCELLABLE'])
  const read = async order => (await (await fetch(api + '/orders/' + order.id, { headers: as('a') })).json()).data
  const row = order => db.commerceOrder.findUniqueOrThrow({ where: { id: order.id }, include: { payment: true } })
  const captured = (orderId, n, order) => gatewayPayments.set('pay_cancel' + n, { id: 'pay_cancel' + n, order_id: orderId,
    amount: order.totalPaise, currency: 'INR', status: 'captured', created_at: Math.floor(now / 1000) })

  // The last unit: held by the first order, back for another buyer the moment it is cancelled.
  const first = await placed('a', 'KS-92-250g')
  assert.equal((await place('b', 'KS-92-250g')).status, 409)
  assert.equal((await send('/orders/not-an-order/cancel', 'a')).status, 400)
  assert.equal((await cancel(first, 'b')).status, 404)
  now += minute
  const done = await cancel(first)
  assert.deepEqual([done.status, done.body.data], [200, { orderId: first.id, status: 'CANCELLED', stage: 'cancelled' }])
  assert.equal((await place('b', 'KS-92-250g')).status, 201)
  // The rest of this test needs no limit.
  await db.product.updateMany({ where: { variants: { some: { sku: 'KS-92-250g' } } }, data: { stockLeftGrams: null } })
  const ended = await row(first)
  assert.deepEqual([ended.cancelReason, ended.cancelledAt.getTime(), ended.heldUntil.getTime()], ['customer', now, now])
  // R1: a repeat answers the same 200 and touches nothing: no write, no Razorpay call.
  const seen = [JSON.stringify(ended), providerCalls]
  assert.deepEqual(await cancel(first), done)
  assert.deepEqual([JSON.stringify(await row(first)), providerCalls], seen)
  const view = await read(first)
  assert.deepEqual([view.stage, view.cancelledAt, view.status], ['cancelled', ended.cancelledAt.toISOString(), 'HOLD_EXPIRED'])
  assert.deepEqual(await send('/payments/attempts', 'a', { orderId: first.id }).then(answer => [answer.status, answer.body.error.code]),
    [409, 'ORDER_CANCELLED'])

  // Only a pending order: not one that timed out, is being paid (a verified signature), or is paid.
  const lapsed = await placed('a')
  const verifying = await placed('a')
  const verifyingProvider = await attempt(verifying)
  gatewayPayments.set('pay_cancelauth1', { id: 'pay_cancelauth1', order_id: verifyingProvider, amount: verifying.totalPaise, currency: 'INR',
    status: 'authorized', created_at: Math.floor(now / 1000) })
  assert.equal((await send('/payments/verify', 'a', { orderId: verifying.id, razorpay_order_id: verifyingProvider,
    razorpay_payment_id: 'pay_cancelauth1',
    razorpay_signature: createHmac('sha256', keySecret).update(verifyingProvider + '|pay_cancelauth1').digest('hex') })).status, 200)
  await refused(verifying)
  const paid = await placed('a')
  const paidProvider = await attempt(paid)
  captured(paidProvider, 1, paid)
  assert.equal(await service.reconcile(paidProvider), 'paid')
  await refused(paid)
  now += 16 * minute
  await refused(lapsed)

  // M2: the buyer cancelled, then a payment started before the cancel is captured: review, never confirmed.
  const late = await placed('a')
  const lateProvider = await attempt(late)
  captured(lateProvider, 2, late)
  now += minute
  assert.equal((await cancel(late)).status, 200)
  assert.equal(await service.reconcile(lateProvider), 'review')
  const reviewed = await row(late)
  assert.deepEqual([reviewed.paymentState, reviewed.payment.reviewReason], ['PAYMENT_REVIEW', 'CANCELLED'])
  assert.deepEqual([(await read(late)).stage, (await read(late)).afterClose], ['review', true])
  await refused(late)

  // M2 races on the order's row lock, both ways: whichever takes the lock first decides.
  const locker = new pg.Client({ connectionString })
  await locker.connect()
  t.after(() => locker.end())
  const pause = () => new Promise(resolve => setTimeout(resolve, 300))
  async function race(order, provider, cancelFirst) {
    await locker.query('BEGIN')
    await locker.query('SELECT "id" FROM "CommerceOrder" WHERE "id" = $1 FOR UPDATE', [order.id])
    const first = cancelFirst ? cancel(order) : service.reconcile(provider)
    await pause()
    const second = cancelFirst ? service.reconcile(provider) : cancel(order)
    await pause()
    await locker.query('COMMIT')
    return cancelFirst ? [await first, await second] : [await second, await first]
  }
  const cancelWins = await placed('a')
  const cancelWinsProvider = await attempt(cancelWins)
  captured(cancelWinsProvider, 3, cancelWins)
  const [cancelled, afterCancel] = await race(cancelWins, cancelWinsProvider, true)
  assert.deepEqual([cancelled.status, afterCancel], [200, 'review'])
  assert.deepEqual(await row(cancelWins).then(order => [order.paymentState, order.payment.reviewReason, order.cancelReason]),
    ['PAYMENT_REVIEW', 'CANCELLED', 'customer'])
  const captureWins = await placed('a')
  const captureWinsProvider = await attempt(captureWins)
  captured(captureWinsProvider, 4, captureWins)
  const [lost, capturedFirst] = await race(captureWins, captureWinsProvider, false)
  assert.deepEqual([lost.status, lost.body.error?.code, capturedFirst], [409, 'ORDER_NOT_CANCELLABLE', 'paid'])
  assert.deepEqual(await row(captureWins).then(order => [order.paymentState, order.cancelledAt]), ['PAID', null])
})

// docs/cancel-and-code-owners-spec.md, part 2: the customer saves the discount, the person earns a share once the parcel is sent.
test('codes for people: the discount, the share, the bank details, the statement, the payments and the public gift address', async t => {
  const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
  assert.match(new URL(connectionString).pathname, /^\/sks_order_test_[a-z0-9]+$/)
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  // One owner per database, never deleted: an earlier test may have made it.
  const storeOwner = await db.administrator.findFirst({ where: { isOwner: true } })
    ?? await db.administrator.create({ data: { firebaseUid: 'fixture-gift-owner', isOwner: true } })
  const customers = []
  let product
  t.after(async () => {
    const orders = { order: { customerId: { in: customers } } }
    await db.commerceRefund.deleteMany({ where: orders })
    await db.commerceOrderLine.deleteMany({ where: orders })
    await db.commerceOrder.deleteMany({ where: { customerId: { in: customers } } })
    await db.customer.deleteMany({ where: { id: { in: customers } } })
    await db.couponPayout.deleteMany({ where: { code: 'RAVI5' } })
    await db.coupon.deleteMany({ where: { code: { in: ['RAVI5', 'PLAIN10', 'ONCE5', 'STAFF5'] } } })
    if (product) {
      await db.productVariant.deleteMany({ where: { productId: product.id } })
      await db.product.delete({ where: { id: product.id } })
      await db.category.delete({ where: { id: product.categoryId } })
    }
    await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } })
    await db.$disconnect()
  })
  product = await db.product.create({ data: { name: 'Gift fixture sweet', slug: 'gift-fixture-sweet', description: 'Codes for people',
    category: { create: { name: 'Gift fixture', slug: 'gift-fixture' } },
    variants: { create: [{ sku: 'KS-89-250g', weightGrams: 250, pricePaise: 49900 }, { sku: 'KS-89-500g', weightGrams: 500, pricePaise: 50000 }] } } })
  let now = Date.parse('2026-11-25T05:00:00Z')
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = req.get('X-Order-Test-Actor'); next() }
  const fixtureAdmin = (req, res, next) => {
    const actor = req.get('X-Order-Test-Admin')
    if (actor !== 'fixture-admin' && actor !== storeOwner.firebaseUid) return res.sendStatus(403)
    res.locals.adminUid = actor
    next()
  }
  // What Google says about each account: its verified address, 'ineligible', or nothing. `during` runs while it is asked.
  const mailConfig = { key: 're_fixture', from: 'Fixture <orders@store.example.invalid>', ordersPage: 'https://store.example.invalid/account/orders', test: false }
  const mails = []
  let resend = () => Response.json({ id: 'fixture-mail' })
  const google = { accounts: { 'fixture-person': 'fixture.ravi@gmail.com', 'fixture-other': 'fixture.other@gmail.com', 'fixture-unverified': 'ineligible' }, down: false, during: undefined }
  const directory = { byUid: async uid => {
    if (google.down) throw Object.assign(new Error('unavailable'), { code: 'auth/internal-error' })
    await google.during?.()
    const email = google.accounts[uid]
    return !email ? null : email === 'ineligible' ? email : { uid, email }
  } }
  const catalog = catalogDatabase(':memory:')
  const server = createApp(1000, catalog, false, undefined, async () => true, undefined, undefined, customerOrderRoutes(db, fixtureCustomer, () => now),
    undefined, undefined, false, undefined, undefined, true, undefined,
    { admin: postgresAdminRoutes(db, catalog.specialOffers(), fixtureAdmin, undefined, undefined, undefined, undefined, () => now, false, undefined, true, undefined, undefined, mailConfig,
        async (_url, init) => { mails.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) }); return resend() }),
      enquiries: postgresEnquiries(db), origin: 'https://store.example.invalid', gift: giftRoutes(db),
      receipt: receiptRoutes(db, fixtureCustomer, directory, () => ({ increment: async () => ({ totalHits: 1, resetTime: undefined }), decrement() {}, resetKey() {} }), () => now) }).listen(0, '127.0.0.1')
  t.after(() => { catalog.close(); return new Promise(resolve => server.close(resolve)) })
  await once(server, 'listening')
  const api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  const as = actor => async (method, path, body) => {
    const response = await fetch(api + '/admin' + path, { method, headers: { 'X-Order-Test-Admin': actor, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) })
    const answer = response.status === 204 ? null : await response.json()
    return [response.status, response.ok ? answer?.data ?? null : answer.error.code]
  }
  const [admin, staff] = [as(storeOwner.firebaseUid), as('fixture-admin')]
  const ravi = async () => (await admin('GET', '/coupons'))[1].find(coupon => coupon.code === 'RAVI5').owner
  const numbers = async () => { const { orders, sweetsPaise, earnedPaise, waitingPaise, paidPaise, toPayPaise } = await ravi()
    return [orders, sweetsPaise, earnedPaise, waitingPaise, paidPaise, toPayPaise] }
  // Every buyer has an own account, contact number and street unless the test says otherwise.
  const buyer = async (extra = {}) => {
    const n = customers.length + 1
    const row = await db.customer.create({ data: { firebaseUid: 'fixture-gift-' + n, ...(extra.phone && { phone: extra.phone }) } })
    customers.push(row.id)
    return { uid: row.firebaseUid, contact: extra.contact ?? '+9190000003' + String(n).padStart(2, '0'), street: extra.street ?? 'House ' + n + ', Gift Street' }
  }
  const order = async ({ uid, contact, street }, [small, half], couponCode = 'ravi5') => {
    const response = await fetch(api + '/orders', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Test-Actor': uid, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ address: { recipient: 'Gift Guest', contact, street, city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' },
        date: '2026-11-26', slotId: 'morning', ...(couponCode && { couponCode }),
        items: [...(small ? [{ sku: 'KS-89-250g', quantity: small }] : []), ...(half ? [{ sku: 'KS-89-500g', quantity: half }] : [])] }) })
    const answer = await response.json()
    return [response.status, response.ok ? answer.data : answer.error]
  }
  const placed = async (...input) => { const [status, data] = await order(...input); assert.equal(status, 201, JSON.stringify(data)); return data }
  const change = (id, data) => db.commerceOrder.update({ where: { id }, data })
  const pay = id => change(id, { paymentState: 'PAID', paidAt: new Date(now) })
  const share = async id => (await db.commerceOrder.findUniqueOrThrow({ where: { id } })).couponSharePercent

  // Adding: a discount for the customer, a share for the person, and where to pay the person. Wrong details write nothing.
  const person = { name: 'Fixture Ravi', phone: '+919000000200', email: 'fixture.ravi@gmail.com', percent: 5 }
  const none = { holder: null, account: null, ifsc: null, upi: null }
  const account = { ...none, holder: 'Fixture Ravi K', account: '001234567890', ifsc: 'TEST0ABC123' }
  const [addedStatus, added] = await admin('POST', '/coupons', { code: 'ravi5', percentOff: 10, owner: { ...person, email: '  Fixture.Ravi@Gmail.com ', bank: { ...account, ifsc: 'test0abc123' } } })
  const zero = { orders: 0, sweetsPaise: 0, earnedPaise: 0, waitingPaise: 0, paidPaise: 0, toPayPaise: 0, paidThisTaxYearPaise: 0, lastPayout: null,
    emailVerifiedAt: null, codeMessageSentAt: null }
  assert.deepEqual([addedStatus, added.code, added.percentOff, added.owner],
    [201, 'RAVI5', 10, { ...person, hasBank: true, accountEnd: '7890', ...zero }])
  for (const owner of [{ ...person, percent: 0 }, { ...person, percent: 31 }, { ...person, name: ' ' }, { ...person, phone: '9000000200' },
    { ...person, steps: [] }, { ...person, extra: true }, { name: person.name }, { ...person, email: null }, { ...person, email: undefined }, { ...person, email: 'fixture' }, { ...person, email: 'a@b@gmail.com' }, { ...person, email: 'a'.repeat(245) + '@gmail.com' },
    ...[none, { ...account, ifsc: null }, { ...account, holder: ' ' }, { ...none, account: '001234567890', upi: 'fixture@upi' }, { ...account, account: '12345678' },
      { ...account, account: '1'.repeat(19) }, { ...account, account: 1234567890 }, { ...account, ifsc: 'TEST1ABC123' }, { ...none, upi: 'fixture' },
      { ...none, upi: 'fixture@upi.example' }, { upi: 'fixture@upi' }, { ...account, extra: true }].map(bank => ({ ...person, bank }))]) {
    assert.deepEqual(await admin('POST', '/coupons', { code: 'BAD5', percentOff: 5, owner }), [400, 'INVALID_INPUT'], JSON.stringify(owner))
  }
  assert.deepEqual(await admin('POST', '/coupons', { code: 'BAD5', owner: person }), [400, 'INVALID_INPUT'])

  // The person, the bank details and the payments are the store owner's; every admin keeps normal coupons, the list and on/off.
  assert.deepEqual((await staff('POST', '/coupons', { code: 'PLAIN10', percentOff: 10 }))[1].owner, null)
  for (const [method, path, body] of [['POST', '/coupons', { code: 'STAFF5', percentOff: 5, owner: person }], ['PATCH', '/coupons/RAVI5', { owner: person, version: 1 }],
    ['GET', '/coupons/RAVI5/bank'], ['POST', '/coupons/RAVI5/payouts', { amountPaise: 1 }], ['DELETE', '/coupons/RAVI5/payouts/' + randomUUID()],
    ['POST', '/coupons/RAVI5/messages', { message: 'code' }], ['POST', '/coupons/RAVI5/messages', { message: 'money', payoutId: randomUUID() }]]) {
    assert.deepEqual(await staff(method, path, body), [403, 'OWNER_REQUIRED'], method + path)
  }
  const changedAt = new Date(now).toISOString()
  assert.deepEqual(await admin('GET', '/coupons/ravi5/bank'), [200, { ...account, changedAt }])
  assert.deepEqual(await admin('GET', '/coupons/PLAIN10/bank'), [404, 'NOT_FOUND'])
  const listed = JSON.stringify(await staff('GET', '/coupons'))
  assert.ok(listed.includes('"accountEnd":"7890"') && !/001234567890|TEST0ABC123|Ravi K/.test(listed))

  // The public address: the discount of a person's code that is on. Unknown, wrong, normal and off codes answer alike.
  const gift = async code => { const response = await fetch(api + '/gift/' + code)
    const { requestId, ...body } = await response.json()
    return [response.status, response.headers.get('cache-control'), response.headers.get('content-type'), body] }
  assert.deepEqual(await gift('ravi5'), [200, 'private, no-store', 'application/json; charset=utf-8', { data: { percentOff: 10 } }])
  const nothing = await gift('NOPE5')
  assert.equal(nothing[0], 404)
  for (const code of ['PLAIN10', 'A', 'RAVI-5', 'x'.repeat(40), '%25']) assert.deepEqual(await gift(code), nothing, code)
  assert.equal((await staff('PATCH', '/coupons/RAVI5', { active: false, version: 1 }))[0], 200)
  assert.deepEqual(await gift('RAVI5'), nothing)
  assert.deepEqual((await order(await buyer(), [0, 1]))[1].code, 'COUPON_INVALID')
  assert.equal((await admin('PATCH', '/coupons/RAVI5', { active: true, version: 2 }))[0], 200)

  // No smallest amount, and every order counts: the discount and the share are copied to each one.
  const often = await buyer()
  for (const [items, discount] of [[[1, 0], 4990], [[0, 1], 5000], [[0, 4], 20000]]) {
    const { id, coupon, discountPaise } = await placed(often, items)
    assert.deepEqual([coupon, discountPaise, await share(id)], [{ code: 'RAVI5', percentOff: 10 }, discount, 5], JSON.stringify(items))
  }
  assert.equal(await share((await placed(often, [0, 1], 'PLAIN10')).id), null)

  // ₹1000 of sweets: the buyer pays ₹900, the share is ₹45: waiting once paid and while the parcel is on its way, earned once the delivery is confirmed.
  const first = await buyer()
  const main = await placed(first, [0, 2])
  assert.deepEqual(await numbers(), [0, 0, 0, 0, 0, 0])
  await pay(main.id)
  assert.deepEqual(await numbers(), [1, 90000, 0, 4500, 0, 0])
  // A waiting share can't be paid, also when the address is confirmed.
  const confirmedAt = ownerEmailVerifiedAt => db.coupon.update({ where: { code: 'RAVI5' }, data: { ownerEmailVerifiedAt } })
  await confirmedAt(new Date(now))
  assert.deepEqual(await admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4500 }), [409, 'PAYOUT_CHANGED'])
  await confirmedAt(null)
  await change(main.id, { dispatchedAt: new Date(now) })
  assert.deepEqual(await numbers(), [1, 90000, 0, 4500, 0, 0])
  await change(main.id, { deliveredAt: new Date(now) })
  assert.deepEqual(await numbers(), [1, 90000, 4500, 0, 0, 4500])
  assert.deepEqual((await admin('GET', '/orders/' + main.id))[1].couponShare, { name: 'Fixture Ravi', percent: 5, sweetsPaise: 90000, sharePaise: 4500, flags: [] })
  // The customer never sees the person or the share.
  const seen = await (await fetch(api + '/orders/' + main.id, { headers: { 'X-Order-Test-Actor': first.uid } })).text()
  assert.ok(seen.includes('RAVI5') && !/Fixture Ravi|9000000200|share/i.test(seen))

  // The same customer uses the code again after a paid order.
  assert.equal(await share((await placed(first, [0, 1])).id), 5)

  // The person's own order earns nothing: own number as the contact, or own number on the account.
  const own = await placed(await buyer({ contact: person.phone }), [0, 1])
  const ownAccount = await placed(await buyer({ phone: person.phone }), [0, 1])
  assert.deepEqual([await share(own.id), await share(ownAccount.id)], [0, 0])
  await pay(own.id)
  assert.deepEqual((await admin('GET', '/orders/' + own.id))[1].couponShare.flags, ['OWNER'])
  assert.deepEqual(await numbers(), [2, 135000, 4500, 0, 0, 4500])

  // The same customer or address again is normal. Only an address the person ordered to is flagged, however it is typed.
  const near = await placed(await buyer({ street: first.street.toLowerCase().replace(',', '') }), [0, 1])
  await pay(near.id)
  const flags = async () => Promise.all([near, main].map(async ({ id }) => (await admin('GET', '/orders/' + id))[1].couponShare.flags))
  assert.deepEqual(await flags(), [[], []])
  await change(near.id, { deliveryAddress: { ...near.deliveryAddress, contact: first.contact } })
  assert.deepEqual(await flags(), [[], []])
  await change(own.id, { deliveryAddress: { ...near.deliveryAddress, contact: person.phone } })
  assert.deepEqual(await flags(), [['SAME_ADDRESS'], ['SAME_ADDRESS']])
  await change(own.id, { deliveryAddress: own.deliveryAddress })
  await change(near.id, { cancelledAt: new Date(now), cancelReason: 'customer' })
  assert.deepEqual((await admin('GET', '/orders/' + main.id))[1].couponShare.flags, [])

  // A part sent back makes the share smaller; a refund that failed does not count.
  const refund = (amountPaise, state) => db.commerceRefund.create({ data: { idempotencyKey: randomUUID(), orderId: main.id, amountPaise,
    reason: 'fixture', requestedBy: 'fixture-admin', state, providerRefundId: 'rfnd_gift' + state } })
  await refund(5000, 'FAILED')
  assert.equal((await ravi()).toPayPaise, 4500)
  await refund(10000, 'PENDING')
  assert.equal((await ravi()).toPayPaise, 4000)

  // No payment before the person signed in once with the saved Gmail. Only that Gmail decides what /my-code shows.
  const visit = async (path, body, headers = {}) => { const response = await fetch(api + '/receipt' + path, { method: path ? 'POST' : 'GET',
    headers: { 'X-Order-Test-Actor': 'fixture-person', 'Content-Type': 'application/json', ...headers }, body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body) })
    const { requestId, ...answer } = await response.json()
    return [response.status, response.headers.get('cache-control'), answer] }
  const page = (verifiedAt, payouts = []) => [200, 'private, no-store', { data: { name: 'Fixture', codes: [{ code: 'RAVI5', percentOff: 10, percent: 5, active: true, verifiedAt, payouts }] } }]
  const nobody = [200, 'private, no-store', { data: { name: null, codes: [] } }]
  const dead = [404, 'private, no-store', { error: { code: 'NOT_FOUND', message: 'This is not here any more. Please open the page again.' } }]
  const otherGmail = [403, 'private, no-store', { error: { code: 'OTHER_GMAIL', message: 'This page is for another Gmail. Please sign in with the Gmail that you gave the shop.' } }]
  const keyNow = async () => (await db.coupon.findUniqueOrThrow({ where: { code: 'RAVI5' } })).ownerEmailKey
  const verifications = () => db.adminAuditEvent.count({ where: { action: 'E-mail verified by the code\'s person' } })
  // Nobody else sees a code or confirms anything, not even with a payment's id. Without Google nothing opens.
  const locked = async (id = randomUUID(), refused = dead) => {
    for (const actor of ['fixture-other', 'fixture-unverified', 'fixture-unknown', storeOwner.firebaseUid]) {
      const headers = { 'X-Order-Test-Actor': actor }
      assert.deepEqual([await visit('', undefined, headers), await visit('/verify', {}, headers), await visit('/confirm', { id }, headers), await visit('/confirm', { id: randomUUID() }, headers)],
        [nobody, nobody, refused, dead], actor)
    }
    google.down = true
    const closed = [await visit(''), await visit('/verify', {})]
    if (refused !== dead) closed.push(await visit('/confirm', { id }))
    google.down = false
    assert.deepEqual(closed.map(([status, , answer]) => [status, answer.error?.code, answer.data]), Array(closed.length).fill([503, 'DEPENDENCY_UNAVAILABLE', undefined]))
  }
  const versionNow = async () => (await admin('GET', '/coupons'))[1].find(coupon => coupon.code === 'RAVI5').version
  const save = async owner => (await admin('PATCH', '/coupons/RAVI5', { owner: { ...person, ...owner }, version: await versionNow() }))
  const unpaid = async () => assert.deepEqual(await admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4000 }), [409, 'EMAIL_NOT_VERIFIED'])
  const firstKey = await keyNow()
  assert.match(firstKey, /^[0-9a-f-]{36}$/)
  await unpaid()
  await locked()
  // Reading writes nothing, and the key is no id.
  assert.deepEqual([await visit(''), await visit('/confirm', { id: firstKey })], [page(null), dead])
  assert.deepEqual([(await ravi()).emailVerifiedAt, await verifications()], [null, 0])
  // The same address keeps its key; another address ends it, also when the person signs in at the same moment.
  assert.equal((await save({ email: ' Fixture.Ravi@gmail.com' }))[0], 200)
  assert.equal(await keyNow(), firstKey)
  for (let round = 0; round < 8; round++) {
    const id = await keyNow()
    const version = await versionNow()
    google.accounts['fixture-person'] = (await ravi()).email
    const calls = [() => visit('/verify', {}), () => admin('PATCH', '/coupons/RAVI5', { owner: { ...person, email: 'fixture.' + round + '@gmail.com' }, version })]
    const answers = await Promise.all((round % 2 ? calls.reverse() : calls).map(call => call()))
    const [yes, changed] = round % 2 ? answers.reverse() : answers
    assert.deepEqual([yes[0], changed[0], changed[1].owner.emailVerifiedAt], [200, 200, null])
    assert.notEqual(await keyNow(), id)
    assert.deepEqual([await visit(''), await visit('/verify', {})], [nobody, nobody])
    assert.equal((await ravi()).emailVerifiedAt, null)
  }
  // The address changes after the person was found and before the row is locked: the new one stays unconfirmed.
  google.accounts['fixture-person'] = (await ravi()).email
  let confirmations = await verifications()
  const waiting = await db.$transaction(async tx => {
    await tx.coupon.update({ where: { code: 'RAVI5' }, data: { ownerEmail: 'fixture.late@gmail.com', ownerEmailKey: randomUUID() } })
    const call = visit('/verify', {})
    while (!(await tx.$queryRaw`SELECT 1 FROM pg_locks l JOIN pg_database d ON d."datname" = current_database() WHERE NOT l."granted" AND (l."database" IS NULL OR l."database" = d."oid")`).length) await new Promise(done => setTimeout(done, 20))
    return { call }
  }, { timeout: 10_000 })
  assert.deepEqual([await waiting.call, (await ravi()).emailVerifiedAt, await verifications()], [nobody, null, confirmations])
  await unpaid()
  // A code from before addresses were needed: no address, no payment, and the first address gets its key.
  await db.coupon.update({ where: { code: 'RAVI5' }, data: { ownerEmail: null, ownerEmailKey: null } })
  await unpaid()
  assert.deepEqual([(await save({ email: undefined }))[0], await keyNow(), await visit('')], [200, null, nobody])
  // An older address that is no Gmail stays until it is changed.
  await db.coupon.update({ where: { code: 'RAVI5' }, data: { ownerEmail: 'fixture@example.test', ownerEmailKey: randomUUID() } })
  assert.equal((await save({ email: undefined }))[1].owner.email, 'fixture@example.test')
  assert.equal((await save({}))[0], 200)
  const key = await keyNow()
  // The same mailbox with other dots, capitals or a +tag.
  google.accounts['fixture-person'] = 'FixtureRavi+shop@gmail.com'
  assert.deepEqual(await visit(''), page(null))
  const since = new Date(now).toISOString()
  const known = page(since)
  assert.deepEqual(await Promise.all([1, 2].map(() => visit('/verify', {}))), [known, known])
  confirmations++
  now += 60_000
  assert.deepEqual([await visit('/verify', {}), await visit(''), await visit('/confirm', { id: key })], [known, known, dead])
  now -= 60_000
  assert.deepEqual([(await ravi()).emailVerifiedAt, await verifications()], [since, confirmations])
  assert.equal((await save({}))[1].owner.emailVerifiedAt, new Date(now).toISOString())

  // "I paid ₹40": only the exact amount, once, even when two admins press together. A wrong press is taken back once.
  assert.deepEqual(await admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4500 }), [409, 'PAYOUT_CHANGED'])
  for (const amountPaise of [0, -4000, 1.5, '4000']) assert.deepEqual(await admin('POST', '/coupons/RAVI5/payouts', { amountPaise }), [400, 'INVALID_INPUT'])
  assert.deepEqual(await admin('POST', '/coupons/PLAIN10/payouts', { amountPaise: 4000 }), [404, 'NOT_FOUND'])
  const race = await Promise.all([1, 2].map(() => admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4000 })))
  assert.deepEqual(race.map(([status]) => status).sort(), [201, 409])
  const paid = race.find(([status]) => status === 201)[1]
  assert.deepEqual(paid, { id: paid.id, amountPaise: 4000, paidAt: new Date(now).toISOString(), voidedAt: null, verifiedAt: null, messageSentAt: null })
  assert.deepEqual((await ravi()).lastPayout, paid)
  assert.deepEqual([await numbers(), (await ravi()).paidThisTaxYearPaise], [[2, 125000, 4000, 0, 4000, 0], 4000])
  for (let press = 0; press < 2; press++) {
    assert.deepEqual(await admin('DELETE', '/coupons/RAVI5/payouts/' + paid.id), [200, { ...paid, voidedAt: new Date(now).toISOString() }])
  }
  assert.deepEqual(await admin('DELETE', '/coupons/PLAIN10/payouts/' + paid.id), [404, 'NOT_FOUND'])
  assert.deepEqual([(await ravi()).toPayPaise, (await ravi()).lastPayout], [4000, null])
  const [again, kept] = await admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4000 })
  assert.equal(again, 201)

  // The two messages to the person: the browser says only which one; the address, the words and the amount are the saved ones.
  const before = await db.coupon.findUniqueOrThrow({ where: { code: 'RAVI5' } })
  const notes = { action: "Message sent to the code's person" }
  // Everything noted about the code is made this much older, so the next sending is no double press.
  const older = (ms = 15_000) => db.$executeRaw`UPDATE "AdminAuditEvent" SET "occurredAt" = "occurredAt" - ${ms}::int * interval '1 millisecond' WHERE "reference" = 'RAVI5'`
  const say = (body, code = 'RAVI5') => admin('POST', '/coupons/' + code + '/messages', body)
  const aboutCode = { message: 'code' }, aboutMoney = { message: 'money', payoutId: kept.id }
  for (const body of [{}, [], { message: 'other' }, { message: 'money' }, { ...aboutCode, payoutId: kept.id }, { ...aboutCode, to: 'x@gmail.com' }, { ...aboutMoney, amountPaise: 1 }, { ...aboutMoney, payoutId: 'x' }, { ...aboutMoney, text: 'x' }]) {
    assert.deepEqual(await say(body), [400, 'INVALID_INPUT'], JSON.stringify(body))
  }
  for (const [body, code] of [[aboutCode, 'PLAIN10'], [aboutCode, 'NOPE5'], [aboutMoney, 'PLAIN10'], [{ ...aboutMoney, payoutId: randomUUID() }]]) assert.deepEqual(await say(body, code), [404, 'NOT_FOUND'])
  // A payment of another code is not found, also with a code that has a person.
  const foreign = await db.couponPayout.create({ data: { code: 'PLAIN10', amountPaise: 100, paidAt: new Date(now), paidBy: 'fixture-foreign' } })
  assert.deepEqual(await say({ ...aboutMoney, payoutId: foreign.id }), [404, 'NOT_FOUND'])
  await db.couponPayout.delete({ where: { id: foreign.id } })
  assert.deepEqual([await say({ ...aboutMoney, payoutId: paid.id }), mails.length, await db.adminAuditEvent.count({ where: notes })], [[409, 'NOT_ALLOWED_NOW'], 0, 0])
  // Refused or no answer: nothing is noted, and the same key goes again, so a mail whose answer got lost goes out once.
  const warnings = [], warn = console.warn
  console.warn = text => warnings.push(text)
  for (const answer of [() => new Response(null, { status: 500 }), () => new Response(null, { status: 403 }), () => { throw new Error('no answer') }]) {
    resend = answer
    assert.deepEqual(await say(aboutCode), [503, 'MAIL_NOT_SENT'])
  }
  console.warn = warn
  const failures = await db.adminAuditEvent.findMany({ where: { action: "Message to the code's person failed" } })
  assert.deepEqual([warnings, (await ravi()).codeMessageSentAt, failures.map(row => [row.reference, row.detail])], [['{"event":"shop_mail_auth_failed"}'], null, Array(3).fill(['RAVI5', 'code'])])
  resend = () => Response.json({ id: 'fixture-mail' })
  const [status, { sentAt }] = await say(aboutCode)
  assert.deepEqual([status, (await ravi()).codeMessageSentAt, new Set(mails.map(mail => mail.key)).size, mails.length], [200, sentAt, 1, 4])
  assert.ok(Math.abs(Date.parse(sentAt) - Date.now()) < 60_000)
  const { key: firstSend, html, ...ready } = mails.at(-1)
  assert.deepEqual([ready.from, ready.to, ready.reply_to, ready.subject], [mailConfig.from, 'fixture.ravi@gmail.com', 'srikanagadharasweets@gmail.com', 'Fixture, your own code RAVI5 is ready'])
  assert.ok(ready.text.includes('https://store.example.invalid/my-code') && html.includes('RAVI5') && html.includes('10% off') && !/Ravi K|7890|9000000200/.test(ready.text + html))
  const [, money] = await say(aboutMoney)
  assert.deepEqual([mails.at(-1).subject, (await ravi()).lastPayout.messageSentAt, (await ravi()).codeMessageSentAt], ['Fixture, we sent you ₹40', money.sentAt, sentAt])
  const messaged = async who => { const [, { payouts }] = await who('GET', '/coupons/RAVI5/statement?month=2026-11'); return payouts.map(row => row.messageSentAt).sort() }
  assert.deepEqual([await messaged(admin), await messaged(staff), (await staff('GET', '/coupons'))[1].find(coupon => coupon.code === 'RAVI5').owner.codeMessageSentAt], [[money.sentAt, null], [null, null], null])
  // Four presses at once: one goes out, and while it is on its way nothing waits for it.
  assert.deepEqual(await say(aboutCode), [409, 'NOT_ALLOWED_NOW'])
  await older()
  let answerNow
  resend = () => new Promise(done => { answerNow = () => done(Response.json({ id: 'fixture-mail' })) })
  const sentBefore = mails.length
  const presses = [1, 2, 3, 4].map(() => say(aboutCode))
  while (mails.length === sentBefore) await new Promise(done => setTimeout(done, 10))
  await db.$transaction([db.$executeRaw`SET LOCAL lock_timeout = 500`, db.$queryRaw`SELECT 1 FROM "Coupon" WHERE "code" = 'RAVI5' FOR UPDATE`])
  assert.deepEqual(await db.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE "datname" = current_database() AND "state" LIKE 'idle in transaction%'`, [])
  const refused = await Promise.all(presses.map(press => Promise.race([press, new Promise(done => setTimeout(done, 1500, 'open'))])))
  answerNow()
  assert.deepEqual([refused.filter(answer => answer !== 'open'), (await Promise.all(presses)).filter(([code]) => code === 200).length, mails.length], [Array(3).fill([409, 'NOT_ALLOWED_NOW']), 1, sentBefore + 1])
  assert.notEqual(mails.at(-1).key, firstSend)
  // Three in 24 hours, each message for itself: at two, two presses at once make one more.
  resend = () => Response.json({ id: 'fixture-mail' })
  await older()
  assert.deepEqual((await Promise.all([1, 2].map(() => say(aboutCode)))).map(([code]) => code).sort(), [200, 409])
  await older()
  assert.deepEqual([await say(aboutCode), (await say(aboutMoney))[0]], [[409, 'MAIL_LIMIT'], 200])
  const oldest = await db.adminAuditEvent.findFirstOrThrow({ where: { ...notes, detail: 'code', requestId: { notIn: failures.map(row => row.requestId) } }, orderBy: { occurredAt: 'asc' } })
  await db.adminAuditEvent.update({ where: { id: oldest.id }, data: { occurredAt: new Date(Date.now() - 86_401_000) } })
  assert.equal((await say(aboutCode))[0], 200)
  // Nobody reads the address in the log: 4 code and 2 money messages that went out, 3 that failed.
  const noted = await db.adminAuditEvent.findMany({ where: notes })
  assert.deepEqual([noted.length, [...new Set(noted.map(row => row.reference + ' ' + row.detail))].sort()], [9, ['RAVI5 code', 'RAVI5 money ' + kept.id.slice(0, 8)]])
  assert.ok(!/@|fixture\.ravi/.test(JSON.stringify([...noted, ...failures])))
  const newest = await db.adminAuditEvent.findFirstOrThrow({ where: { ...notes, detail: 'code' }, orderBy: { occurredAt: 'desc' } })
  await db.adminAuditEvent.deleteMany({ where: { ...notes, detail: 'code', id: { not: newest.id } } })
  await older()
  // The test shop writes only to the shop. A code that is off is not announced; money that was paid still is.
  mailConfig.test = true
  await db.coupon.update({ where: { code: 'RAVI5' }, data: { active: false } })
  assert.deepEqual([await say(aboutCode), (await say(aboutMoney))[0]], [[409, 'NOT_ALLOWED_NOW'], 200])
  assert.deepEqual([mails.at(-1).to, mails.at(-1).subject], ['srikanagadharasweets@gmail.com', 'TEST: Fixture, we sent you ₹40'])
  mailConfig.test = false
  for (const ownerEmail of [null, 'fixture@example.test']) {
    await db.coupon.update({ where: { code: 'RAVI5' }, data: { active: true, ownerEmail, ownerEmailKey: ownerEmail && randomUUID(), ownerEmailVerifiedAt: null } })
    assert.deepEqual(await say(aboutCode), [409, 'NO_EMAIL'])
  }
  await older()
  // A new address has had no message yet.
  await db.coupon.update({ where: { code: 'RAVI5' }, data: { ownerEmail: before.ownerEmail, ownerEmailKey: before.ownerEmailKey } })
  const { codeMessageSentAt: codeSentAt, lastPayout: withMoney } = await ravi()
  assert.notEqual(codeSentAt, null)
  const [, readdressed] = await save({ email: 'fixture.new@gmail.com' })
  assert.deepEqual([readdressed.owner.codeMessageSentAt, (await say(aboutCode))[0], mails.at(-1).to, (await ravi()).codeMessageSentAt !== null], [null, 200, 'fixture.new@gmail.com', true])
  assert.deepEqual([withMoney.messageSentAt !== null, readdressed.owner.lastPayout.messageSentAt, await messaged(admin)], [true, null, [null, null]])
  // Without a key for emails.
  const { default: express } = await import('express')
  const off = express().use(postgresAdminRoutes(db, catalog.specialOffers(), fixtureAdmin)).listen(0, '127.0.0.1')
  await once(off, 'listening')
  const silent = await fetch('http://127.0.0.1:' + off.address().port + '/coupons/RAVI5/messages', { method: 'POST', headers: { 'X-Order-Test-Admin': storeOwner.firebaseUid, 'Content-Type': 'application/json' }, body: JSON.stringify(aboutCode) })
  assert.deepEqual([silent.status, (await silent.json()).error.code], [503, 'MAIL_OFF'])
  await new Promise(resolve => off.close(resolve))
  await db.adminAuditEvent.deleteMany({ where: { OR: [notes, { action: failures[0].action }, { reference: 'RAVI5', requestId: (await db.adminAuditEvent.findFirstOrThrow({ where: { reference: 'RAVI5', action: 'E-mail address changed' }, orderBy: { occurredAt: 'desc' } })).requestId }] } })
  await db.coupon.update({ where: { code: 'RAVI5' }, data: before })

  // On the page: every payment that isn't taken back. Looking changes nothing; "Yes, I got the money" counts once.
  const payout = id => '/coupons/RAVI5/payouts/' + id
  const open = { id: kept.id, amountPaise: 4000, paidAt: kept.paidAt, verifiedAt: null }
  for (let look = 0; look < 2; look++) assert.deepEqual(await visit(''), page(since, [open]))
  await locked(kept.id, otherGmail)
  assert.equal((await ravi()).lastPayout.verifiedAt, null)
  for (const body of [{ id: randomUUID() }, { id: paid.id }, { id: 'fixture' }, { id: kept.id, extra: true }, {}, [], 'not json', { id: kept.id, pad: 'x'.repeat(1024) }]) {
    assert.deepEqual(await visit('/confirm', body), dead, JSON.stringify(body).slice(0, 60))
  }
  assert.deepEqual(await visit('/confirm', { id: kept.id }, { 'Content-Type': 'text/plain' }), dead)
  assert.equal((await db.couponPayout.findUniqueOrThrow({ where: { id: kept.id } })).verifiedAt, null)
  const confirmed = page(since, [{ ...open, verifiedAt: new Date(now).toISOString() }])
  assert.deepEqual(await Promise.all([1, 2].map(() => visit('/confirm', { id: kept.id }))), [confirmed, confirmed])
  now += 60_000
  assert.deepEqual([await visit('/confirm', { id: kept.id }), await visit('')], [confirmed, confirmed])
  now -= 60_000
  // The newest 12 payments only.
  await db.couponPayout.createMany({ data: Array.from({ length: 13 }, (_, day) => ({ code: 'RAVI5', amountPaise: 1000 + day, paidAt: new Date(now + day), paidBy: 'fixture-many' })) })
  assert.deepEqual((await visit(''))[2].data.codes[0].payouts.map(row => row.amountPaise), Array.from({ length: 12 }, (_, day) => 1012 - day))
  await db.couponPayout.deleteMany({ where: { paidBy: 'fixture-many' } })
  // Confirmed, it can't be taken back. The store owner sees it on the code; other admins never get an id that confirms.
  assert.deepEqual(await admin('DELETE', payout(kept.id)), [409, 'PAYOUT_VERIFIED'])
  assert.deepEqual(await say(aboutMoney), [409, 'NOT_ALLOWED_NOW'])
  assert.deepEqual((await ravi()).lastPayout, { ...kept, verifiedAt: new Date(now).toISOString() })
  assert.equal((await staff('GET', '/coupons'))[1].find(coupon => coupon.code === 'RAVI5').owner.lastPayout, null)
  const months = await staff('GET', '/coupons/RAVI5/statement?month=2026-11')
  assert.deepEqual([months[0], months[1].payouts.map(row => row.id)], [200, ['1', '2']])
  // Confirm and "Take back" at the same moment: exactly one wins.
  for (let round = 0; round < 8; round++) {
    const { id } = await db.couponPayout.create({ data: { code: 'RAVI5', amountPaise: 720, paidAt: new Date(now), paidBy: 'fixture-admin' } })
    const calls = [() => visit('/confirm', { id }), () => admin('DELETE', payout(id))]
    const answers = await Promise.all((round % 2 ? calls.reverse() : calls).map(call => call()))
    const [yes, back] = round % 2 ? answers.reverse() : answers
    const row = await db.couponPayout.findUniqueOrThrow({ where: { id } })
    assert.deepEqual([yes[0], back[0], back[1]?.id ?? back[1]], row.verifiedAt ? [200, 409, 'PAYOUT_VERIFIED'] : [404, 200, id])
    assert.notEqual(row.verifiedAt === null, row.voidedAt === null)
    await db.couponPayout.delete({ where: { id } })
  }
  await db.adminAuditEvent.deleteMany({ where: { reference: 'RAVI5', detail: '₹7.20' } })

  // A new discount or share counts for later orders only. Without bank they stay, null removes them. A normal coupon stays one.
  const patched = async body => { const [status, data] = await admin('PATCH', '/coupons/RAVI5', { ...body, version: await versionNow() }); assert.equal(status, 200)
    return [data.percentOff, data.owner.percent, data.owner.hasBank, data.owner.accountEnd] }
  const other = { ...account, account: '009876543210' }
  assert.deepEqual(await patched({ percentOff: 20, owner: { ...person, percent: 10 } }), [20, 10, true, '7890'])
  assert.equal((await ravi()).email, 'fixture.ravi@gmail.com')
  // The same details again are no change; a new account notes both ends.
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: account } }), [20, 10, true, '7890'])
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: other } }), [20, 10, true, '3210'])
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: { ...other, upi: 'fixture.ravi@upi' } } }), [20, 10, true, '3210'])
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: { ...none, upi: 'fixture.ravi@upi' } } }), [20, 10, true, null])
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: null } }), [20, 10, false, null])
  assert.deepEqual(await patched({ owner: { ...person, percent: 10, bank: null } }), [20, 10, false, null])
  assert.deepEqual(await admin('GET', '/coupons/RAVI5/bank'), [200, { ...none, changedAt: null }])
  assert.deepEqual(await patched({ percentOff: 10 }), [10, 10, false, null])
  assert.equal((await ravi()).earnedPaise, 4000)
  assert.deepEqual(await admin('PATCH', '/coupons/PLAIN10', { owner: person, version: 1 }), [400, 'INVALID_INPUT'])
  assert.deepEqual(await admin('PATCH', '/coupons/RAVI5', { owner: person, version: 3 }), [409, 'VERSION_CONFLICT'])

  // The address can be removed: it goes with its confirmation, and its key is dead.
  const removed = (await save({ percent: 10, email: null }))[1].owner
  assert.deepEqual([removed.email, removed.emailVerifiedAt], [null, null])
  assert.deepEqual(await db.coupon.findUnique({ where: { code: 'RAVI5' }, select: { ownerEmail: true, ownerEmailKey: true, ownerEmailVerifiedAt: true } }),
    { ownerEmail: null, ownerEmailKey: null, ownerEmailVerifiedAt: null })
  assert.deepEqual([await visit(''), await visit('/verify', {})], [nobody, nobody])
  await unpaid()
  // The address changed after the payment: the new Gmail counts, also when it changes while Google is asked.
  const moved = await db.couponPayout.create({ data: { code: 'RAVI5', amountPaise: 810, paidAt: new Date(now), paidBy: 'fixture-admin' } })
  assert.deepEqual([await visit(''), await visit('/confirm', { id: moved.id })], [nobody, dead])
  assert.equal((await save({ percent: 10 }))[0], 200)
  const shown = async (answer = visit('')) => (await answer)[2].data.codes[0]?.payouts.find(row => row.id === moved.id)?.verifiedAt
  assert.equal(await shown(), null)
  google.during = async () => { google.during = undefined; assert.equal((await save({ percent: 10, email: 'fixture.moved@gmail.com' }))[0], 200) }
  assert.deepEqual(await visit('/confirm', { id: moved.id }), otherGmail)
  assert.deepEqual([await visit(''), await visit('/confirm', { id: moved.id })], [nobody, otherGmail])
  assert.equal((await db.couponPayout.findUniqueOrThrow({ where: { id: moved.id } })).verifiedAt, null)
  google.accounts['fixture-person'] = 'fixture.moved@gmail.com'
  // First the new address itself, then the payment.
  assert.deepEqual(await visit('/confirm', { id: moved.id }), [409, 'private, no-store', { error: { code: 'EMAIL_NOT_VERIFIED', message: 'Please open the page again.' } }])
  assert.equal(await shown(), null)
  assert.equal(await shown(visit('/verify', {})), null)
  confirmations++
  assert.equal(await shown(visit('/confirm', { id: moved.id })), new Date(now).toISOString())
  await db.couponPayout.delete({ where: { id: moved.id } })
  await db.adminAuditEvent.deleteMany({ where: { reference: 'RAVI5', detail: '₹8.10' } })
  // After a new address the next payment waits again; taking one back and reading still work.
  assert.equal((await save({ percent: 10, email: 'fixture.new@gmail.com' }))[0], 200)
  await unpaid()
  const early = await db.couponPayout.create({ data: { code: 'RAVI5', amountPaise: 100, paidAt: new Date(now + 1), paidBy: 'fixture-admin' } })
  assert.deepEqual([(await ravi()).lastPayout.id, (await admin('DELETE', payout(early.id)))[0], (await admin('GET', '/coupons/RAVI5/statement?month=2026-11'))[0]], [early.id, 200, 200])
  await db.couponPayout.delete({ where: { id: early.id } })
  const newKey = await keyNow()
  google.accounts['fixture-person'] = 'fixture.new@gmail.com'
  // Also when it changes while Google is asked: the old Gmail confirms nothing.
  google.during = async () => { google.during = undefined; assert.equal((await save({ percent: 10, email: 'fixture.brief@gmail.com' }))[0], 200) }
  assert.deepEqual([await visit('/verify', {}), (await ravi()).emailVerifiedAt], [nobody, null])
  assert.equal((await save({ percent: 10, email: 'fixture.new@gmail.com' }))[0], 200)
  assert.equal((await visit('/verify', {}))[0], 200)
  confirmations++

  // The month, by India's day the delivery was confirmed: numbers and sums only. 00:30 on 1 December in India is still November in UTC.
  const later = await placed(await buyer(), [0, 1])
  await change(later.id, { paymentState: 'PAID', paidAt: new Date(now), dispatchedAt: new Date(now), deliveredAt: new Date('2026-11-30T19:00:00Z') })
  const number = id => id.slice(0, 8).toUpperCase()
  const [, november] = await admin('GET', '/coupons/RAVI5/statement?month=2026-11')
  const byNumber = Object.fromEntries(november.orders.map(row => [row.number, [row.day, row.state, row.sweetsPaise, row.sharePaise]]))
  assert.deepEqual(byNumber, { [number(main.id)]: ['2026-11-25', 'delivered', 80000, 4000], [number(own.id)]: ['2026-11-25', 'waiting', 45000, 0],
    [number(near.id)]: ['2026-11-25', 'cancelled', 45000, 0] })
  assert.deepEqual(november.payouts.map(row => [row.amountPaise, row.voidedAt !== null]).sort(), [[4000, false], [4000, true]])
  assert.ok(!/Ravi |Gift Guest|[+]9190000|Street/.test(JSON.stringify(november)))
  const [, december] = await admin('GET', '/coupons/RAVI5/statement?month=2026-12')
  assert.deepEqual(december.orders.map(row => [row.number, row.day, row.sharePaise]), [[number(later.id), '2026-12-01', 4500]])
  for (const query of ['', '?month=2026-13', '?month=2026-1', '?month=2026-11&all=1']) {
    assert.deepEqual(await admin('GET', '/coupons/RAVI5/statement' + query), [400, 'INVALID_INPUT'], query)
  }
  assert.deepEqual(await admin('GET', '/coupons/PLAIN10/statement?month=2026-11'), [404, 'NOT_FOUND'])

  // Archiving a delivered order keeps its share. A cancel after the payment takes it off the next one.
  await change(main.id, { adminArchivedAt: new Date(now) })
  assert.equal((await ravi()).toPayPaise, 4500)
  await change(main.id, { cancelledAt: new Date(now), cancelReason: 'customer' })
  await change(later.id, { cancelledAt: new Date(now), cancelReason: 'customer' })
  assert.equal((await ravi()).toPayPaise, -4000)
  assert.deepEqual(await admin('POST', '/coupons/RAVI5/payouts', { amountPaise: 4000 }), [409, 'PAYOUT_CHANGED'])

  // A code with orders or payments stays; an unused one goes. The audit log never names the person.
  assert.deepEqual(await admin('DELETE', '/coupons/RAVI5'), [409, 'COUPON_IN_USE'])
  // Two codes for one Gmail, spelled differently: both on the page, also the one that is off, each with its own payments.
  assert.equal((await admin('POST', '/coupons', { code: 'ONCE5', percentOff: 7, owner: { ...person, email: 'fixturenew+two@gmail.com' } }))[1].owner.hasBank, false)
  await db.coupon.update({ where: { code: 'ONCE5' }, data: { active: false } })
  const both = async answer => (await answer)[2].data.codes.map(({ code, active, verifiedAt, payouts }) => [code, active, verifiedAt, payouts.map(row => row.id)])
  assert.deepEqual(await both(visit('')), [['ONCE5', false, null, []], ['RAVI5', true, since, [kept.id]]])
  now += 60_000
  assert.deepEqual(await both(visit('/verify', {})), [['ONCE5', false, new Date(now).toISOString(), []], ['RAVI5', true, since, [kept.id]]])
  now -= 60_000
  assert.deepEqual(await staff('DELETE', '/coupons/ONCE5'), [204, null])
  const audit = await db.adminAuditEvent.findMany({ where: { reference: { in: ['RAVI5', 'ONCE5'] } }, orderBy: { occurredAt: 'asc' } })
  assert.ok(!/Fixture|9000000200|34567890|76543210|TEST0|@upi|example|gmail/.test(JSON.stringify(audit)))
  assert.deepEqual(['Code share paid', 'Code share payment taken back'].map(action => audit.filter(row => row.action === action).map(row => row.detail)),
    [['₹40', '₹40'], ['₹40', '₹1']])
  assert.deepEqual(audit.filter(row => row.action === 'Payment confirmed by the code\'s person').map(row => [row.actor, row.detail]), [['person', '₹40']])
  assert.deepEqual(audit.filter(row => row.action === 'E-mail verified by the code\'s person').map(row => [row.actor, row.reference, row.detail]),
    [...Array(confirmations).fill(['person', 'RAVI5', null]), ['person', 'ONCE5', null]])
  // 8 changes in the rounds, then a first Gmail, one saved again after a removal, and four new ones.
  assert.deepEqual(['E-mail address changed', 'E-mail address removed'].map(action => audit.filter(row => row.action === action).map(row => row.detail)), [Array(14).fill(null), [null]])
  assert.ok(![paid.id, kept.id, firstKey, key, newKey].some(id => JSON.stringify(audit).includes(id)))
  assert.equal(audit.find(row => row.action === 'Coupon added' && row.reference === 'RAVI5').detail,
    '10%, share 5%')
  assert.deepEqual(['Bank details changed', 'Bank details removed', 'Bank details viewed'].map(action => audit.filter(row => row.action === action).map(row => [row.reference, row.detail])),
    [[['RAVI5', 'none → ••7890'], ['RAVI5', '••7890 → ••3210'], ['RAVI5', null], ['RAVI5', '••3210 → none']], [['RAVI5', null]], [['RAVI5', null], ['RAVI5', null]]])

  // The tables refuse half a person, half an account, bank details without a person, a share without a code, and a payment that isn't one.
  const refusedBy = (constraint, sql) => assert.rejects(db.$executeRawUnsafe(sql), error => String(error).includes(constraint), sql)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "ownerPercent" = 5 WHERE "code" = 'PLAIN10'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "ownerPercent" = 31 WHERE "code" = 'RAVI5'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "ownerName" = NULL WHERE "code" = 'RAVI5'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "bankAccount" = '001234567890' WHERE "code" = 'RAVI5'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "bankUpi" = 'fixture@upi' WHERE "code" = 'PLAIN10'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "ownerEmail" = 'a@example.test' WHERE "code" = 'PLAIN10'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "bankUpi" = 'fixture@upi' WHERE "code" = 'RAVI5'`)
  await refusedBy('Coupon_owner_email', `UPDATE "Coupon" SET "ownerEmailVerifiedAt" = now() WHERE "code" = 'PLAIN10'`)
  await refusedBy('Coupon_owner_email', `UPDATE "Coupon" SET "ownerEmailKey" = NULL, "ownerEmailVerifiedAt" = NULL WHERE "code" = 'RAVI5'`)
  await refusedBy('CouponPayout_verified', `UPDATE "CouponPayout" SET "verifiedAt" = now() WHERE "id" = '${paid.id}'`)
  await refusedBy('Coupon_owner', `UPDATE "Coupon" SET "ownerBankAt" = now(), "bankUpi" = 'fixture' WHERE "code" = 'RAVI5'`)
  await refusedBy('CommerceOrder_coupon_share', `UPDATE "CommerceOrder" SET "couponSharePercent" = 31 WHERE "id" = '${main.id}'`)
  await refusedBy('CouponPayout_void', `UPDATE "CouponPayout" SET "voidedBy" = NULL WHERE "id" = '${paid.id}'`)
  await refusedBy('CouponPayout_amount_positive', `UPDATE "CouponPayout" SET "amountPaise" = 0 WHERE "id" = '${paid.id}'`)
})
