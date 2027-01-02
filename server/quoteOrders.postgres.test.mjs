import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHmac, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import express from 'express'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { commercePaymentRoutes } from './dist/server/infrastructure/commercePayments.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { customerEmailSender, mailLinkChannel, readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { deliveryQuoteAdminRoutes } from './dist/server/infrastructure/deliveryQuoteRoutes.js'
import { orderEmailSender, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { istTime, readQuoteMessages, whatsAppSender } from './dist/server/infrastructure/whatsapp.js'

// R16 delivery quotes (docs/delivery-quotes-spec.md) on a disposable database. Razorpay is a fake that keeps its links,
// payments and refunds in memory; nothing leaves the machine. Phone numbers are fictional (+91 90000 xxxxx).
// The tests run in order and share one clock, which only moves forward. The file shares the order suites' database and
// sorts after orders.postgres.test.mjs (node runs the files in name order), which needs that database fresh.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })

const minute = 60_000
const hour = 60 * minute
// Wednesday 2 December 2026, 09:30 IST: a dated quote can be for Thursday the 3rd, a "soon" one moves the order to the 2nd.
const start = Date.parse('2026-12-02T04:00:00Z')
let now = start
const days = ['2026-12-02', '2026-12-03', '2026-12-04'].map(date => new Date(date + 'T00:00:00Z'))
const tag = randomUUID().slice(0, 8)
const sku = 'KS-' + (800000 + Math.floor(Math.random() * 99999)) + '-250g'
const webhookSecret = randomUUID()
const razorpay = fakeRazorpay()
let api, payments, variantId, zoneBefore, server, adminServer, catalog, buyers = 0

function fakeRazorpay() {
  const links = new Map()
  const payments = new Map()
  const refunds = new Map()
  const calls = []
  const down = new Set()
  const slow = new Map()
  let serial = 0
  let loseNextCreate = false
  let refuseCreate
  // For the next refund: 'lost' makes it but loses the answer, 'failed' makes it fail, other text is Razorpay's refusal.
  let nextRefund
  let listLags = false
  let onCreate
  let shortUrl
  const reply = (body, status = 200) => Response.json(body, { status })
  // A created link past its expire_by reads as expired, as Razorpay would report it.
  const read = link => {
    if (link.status === 'created' && link.expire_by * 1000 <= now) link.status = 'expired'
    return link
  }
  function addLink({ amount, reference_id, expire_by }) {
    const id = 'plink_R16' + ++serial
    const link = { id, amount, amount_paid: 0, currency: 'INR', status: 'created', reference_id,
      short_url: shortUrl ?? 'https://rzp.io/i/r16' + serial, expire_by, payments: null }
    shortUrl = undefined
    links.set(id, link)
    return link
  }
  // Without a receipt: a refund made by hand in Razorpay's dashboard.
  function addRefund(payment_id, amount, receipt = null, status = 'processed') {
    const refund = { id: 'rfnd_R16' + ++serial, payment_id, amount, receipt, currency: 'INR', status }
    refunds.set(refund.id, refund)
    return refund
  }
  async function request(target, init = {}) {
    const path = target.replace('https://api.razorpay.com/v1/', '')
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method, path, body, headers: init.headers })
    if ([...down].some(prefix => path.startsWith(prefix))) return new Response(null, { status: 503 })
    // A slow answer still honours the caller's timeout, as fetch does.
    if (slow.has(path)) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, slow.get(path))
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason) }, { once: true })
    })
    let match
    if (method === 'POST' && path === 'payment_links') {
      // Whatever the test runs while Razorpay is still creating the link, between transactions A and B.
      if (onCreate) {
        const hook = onCreate
        onCreate = undefined
        await hook()
      }
      const refusal = refuseCreate ?? (body.customer?.name ? undefined : 'customer name is a mandatory field.')
      if (refusal) return reply({ error: { code: 'BAD_REQUEST_ERROR', description: refusal } }, 400)
      if ([...links.values()].some(link => link.reference_id === body.reference_id)) return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400)
      const link = addLink(body)
      if (!loseNextCreate) return reply(link)
      loseNextCreate = false
      return new Response(null, { status: 504 })
    }
    if ((match = path.match(/^payment_links\?reference_id=(.+)$/))) {
      const reference = decodeURIComponent(match[1])
      return reply({ payment_links: [...links.values()].filter(link => link.reference_id === reference).map(read) })
    }
    if ((match = path.match(/^payment_links\?payment_id=(pay_\w+)$/))) {
      const id = match[1]
      return reply({ payment_links: [...links.values()].filter(link => link.payments?.some(item => item.payment_id === id)).map(read) })
    }
    if ((match = path.match(/^payment_links\/(plink_\w+)\/cancel$/))) {
      const link = links.get(match[1])
      if (!link || read(link).status !== 'created') return reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400)
      link.status = 'cancelled'
      return reply(link)
    }
    if (/^payment_links\/plink_\w+\/notify_by\/(sms|email)$/.test(path)) return reply({ success: true })
    if ((match = path.match(/^payment_links\/(plink_\w+)$/))) return links.has(match[1]) ? reply(read(links.get(match[1]))) : reply({}, 404)
    if ((match = path.match(/^payments\/(pay_\w+)\/refunds\?count=100$/))) {
      const id = match[1]
      return reply({ entity: 'collection', items: listLags ? [] : [...refunds.values()].filter(refund => refund.payment_id === id) })
    }
    if (method === 'POST' && (match = path.match(/^payments\/(pay_\w+)\/refund$/))) {
      const plan = nextRefund
      nextRefund = undefined
      if (plan && plan !== 'lost' && plan !== 'failed') return reply({ error: { code: 'BAD_REQUEST_ERROR', description: plan } }, 400)
      // The same receipt on the same payment is the same refund, never a second one.
      const known = [...refunds.values()].find(refund => refund.payment_id === match[1] && refund.receipt === body.receipt)
      if (known) return known.amount === body.amount ? reply(known) : reply({ error: { code: 'BAD_REQUEST_ERROR' } }, 400)
      const refund = addRefund(match[1], body.amount, body.receipt, plan === 'failed' ? 'failed' : 'processed')
      return plan === 'lost' ? new Response(null, { status: 504 }) : reply(refund)
    }
    if ((match = path.match(/^refunds\/(rfnd_\w+)$/))) return reply(refunds.get(match[1]))
    if ((match = path.match(/^payments\/(pay_\w+)$/))) return payments.has(match[1]) ? reply(payments.get(match[1])) : reply({}, 404)
    return reply({ error: { description: 'unexpected ' + method + ' ' + path } }, 500)
  }
  // A captured payment on a link, as a buyer paying it leaves both; the link's own list names no plink_id, as Razorpay really answers.
  function pay(linkId, id, { createdAt = now } = {}) {
    const link = links.get(linkId)
    const payment = { id, order_id: 'order_' + id.slice(4), amount: link.amount, currency: 'INR', status: 'captured',
      created_at: Math.floor(createdAt / 1000) }
    payments.set(id, payment)
    link.payments = [...(link.payments ?? []), { payment_id: id, status: 'captured' }]
    link.amount_paid += payment.amount
    link.status = link.amount_paid >= link.amount ? 'paid' : 'partially_paid'
    return payment
  }
  return { request, links, calls, down, slow, pay, payments, addLink, addRefund, refunds, nextRefund: plan => { nextRefund = plan }, listLags: on => { listLags = on }, loseNextCreate: () => { loseNextCreate = true }, refuseCreates: words => { refuseCreate = words },
    beforeCreate: hook => { onCreate = hook }, shortUrlNext: url => { shortUrl = url } }
}

before(async () => {
  zoneBefore = await db.deliveryZone.findUniqueOrThrow({ where: { id: 'india' } })
  await db.deliveryZone.update({ where: { id: 'india' }, data: { mode: 'QUOTE', chargePaise: null, minDays: null, maxDays: null } })
  const product = await db.product.create({ data: {
    name: 'Quote fixture sweet', slug: 'quote-fixture-' + tag, description: 'Delivery quote exercise',
    category: { create: { name: 'Quote fixture ' + tag, slug: 'quote-fixture-' + tag } },
    stockLeftGrams: 1000 * 250, variants: { create: [{ sku, weightGrams: 250, pricePaise: 20000 }] },
  }, include: { variants: true } })
  variantId = product.variants[0].id
  const fixtureCustomer = (req, res, next) => {
    const uid = req.get('X-Order-Test-Actor')
    if (!uid) return res.sendStatus(401)
    res.locals.customerUid = uid
    next()
  }
  const fixtureAdmin = (req, res, next) => {
    // 'revoked-fixture-admin' passes the route's guard and fails the write's re-check: an admin removed mid-request.
    const admin = req.get('X-Order-Test-Admin')
    res.locals.adminChecks = (res.locals.adminChecks ?? 0) + 1
    if (admin !== 'fixture-admin' && (admin !== 'revoked-fixture-admin' || res.locals.adminChecks > 1)) return res.sendStatus(403)
    res.locals.adminUid = 'fixture-admin'
    res.locals.requestId ??= randomUUID() // createApp sets it; the admin server below has no createApp
    next()
  }
  const orders = customerOrderRoutes(db, fixtureCustomer, () => now)
  payments = commercePaymentRoutes(db, fixtureCustomer, { keyId: 'rzp_test_fixture', keySecret: randomUUID(), webhookSecret },
    razorpay.request, () => now, fixtureAdmin, false, true)
  catalog = catalogDatabase(':memory:')
  // The whole file runs inside a minute, past the default 240 requests a minute.
  server = createApp(2000, catalog, false, undefined, async () => true, undefined, undefined, orders, payments)
    .listen(0, '127.0.0.1')
  await once(server, 'listening')
  api = 'http://127.0.0.1:' + server.address().port + '/api/v1'
  // The admin order list (asOrder) with the same fixture admin.
  adminServer = express().use('/api/v1/admin', postgresAdminRoutes(db, catalog.specialOffers(), fixtureAdmin,
    undefined, undefined, undefined, undefined, () => now, undefined, undefined, undefined, payments.askCharges)).listen(0, '127.0.0.1')
  await once(adminServer, 'listening')
})

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  if (adminServer) await new Promise(resolve => adminServer.close(resolve))
  catalog?.close()
  if (zoneBefore) {
    const { mode, chargePaise, minDays, maxDays } = zoneBefore
    await db.deliveryZone.update({ where: { id: 'india' }, data: { mode, chargePaise, minDays, maxDays } })
  }
  await db.$disconnect()
})

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(api + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers } })
  const text = await response.text()
  let parsed = text
  try { parsed = text ? JSON.parse(text) : null } catch { /* plain text, as sendStatus answers */ }
  return { status: response.status, body: parsed }
}
const admin = (path, options = {}) => call('/admin' + path, { ...options, headers: { 'X-Order-Test-Admin': 'fixture-admin', ...options.headers } })
const quote = (orderId, body, key = randomUUID()) => admin('/delivery-quotes/' + orderId, { method: 'POST', body, headers: { 'Idempotency-Key': key } })
const quoteAction = (orderId, action, body) => admin('/delivery-quotes/' + orderId + '/' + action, { method: 'POST', body })
const refund = (body, key = randomUUID()) => admin('/refunds', { method: 'POST', body, headers: { 'Idempotency-Key': key } })
const asBuyer = (buyer, path, options = {}) => call(path, { ...options, headers: { 'X-Order-Test-Actor': buyer.uid, ...options.headers } })
const dateQuote = (version, deliveryPaise = 6000) => ({ deliveryPaise, send: { kind: 'DATE', date: '2026-12-03' }, version })
const soonQuote = (version, deliveryPaise = 4000) => ({ deliveryPaise, send: { kind: 'SOON' }, version })
const linkFor = (orderId, version) => [...razorpay.links.values()].find(link => link.reference_id === orderId + ':' + version)
const order = id => db.commerceOrder.findUniqueOrThrow({ where: { id }, include: { quotes: { orderBy: { version: 'asc' } }, payment: true } })
const states = async id => (await order(id)).quotes.map(row => [row.version, row.state])
// The amount left is per sweet in grams, across days now; one 250 g box is one unit here.
const sweetOf = () => ({ variants: { some: { id: variantId } } })
const stock = async () => (await db.product.findFirstOrThrow({ where: sweetOf() })).stockLeftGrams / 250
const capture = async id => (await db.commerceCapture.findUnique({ where: { providerPaymentId: id } }))?.reason
const toRefund = async () => (await admin('/payment-review')).body
// Order stages (docs/order-status-spec.md): the admin `?stage=` filter runs in the database and lists exactly the orders
// whose read names that stage, quote orders included, at the suite's clock.
async function stagesAgree() {
  const list = async query => {
    const rows = []
    let cursor
    do {
      const response = await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders?'
        + new URLSearchParams({ ...query, ...(cursor && { cursor }) }), { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })
      assert.equal(response.status, 200)
      const body = await response.json()
      rows.push(...body.data)
      cursor = body.nextCursor
    } while (cursor)
    return rows
  }
  const all = await list({})
  let listed = 0
  for (const stage of ['delivered', 'sent', 'confirmed', 'review', 'processing', 'cancelled', 'timed_out', 'awaiting_quote', 'pending']) {
    const ids = (await list({ stage })).map(row => row.reference).sort()
    assert.deepEqual(ids, all.filter(row => row.stage === stage).map(row => row.reference).sort(), stage)
    listed += ids.length
  }
  assert.equal(listed, all.length)
}

async function newBuyer() {
  const uid = 'quote-' + tag + '-' + ++buyers
  const buyer = { uid, phone: '+9190000' + (70000 + buyers), email: uid + '@example.test' }
  await db.customer.create({ data: { firebaseUid: uid, name: 'Quote Buyer', email: buyer.email, phone: buyer.phone } })
  return buyer
}
// A gift to Delhi (the india zone, set to QUOTE): the delivery contact is the receiver, never the link's customer.
const orderRequest = (buyer, date = '2026-12-03') => asBuyer(buyer, '/orders', { method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
  body: { address: { recipient: 'Gift Receiver', contact: '+919000079999', street: 'Example Street', city: 'New Delhi', state: 'Delhi',
    pincode: '110001' }, date, slotId: 'quote', items: [{ sku, quantity: 1 }] } })
async function placeOrder(buyer) {
  const placed = await orderRequest(buyer)
  assert.equal(placed.status, 201, JSON.stringify(placed.body))
  return placed.body.data
}
async function deliver(body, eventId, signature = createHmac('sha256', webhookSecret).update(body).digest('hex')) {
  const response = await fetch(api + '/webhooks/razorpay', { method: 'POST', body, headers: { 'Content-Type': 'application/json',
    'X-Razorpay-Event-Id': eventId, 'X-Razorpay-Signature': signature } })
  const text = await response.text()
  let code
  try { code = JSON.parse(text).error?.code } catch { /* 204: no body */ }
  return { status: response.status, body, eventId, code }
}
const webhook = (event, entities) => deliver(JSON.stringify({ entity: 'event', event, created_at: Math.floor(now / 1000),
  payload: Object.fromEntries(Object.entries(entities).map(([name, entity]) => [name, { entity }])) }), 'evt' + randomUUID().replaceAll('-', ''))
async function sweepUntil(done) {
  for (let round = 0; round < 5; round++) {
    await payments.sweep()
    if (await done()) return
  }
  assert.fail('The sweep did not finish the order.')
}

test('a quote makes one link, a webhook pays it once, and "Mark as sent" closes the order', async () => {
  const buyer = await newBuyer()
  const placed = await placeOrder(buyer)
  assert.equal(placed.status, 'AWAITING_QUOTE')
  assert.equal(placed.stage, 'awaiting_quote')
  await stagesAgree()
  assert.equal(placed.deliveryPaise, 0)
  assert.equal(placed.quote, null)
  assert.equal(Date.parse(placed.quoteDeadline), now + 24 * hour)
  assert.equal((await asBuyer(buyer, '/payments/attempts', { method: 'POST', body: { orderId: placed.id } })).body.error.code, 'QUOTE_ORDER')

  assert.equal((await call('/admin/delivery-quotes')).status, 403)
  const waiting = (await admin('/delivery-quotes')).body.data.waiting.find(item => item.orderId === placed.id)
  assert.deepEqual([waiting.quoteVersion, waiting.buyerFirstName, waiting.city, waiting.pincode, waiting.zoneName, waiting.quote],
    [0, 'Quote', 'New Delhi', '110001', 'india', null])
  assert.deepEqual(waiting.items, [{ name: 'Quote fixture sweet', weight: 250, quantity: 1 }])

  assert.equal((await admin('/delivery-quotes/' + placed.id, { method: 'POST', body: dateQuote(0) })).status, 400)
  assert.equal((await quote(placed.id, { ...dateQuote(0), send: { kind: 'DATE', date: '2026-12-02' } })).status, 400)
  assert.equal((await quote(placed.id, dateQuote(1))).body.error.code, 'VERSION_CONFLICT')

  const key = randomUUID()
  const sent = await quote(placed.id, dateQuote(0), key)
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  const link = linkFor(placed.id, 1)
  assert.deepEqual(sent.body.data, { orderId: placed.id, version: 1, deliveryPaise: 6000, totalPaise: 26000, payUrl: link.short_url,
    expireBy: '2026-12-03T04:00:00.000Z', send: { kind: 'DATE', date: '2026-12-03' }, sendText: 'on 3 December 2026',
    sendAt: '2026-12-03T08:30:00.000Z', notified: true })
  const created = razorpay.calls.filter(item => item.method === 'POST' && item.path === 'payment_links' && item.body.reference_id === link.reference_id)
  assert.equal(created.length, 1)
  assert.equal((await asBuyer(buyer, '/orders/' + placed.id)).body.data.stage, 'pending')
  await stagesAgree()
  assert.deepEqual(created[0].body.customer, { name: 'Quote Buyer', contact: buyer.phone, email: buyer.email })
  assert.deepEqual([created[0].body.notify, created[0].body.reminder_enable, created[0].body.accept_partial],
    [{ sms: false, email: false }, false, false])
  const stored = await order(placed.id)
  assert.deepEqual([stored.quoteState, stored.quoteVersion, stored.deliveryPaise, stored.totalPaise], ['QUOTED', 1, 6000, 26000])
  // heldUntil = expireBy + PAY_GRACE (10 minutes), expiresAt = expireBy + ORDER_TAIL (30 minutes).
  assert.deepEqual([stored.heldUntil.toISOString(), stored.expiresAt.toISOString()], ['2026-12-03T04:10:00.000Z', '2026-12-03T04:30:00.000Z'])
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Delivery quote sent', reference: placed.id } }), 1)

  const notices = () => razorpay.calls.filter(item => item.path.includes('/notify_by/')).length
  const noticesBefore = notices()
  const replay = await quote(placed.id, dateQuote(0), key)
  assert.deepEqual([replay.status, replay.body.data.notified, replay.body.data.payUrl], [200, true, link.short_url])
  assert.equal(notices(), noticesBefore, 'a replay notifies nobody (I-d)')
  const card = (await admin('/delivery-quotes')).body.data.waiting.find(item => item.orderId === placed.id)
  assert.equal(card.quote.notified, true)
  assert.equal((await quote(placed.id, dateQuote(0, 7000), key)).body.error.code, 'QUOTE_CHANGED')
  assert.equal(razorpay.calls.filter(item => item.method === 'POST' && item.path === 'payment_links' && item.body.reference_id === link.reference_id).length, 1)
  const view = (await asBuyer(buyer, '/orders/' + placed.id)).body.data
  assert.deepEqual([view.status, view.quote.payUrl, view.quote.totalPaise], ['AWAITING_PAYMENT', link.short_url, 26000])

  for (let press = 0; press < 3; press++) assert.deepEqual((await quoteAction(placed.id, 'notify', { version: 1 })).body.data, { sms: true, email: true })
  assert.equal((await quoteAction(placed.id, 'notify', { version: 1 })).body.error.code, 'NOTIFY_LIMIT')
  assert.equal((await quoteAction(placed.id, 'notify', { version: 0 })).body.error.code, 'VERSION_CONFLICT')

  // A "soon" re-quote cancels the old link and moves the order to today's dispatch.
  const requote = await quote(placed.id, soonQuote(1))
  assert.equal(requote.status, 200, JSON.stringify(requote.body))
  assert.equal(requote.body.data.sendText, 'today, within 30 minutes')
  assert.equal(razorpay.links.get(link.id).status, 'cancelled')
  assert.deepEqual(await states(placed.id), [[1, 'CANCELLED'], [2, 'ACTIVE']])
  assert.equal((await order(placed.id)).dispatchDate.toISOString().slice(0, 10), '2026-12-02')
  // Late events for the replaced link change only that row (M9): the re-fetched status decides, not the event's name.
  for (const event of ['payment_link.cancelled', 'payment_link.expired']) {
    assert.equal((await webhook(event, { payment_link: { ...razorpay.links.get(link.id), status: 'expired' } })).status, 204)
  }
  assert.deepEqual([(await order(placed.id)).quoteState, await states(placed.id)], ['QUOTED', [[1, 'CANCELLED'], [2, 'ACTIVE']]])

  const link2 = linkFor(placed.id, 2)
  const payment = razorpay.pay(link2.id, 'pay_R16A1')
  const stockBefore = await stock(days[0])
  // A payment_link event without Razorpay's signature is refused and changes nothing.
  const unsigned = JSON.stringify({ entity: 'event', event: 'payment_link.paid', created_at: Math.floor(now / 1000),
    payload: { payment_link: { entity: razorpay.links.get(link2.id) }, payment: { entity: payment } } })
  assert.deepEqual(await deliver(unsigned, 'evt' + randomUUID().replaceAll('-', ''), '0'.repeat(64)).then(sent => [sent.status, sent.code]),
    [400, 'INVALID_SIGNATURE'])
  assert.deepEqual([(await order(placed.id)).paymentState, await stock(days[0])], ['UNPAID', stockBefore])
  const paid = await webhook('payment_link.paid', { payment_link: razorpay.links.get(link2.id), payment })
  assert.equal(paid.status, 204)
  const settled = await order(placed.id)
  assert.deepEqual([settled.paymentState, settled.payment.state, settled.payment.providerPaymentId], ['PAID', 'CAPTURED', 'pay_R16A1'])
  assert.deepEqual(await states(placed.id), [[1, 'CANCELLED'], [2, 'PAID']])
  assert.equal(await capture('pay_R16A1'), 'APPLIED')
  assert.equal(await stock(days[0]), stockBefore - 1)
  // The same event again changes nothing; the same event id with another body is a conflict.
  assert.equal((await deliver(paid.body, paid.eventId)).status, 204)
  const conflict = await deliver(paid.body.replace('"entity":"event"', '"entity":"event","extra":1'), paid.eventId)
  assert.deepEqual([conflict.status, conflict.code], [409, 'EVENT_CONFLICT'])
  assert.equal((await webhook('payment.captured', { payment })).status, 204)
  assert.equal(await stock(days[0]), stockBefore - 1)

  assert.equal((await asBuyer(buyer, '/orders/' + placed.id + '/cancel', { method: 'POST' })).body.error.code, 'ALREADY_PAID')
  assert.equal((await quoteAction(placed.id, 'cancel', { version: 2, reason: 'NOT_DELIVERABLE' })).body.error.code, 'ALREADY_PAID')
  assert.equal((await quote(placed.id, dateQuote(2))).body.error.code, 'QUOTE_NOT_ALLOWED')

  const ready = (await admin('/delivery-quotes')).body.data.readyToSend.find(item => item.orderId === placed.id)
  assert.deepEqual([ready.totalPaise, ready.dispatchDate, ready.buyerFirstName], [24000, '2026-12-02', 'Quote'])
  const dispatch = body => admin('/orders/' + placed.id + '/dispatch', { method: 'POST', body })
  assert.equal((await dispatch({ courier: 'x'.repeat(61) })).status, 400)
  assert.equal((await dispatch({ tracking: 'x'.repeat(61) })).status, 400)
  assert.equal((await dispatch({ courier: 'DTDC\u0007' })).status, 400)
  const sentOut = await dispatch({ courier: '  DTDC ', tracking: 'X1234' })
  assert.equal(sentOut.status, 200, JSON.stringify(sentOut.body))
  assert.deepEqual([sentOut.body.data.dispatch.courier, sentOut.body.data.dispatch.tracking], ['DTDC', 'X1234'])
  assert.equal((await dispatch({})).body.error.code, 'ALREADY_SENT')
  assert.equal((await admin('/orders/' + randomUUID() + '/dispatch', { method: 'POST', body: {} })).status, 404)
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Order sent', reference: placed.id } }), 1)
  const shipped = (await asBuyer(buyer, '/orders/' + placed.id)).body.data
  assert.deepEqual([shipped.status, shipped.dispatch.courier, shipped.dispatch.tracking], ['PAID', 'DTDC', 'X1234'])
})

test('a quote whose SMS and email both fail says "Not sent yet" until "Send again" reaches the buyer (I-d)', async () => {
  const placed = await placeOrder(await newBuyer())
  // Only the notify calls start with this: the create is a POST to payment_links.
  razorpay.down.add('payment_links/plink_')
  const key = randomUUID()
  const sent = await quote(placed.id, dateQuote(0), key)
  razorpay.down.delete('payment_links/plink_')
  assert.deepEqual([sent.status, sent.body.data.notified], [200, false])
  const card = async () => (await admin('/delivery-quotes')).body.data.waiting.find(item => item.orderId === placed.id).quote
  assert.equal((await card()).notified, false)
  const notices = () => razorpay.calls.filter(item => item.path.includes('/notify_by/')).length
  const before = notices()
  assert.equal((await quote(placed.id, dateQuote(0), key)).body.data.notified, false)
  assert.equal(notices(), before, 'a replay notifies nobody')
  assert.deepEqual((await quoteAction(placed.id, 'notify', { version: 1 })).body.data, { sms: true, email: true })
  assert.equal((await card()).notified, true)
  assert.equal((await quote(placed.id, dateQuote(0), key)).body.data.notified, true)
})

test('a payment on the old link wins over a re-quote: it pays the order and no new link is made', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  razorpay.pay(linkFor(placed.id, 1).id, 'pay_R16B1')
  const requote = await quote(placed.id, soonQuote(1))
  assert.deepEqual([requote.status, requote.body.error.code], [409, 'ALREADY_PAID'])
  assert.equal((await order(placed.id)).paymentState, 'PAID')
  assert.deepEqual(await states(placed.id), [[1, 'PAID'], [2, 'FAILED']])
  assert.equal(linkFor(placed.id, 2), undefined)
  assert.equal((await order(placed.id)).dispatchDate.toISOString().slice(0, 10), '2026-12-03')
})

test('a capture on a replaced link waits in To refund, and a refund names only that capture', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  assert.equal((await quote(placed.id, dateQuote(1, 5000))).status, 200)
  // Razorpay takes a payment on the cancelled link anyway: a race the shop can't prevent.
  const old = razorpay.links.get(linkFor(placed.id, 1).id)
  old.status = 'created'
  const late = razorpay.pay(old.id, 'pay_R16C1')
  old.status = 'cancelled'
  assert.equal((await webhook('payment_link.paid', { payment_link: old, payment: late })).status, 204)
  assert.deepEqual([(await order(placed.id)).paymentState, await capture('pay_R16C1')], ['UNPAID', 'QUOTE_SUPERSEDED'])
  const review = await toRefund()
  const listed = review.toRefund.find(item => item.providerPaymentId === 'pay_R16C1')
  assert.deepEqual({ ...listed, recordedAt: undefined }, { providerPaymentId: 'pay_R16C1', orderId: placed.id, reason: 'QUOTE_SUPERSEDED',
    amountPaise: 26000, refundablePaise: 26000, recordedAt: undefined })
  assert.equal((await admin('/delivery-quotes')).body.data.counts.toRefund, review.counts.toRefund)

  const base = { orderId: placed.id, reason: 'DUPLICATE_CHARGE' }
  assert.equal((await refund({ ...base, amountPaise: 100, providerPaymentId: 'pay_R16Unknown' })).body.error.code, 'PAYMENT_UNAVAILABLE')
  assert.equal((await refund({ ...base, amountPaise: 100, providerPaymentId: 'pay_R16A1' })).body.error.code, 'PAYMENT_UNAVAILABLE')
  assert.equal((await refund({ ...base, amountPaise: 100 })).body.error.code, 'PAYMENT_UNAVAILABLE')
  const done = await refund({ ...base, amountPaise: 26000, providerPaymentId: 'pay_R16C1' })
  assert.equal(done.status, 201, JSON.stringify(done.body))
  assert.ok(razorpay.calls.some(item => item.method === 'POST' && item.path === 'payments/pay_R16C1/refund' && item.body.amount === 26000))
  assert.equal((await db.commerceRefund.findUniqueOrThrow({ where: { id: done.body.data.id } })).providerPaymentId, 'pay_R16C1')
  assert.equal((await refund({ ...base, amountPaise: 1, providerPaymentId: 'pay_R16C1' })).body.error.code, 'REFUND_LIMIT')
  assert.equal((await toRefund()).toRefund.some(item => item.providerPaymentId === 'pay_R16C1'), false)

  // The order's own payment still pays it, and refunds the R15 way; its capture can't be named as an extra one.
  const own = razorpay.pay(linkFor(placed.id, 2).id, 'pay_R16C2')
  assert.equal((await webhook('payment.captured', { payment: own })).status, 204)
  assert.equal((await order(placed.id)).paymentState, 'PAID')
  assert.equal((await refund({ ...base, amountPaise: 100, providerPaymentId: 'pay_R16C2' })).body.error.code, 'PAYMENT_UNAVAILABLE')
  assert.equal((await refund({ ...base, amountPaise: 100 })).status, 201)
  assert.ok(razorpay.calls.some(item => item.method === 'POST' && item.path === 'payments/pay_R16C2/refund'))
})

test('Q1: a link paid after the buyer cancelled reads as review, "the shop will refund it", and is never confirmed', async () => {
  const buyer = await newBuyer()
  const placed = await placeOrder(buyer)
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  now += minute
  assert.equal((await asBuyer(buyer, '/orders/' + placed.id + '/cancel', { method: 'POST' })).status, 200)
  // Razorpay takes the payment on the cancelled link anyway (the same race as above).
  const old = razorpay.links.get(linkFor(placed.id, 1).id)
  old.status = 'created'
  const late = razorpay.pay(old.id, 'pay_R16Q1' + tag)
  old.status = 'cancelled'
  assert.equal((await webhook('payment_link.paid', { payment_link: old, payment: late })).status, 204)
  assert.deepEqual([(await order(placed.id)).paymentState, await capture(late.id)], ['UNPAID', 'QUOTE_SUPERSEDED'])
  const view = (await asBuyer(buyer, '/orders/' + placed.id)).body.data
  assert.deepEqual([view.status, view.stage, view.afterClose, view.endedCharge?.refunded], ['CANCELLED', 'review', true, false])
  assert.ok((await toRefund()).toRefund.some(item => item.providerPaymentId === late.id))
  // A repeat cancel no longer reads as cancelled: money arrived, so it is refused, and nothing changes.
  assert.equal((await asBuyer(buyer, '/orders/' + placed.id + '/cancel', { method: 'POST' })).body.error.code, 'QUOTE_NOT_ALLOWED')
  await stagesAgree()
})

test('two captures on one link: the earliest binds the review row, the other waits in To refund', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const link = linkFor(placed.id, 1)
  razorpay.pay(link.id, 'pay_R16D1', { createdAt: now - 2 * minute })
  const second = razorpay.pay(link.id, 'pay_R16D2', { createdAt: now - minute })
  const stockBefore = await stock(days[1])
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(link.id), payment: second })).status, 204)
  const stored = await order(placed.id)
  assert.deepEqual([stored.paymentState, stored.payment.reviewReason, stored.payment.providerPaymentId],
    ['PAYMENT_REVIEW', 'MULTIPLE_CAPTURES', 'pay_R16D1'])
  assert.deepEqual([await capture('pay_R16D1'), await capture('pay_R16D2')], ['APPLIED', 'MULTIPLE_CAPTURES'])
  const listed = (await toRefund()).toRefund
  assert.equal(listed.some(item => item.providerPaymentId === 'pay_R16D1'), false)
  assert.equal(listed.find(item => item.providerPaymentId === 'pay_R16D2')?.refundablePaise, 26000)
  assert.equal(await stock(days[1]), stockBefore)
})

test('Razorpay unreachable: 503 inside 30 minutes, UNVERIFIED after, and "Check payment" or the sweep applies it once (N2)', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const link = linkFor(placed.id, 1)
  const payment = razorpay.pay(link.id, 'pay_R16E1')
  razorpay.down.add('payment_links/' + link.id)
  razorpay.down.add('payments/pay_R16E1')
  const entities = { payment_link: razorpay.links.get(link.id), payment }
  // A second order, which the sweep verifies instead of an admin.
  const swept = await placeOrder(await newBuyer())
  assert.equal((await quote(swept.id, dateQuote(0))).status, 200)
  const sweptLink = linkFor(swept.id, 1)
  const sweptEntities = { payment_link: razorpay.links.get(sweptLink.id), payment: razorpay.pay(sweptLink.id, 'pay_R16E2') }
  razorpay.down.add('payment_links/' + sweptLink.id)
  razorpay.down.add('payments/pay_R16E2')
  assert.equal((await webhook('payment_link.paid', entities)).status, 503)
  now += 31 * minute
  assert.equal((await webhook('payment_link.paid', entities)).status, 204)
  assert.equal((await webhook('payment_link.paid', sweptEntities)).status, 204)
  assert.equal(await capture('pay_R16E2'), 'UNVERIFIED')
  assert.deepEqual([await capture('pay_R16E1'), (await order(placed.id)).paymentState], ['UNVERIFIED', 'UNPAID'])
  assert.equal((await refund({ orderId: placed.id, reason: 'OTHER', amountPaise: 100, providerPaymentId: 'pay_R16E1' })).body.error.code,
    'PAYMENT_UNAVAILABLE')
  assert.equal((await toRefund()).toRefund.some(item => item.providerPaymentId === 'pay_R16E1'), false)
  // An hour on, Payment review lists it as "Not verified yet" (auditor N2). recordedAt runs on the database clock.
  assert.equal((await toRefund()).notVerified.some(item => item.providerPaymentId === 'pay_R16E1'), false)
  await db.commerceCapture.update({ where: { providerPaymentId: 'pay_R16E1' }, data: { recordedAt: new Date(Date.now() - 61 * minute) } })
  const review = await toRefund()
  assert.deepEqual(review.notVerified.filter(item => item.providerPaymentId === 'pay_R16E1').map(item => [item.orderId, item.amountPaise]),
    [[placed.id, placed.subtotalPaise + 6000]])
  assert.equal(review.counts.notVerified, review.notVerified.length)
  assert.equal((await quoteAction(placed.id, 'check')).body.error.code, 'PAYMENT_UNCONFIRMED')
  razorpay.down.clear()
  assert.deepEqual((await quoteAction(placed.id, 'check')).body.data, { outcome: 'paid', endedCharge: null })
  assert.equal(await capture('pay_R16E1'), 'APPLIED')
  assert.equal((await toRefund()).notVerified.some(item => item.providerPaymentId === 'pay_R16E1'), false)
  const audit = await db.adminAuditEvent.findMany({ where: { action: 'Payment capture verified', reference: 'pay_R16E1' } })
  assert.deepEqual(audit.map(row => [row.actor, row.detail]), [['fixture-admin', 'APPLIED']])
  assert.deepEqual((await quoteAction(placed.id, 'check')).body.data, { outcome: 'paid', endedCharge: null })
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Payment capture verified', reference: 'pay_R16E1' } }), 1)
  await sweepUntil(async () => await capture('pay_R16E2') === 'APPLIED')
  assert.equal((await order(swept.id)).paymentState, 'PAID')
  const sweptAudit = await db.adminAuditEvent.findMany({ where: { action: 'Payment capture verified', reference: 'pay_R16E2' } })
  assert.deepEqual(sweptAudit.map(row => [row.actor, row.detail]), [['payment-sweep', 'APPLIED']])
})

test('one webhook\'s Razorpay calls share 3 s: two answers under 2 s each still mean "try again later" (I-e)', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const link = linkFor(placed.id, 1)
  const entities = { payment_link: razorpay.links.get(link.id), payment: razorpay.pay(link.id, 'pay_R16E3') }
  razorpay.slow.set('payment_links/' + link.id, 1700)
  razorpay.slow.set('payments/pay_R16E3', 1700)
  assert.equal((await webhook('payment_link.paid', entities)).status, 503)
  assert.equal((await order(placed.id)).paymentState, 'UNPAID')
  razorpay.slow.clear()
  assert.equal((await webhook('payment_link.paid', entities)).status, 204)
  assert.equal((await order(placed.id)).paymentState, 'PAID')
})

test('buyer and admin cancels end the order and its link; the buyer may hold two waiting orders at most', async () => {
  const buyer = await newBuyer()
  const first = await placeOrder(buyer)
  const second = await placeOrder(buyer)
  assert.equal((await orderRequest(buyer)).body.error.code, 'QUOTE_LIMIT')
  // A cancel comes after the order; at the very same instant heldUntil would equal createdAt, which the window CHECK refuses.
  now += minute
  assert.equal((await asBuyer(await newBuyer(), '/orders/' + first.id + '/cancel', { method: 'POST' })).status, 404)
  const cancelled = await asBuyer(buyer, '/orders/' + first.id + '/cancel', { method: 'POST' })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.deepEqual(cancelled.body.data, { orderId: first.id, status: 'CANCELLED', stage: 'cancelled' })
  const ended = await order(first.id)
  assert.deepEqual([ended.quoteState, ended.quoteEndReason], ['CANCELLED', 'CUSTOMER_CANCELLED'])
  assert.equal((await asBuyer(buyer, '/orders/' + first.id)).body.data.stage, 'cancelled')
  await stagesAgree()
  assert.ok(ended.heldUntil.getTime() <= now)
  const cancelledView = (await asBuyer(buyer, '/orders/' + first.id)).body.data
  assert.deepEqual([cancelledView.status, cancelledView.endedCharge], ['CANCELLED', null])
  assert.deepEqual([ended.cancelReason, cancelledView.cancelledAt], ['customer', ended.cancelledAt.toISOString()])
  // R1: a repeat of the customer's own cancel is a pure read: the same 200, no Razorpay call, no write, no audit row.
  const seen = [razorpay.calls.length, await db.adminAuditEvent.count(), JSON.stringify(await order(first.id))]
  const repeat = await asBuyer(buyer, '/orders/' + first.id + '/cancel', { method: 'POST' })
  assert.deepEqual([repeat.status, repeat.body.data], [200, cancelled.body.data])
  assert.deepEqual([razorpay.calls.length, await db.adminAuditEvent.count(), JSON.stringify(await order(first.id))], seen)
  assert.equal((await orderRequest(buyer)).status, 201)
  // Two orders racing for a buyer's last waiting place: one wins.
  const racer = await newBuyer()
  await placeOrder(racer)
  const raced = await Promise.all([orderRequest(racer), orderRequest(racer)])
  assert.deepEqual(raced.map(item => item.status).sort(), [201, 409])

  assert.equal((await quote(second.id, dateQuote(0))).status, 200)
  const link = linkFor(second.id, 1)
  assert.equal((await quoteAction(second.id, 'cancel', { version: 0, reason: 'NOT_DELIVERABLE' })).body.error.code, 'VERSION_CONFLICT')
  assert.equal((await quoteAction(second.id, 'cancel', { version: 1, reason: 'LATER' })).status, 400)
  const byAdmin = await quoteAction(second.id, 'cancel', { version: 1, reason: 'CUSTOMER_ASKED' })
  assert.deepEqual(byAdmin.body.data, { orderId: second.id, quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', endedCharge: null })
  assert.equal(razorpay.links.get(link.id).status, 'cancelled')
  assert.deepEqual(await states(second.id), [[1, 'CANCELLED']])
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Delivery quote order cancelled', reference: second.id } }), 1)
  // The shop's cancel keeps its own reason, and the buyer can't turn it into a cancel of theirs: no 200 for a repeat.
  assert.equal((await order(second.id)).cancelReason, 'customer_asked')
  assert.equal((await asBuyer(buyer, '/orders/' + second.id + '/cancel', { method: 'POST' })).body.error.code, 'QUOTE_NOT_ALLOWED')
  assert.equal((await quoteAction(second.id, 'cancel', { version: 1, reason: 'NOT_DELIVERABLE' })).body.error.code, 'QUOTE_NOT_ALLOWED')
  assert.equal((await quote(second.id, dateQuote(1))).body.error.code, 'QUOTE_NOT_ALLOWED')
  assert.equal((await admin('/orders/' + second.id + '/dispatch', { method: 'POST', body: {} })).body.error.code, 'NOT_PAID')
})

test('a buyer cancel between transactions A and B: B answers QUOTE_NOT_ALLOWED and cancels the new link (I-b)', async () => {
  const buyer = await newBuyer()
  const placed = await placeOrder(buyer)
  now += minute
  let cancelled
  razorpay.beforeCreate(async () => { cancelled = await asBuyer(buyer, '/orders/' + placed.id + '/cancel', { method: 'POST' }) })
  const refused = await quote(placed.id, dateQuote(0))
  assert.equal(cancelled?.status, 200, JSON.stringify(cancelled?.body))
  assert.deepEqual([refused.status, refused.body.error?.code], [409, 'QUOTE_NOT_ALLOWED'])
  assert.equal(razorpay.links.get(linkFor(placed.id, 1).id).status, 'cancelled')
  const ended = await order(placed.id)
  assert.deepEqual([ended.quoteState, ended.quoteEndReason, ended.quoteVersion], ['CANCELLED', 'CUSTOMER_CANCELLED', 0])
  assert.deepEqual(await states(placed.id), [[1, 'FAILED']])
})

test('an admin removed mid-request is refused before any write or Razorpay call', async () => {
  const placed = await placeOrder(await newBuyer())
  const revoked = (path, body, headers = {}) => call('/admin' + path, { method: 'POST', body,
    headers: { 'X-Order-Test-Admin': 'revoked-fixture-admin', ...headers } })
  const calls = razorpay.calls.length
  assert.equal((await revoked('/delivery-quotes/' + placed.id, dateQuote(0), { 'Idempotency-Key': randomUUID() })).status, 403)
  assert.equal((await revoked('/delivery-quotes/' + placed.id + '/notify', { version: 1 })).status, 403)
  assert.equal((await revoked('/delivery-quotes/' + placed.id + '/cancel', { version: 0, reason: 'NOT_DELIVERABLE' })).status, 403)
  assert.equal((await revoked('/delivery-quotes/' + placed.id + '/check')).status, 403)
  assert.equal((await revoked('/orders/' + placed.id + '/dispatch', {})).status, 403)
  assert.equal(razorpay.calls.length, calls)
  const stored = await order(placed.id)
  assert.deepEqual([stored.quoteState, stored.quotes.length], ['AWAITING_QUOTE', 0])
})

test('a quote past the cap, past the hold, or with a foreign short_url never leaves a live link', async () => {
  const capped = await placeOrder(await newBuyer())
  await db.commerceOrder.update({ where: { id: capped.id }, data: { quoteVersion: 20 } })
  const held = await placeOrder(await newBuyer())
  now += 2 * minute
  await db.commerceOrder.update({ where: { id: held.id }, data: { heldUntil: new Date(now - minute) } })
  const calls = razorpay.calls.length
  assert.equal((await quote(capped.id, dateQuote(20))).body.error.code, 'QUOTE_CAP')
  assert.equal((await quote(held.id, dateQuote(0))).body.error.code, 'ORDER_EXPIRED')
  assert.equal(razorpay.calls.length, calls)

  const placed = await placeOrder(await newBuyer())
  razorpay.shortUrlNext('https://rzp.example.test/i/1')
  const refused = await quote(placed.id, dateQuote(0))
  assert.deepEqual([refused.status, refused.body.error?.code], [503, 'PAYMENT_LINK_UNAVAILABLE'])
  assert.equal(razorpay.links.get(linkFor(placed.id, 1).id).status, 'cancelled')
  const stored = await order(placed.id)
  assert.deepEqual([stored.quoteState, stored.quotes.some(row => row.state === 'ACTIVE' || row.shortUrl)], ['AWAITING_QUOTE', false])
})

test('a re-quote whose old-link cancel fails changes nothing, and the same key then succeeds', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const link = linkFor(placed.id, 1)
  const before = await order(placed.id)
  const stockBefore = [await stock(days[0]), await stock(days[1])]
  const key = randomUUID()
  razorpay.down.add('payment_links/' + link.id)
  const failed = await quote(placed.id, soonQuote(1), key)
  assert.deepEqual([failed.status, failed.body.error?.code], [503, 'PAYMENT_LINK_UNAVAILABLE'])
  const after = await order(placed.id)
  assert.deepEqual([after.quoteVersion, after.dispatchDate.toISOString(), after.totalPaise],
    [1, before.dispatchDate.toISOString(), before.totalPaise])
  assert.deepEqual(await states(placed.id), [[1, 'ACTIVE'], [2, 'CREATING']])
  assert.equal(razorpay.links.get(link.id).status, 'created')
  assert.deepEqual([await stock(days[0]), await stock(days[1])], stockBefore)
  razorpay.down.clear()
  const retried = await quote(placed.id, soonQuote(1), key)
  assert.equal(retried.status, 200, JSON.stringify(retried.body))
  assert.deepEqual(await states(placed.id), [[1, 'CANCELLED'], [2, 'ACTIVE']])
})

test('racing quotes make one link, and the same key inside its lease is QUOTE_IN_PROGRESS', async () => {
  const placed = await placeOrder(await newBuyer())
  const raced = await Promise.all([quote(placed.id, dateQuote(0)), quote(placed.id, dateQuote(0, 7000))])
  assert.deepEqual(raced.map(item => item.status).sort(), [200, 409])
  assert.equal([...razorpay.links.values()].filter(link => link.reference_id.startsWith(placed.id)).length, 1)
  const key = randomUUID()
  let during
  razorpay.beforeCreate(async () => { during = await quote(placed.id, soonQuote(1), key) })
  const sent = await quote(placed.id, soonQuote(1), key)
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  assert.deepEqual([during?.status, during?.body.error?.code], [409, 'QUOTE_IN_PROGRESS'])
  assert.equal(razorpay.calls.filter(item => item.method === 'POST' && item.path === 'payment_links'
    && item.body.reference_id === placed.id + ':2').length, 1)
})

test('an expired event for a paid link applies the payment; a malformed re-fetch is "try again later"', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const link = razorpay.links.get(linkFor(placed.id, 1).id)
  razorpay.pay(link.id, 'pay_R16F1')
  assert.equal((await webhook('payment_link.expired', { payment_link: { ...link, status: 'expired' } })).status, 204)
  assert.deepEqual([(await order(placed.id)).paymentState, await capture('pay_R16F1')], ['PAID', 'APPLIED'])

  const odd = await placeOrder(await newBuyer())
  assert.equal((await quote(odd.id, dateQuote(0))).status, 200)
  const oddLink = razorpay.links.get(linkFor(odd.id, 1).id)
  const payment = razorpay.pay(oddLink.id, 'pay_R16F2')
  const amountPaid = oddLink.amount_paid
  delete oddLink.amount_paid
  assert.equal((await webhook('payment_link.paid', { payment_link: oddLink, payment })).status, 503)
  const waiting = await order(odd.id)
  assert.deepEqual([waiting.paymentState, waiting.payment, await capture('pay_R16F2')], ['UNPAID', null, undefined])
  oddLink.amount_paid = amountPaid
  assert.equal((await webhook('payment_link.paid', { payment_link: oddLink, payment })).status, 204)
  assert.equal((await order(odd.id)).paymentState, 'PAID')
})

test('a failed or lost link create retries safely with the same key: one link per quote', async () => {
  const placed = await placeOrder(await newBuyer())
  const key = randomUUID()
  razorpay.down.add('payment_links')
  const failed = await quote(placed.id, dateQuote(0), key)
  razorpay.down.clear()
  assert.deepEqual([failed.status, failed.body.error.code], [503, 'PAYMENT_LINK_UNAVAILABLE'])
  assert.equal((await order(placed.id)).quoteState, 'AWAITING_QUOTE')
  razorpay.loseNextCreate()
  assert.equal((await quote(placed.id, dateQuote(0), key)).status, 503)
  const retried = await quote(placed.id, dateQuote(0), key)
  assert.equal(retried.status, 200, JSON.stringify(retried.body))
  assert.equal([...razorpay.links.values()].filter(link => link.reference_id === placed.id + ':1').length, 1)
  assert.equal(retried.body.data.payUrl, linkFor(placed.id, 1).short_url)
  assert.deepEqual(await states(placed.id), [[1, 'ACTIVE']])
})

test('webhooks for something else are answered 204 and change nothing', async () => {
  const stranger = { id: 'pay_R16Z1', order_id: 'order_R16Z1', amount: 100, currency: 'INR', status: 'captured', created_at: Math.floor(now / 1000) }
  assert.equal((await webhook('payment.captured', { payment: stranger })).status, 204)
  assert.equal((await webhook('payment_link.paid', { payment_link: { id: 'plink_R16Z1', reference_id: 'not-ours:1' } })).status, 204)
  assert.equal((await webhook('refund.processed', {})).status, 204)
  assert.equal(await capture('pay_R16Z1'), undefined)
})

test('a payment started before its link expired still counts until heldUntil; the sweep then ends the order (N1)', async () => {
  const buyer = await newBuyer()
  const late = await placeOrder(buyer)
  const lapsed = await placeOrder(buyer)
  const unheard = await placeOrder(await newBuyer())
  for (const placed of [late, lapsed, unheard]) assert.equal((await quote(placed.id, soonQuote(0))).status, 200)
  const lateLink = linkFor(late.id, 1)
  const lapsedLink = linkFor(lapsed.id, 1)
  const unheardLink = linkFor(unheard.id, 1)
  const expireBy = lateLink.expire_by * 1000
  now = expireBy + 1000
  for (const link of [lateLink, lapsedLink, unheardLink]) {
    assert.equal((await webhook('payment_link.expired', { payment_link: razorpay.links.get(link.id) })).status, 204)
  }
  assert.deepEqual([(await order(late.id)).quoteState, await states(late.id)], ['QUOTED', [[1, 'EXPIRED']]])
  // From expireBy the buyer reads "The payment link expired", though the order stays open until heldUntil.
  const view = (await asBuyer(buyer, '/orders/' + late.id)).body.data
  assert.deepEqual([view.status, view.quoteEndReason, view.quote, view.quoteDeadline], ['EXPIRED', 'LINK_EXPIRED', null, null])

  // Started a minute before expiry, captured after it: the link still reads expired.
  const payment = razorpay.pay(lateLink.id, 'pay_R16H1', { createdAt: expireBy - minute })
  razorpay.links.get(lateLink.id).status = 'expired'
  now = expireBy + 2 * minute
  assert.equal((await webhook('payment.captured', { payment })).status, 204)
  assert.equal((await order(late.id)).paymentState, 'PAID')

  // A capture whose webhook never comes: the sweep's last look at heldUntil applies it before ending anything.
  razorpay.pay(unheardLink.id, 'pay_R16H3', { createdAt: expireBy - minute })
  razorpay.links.get(unheardLink.id).status = 'expired'

  // The other order ends at heldUntil (expireBy + 10 minutes); a capture after that waits for a refund.
  now = expireBy + 11 * minute
  await sweepUntil(async () => (await order(lapsed.id)).quoteState === 'EXPIRED' && (await order(unheard.id)).paymentState === 'PAID')
  assert.equal((await order(lapsed.id)).quoteEndReason, 'LINK_EXPIRED')
  assert.equal(await capture('pay_R16H3'), 'APPLIED')
  const after = razorpay.pay(lapsedLink.id, 'pay_R16H2', { createdAt: expireBy - minute })
  razorpay.links.get(lapsedLink.id).status = 'expired'
  assert.equal((await webhook('payment.captured', { payment: after })).status, 204)
  assert.deepEqual([await capture('pay_R16H2'), (await order(lapsed.id)).paymentState], ['QUOTE_SUPERSEDED', 'UNPAID'])
})

test('the sweep adopts a link whose create reply was lost, fails what Razorpay never made, and ends unquoted orders', async () => {
  const buyer = await newBuyer()
  const adopted = await placeOrder(buyer)
  const missing = await placeOrder(buyer)
  const wrong = await placeOrder(await newBuyer())
  const stale = await placeOrder(await newBuyer())
  const later = await placeOrder(await newBuyer())
  // Rows a crash between Razorpay's create and transaction B leaves: CREATING, lease run out.
  const expireBy = new Date(Math.floor((now + 20 * hour) / 1000) * 1000)
  const lapsedBy = new Date(Math.floor((now - minute) / 1000) * 1000)
  for (const [placed, until] of [[adopted, expireBy], [missing, expireBy], [wrong, expireBy], [stale, lapsedBy], [later, expireBy]]) {
    await db.deliveryQuote.create({ data: { orderId: placed.id, version: 1, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64),
      deliveryPaise: 3000, totalPaise: placed.subtotalPaise + 3000, sendKind: 'DATE', sendAt: new Date('2026-12-03T08:30:00Z'),
      referenceId: placed.id + ':1', expireBy: until, state: 'CREATING', leaseUntil: new Date(Date.now() - minute), leaseToken: randomUUID(),
      createdBy: 'fixture-admin' } })
  }
  // Audit I-c: B takes expireBy from the adopted link, here 30 s before the row's.
  razorpay.addLink({ reference_id: adopted.id + ':1', amount: adopted.subtotalPaise + 3000, expire_by: expireBy.getTime() / 1000 - 30 })
  // A link for another amount, past its expire_by, or later than the row planned is never adopted.
  const odd = razorpay.addLink({ reference_id: wrong.id + ':1', amount: 1, expire_by: expireBy.getTime() / 1000 })
  const lapsed = razorpay.addLink({ reference_id: stale.id + ':1', amount: stale.subtotalPaise + 3000, expire_by: lapsedBy.getTime() / 1000 })
  const longer = razorpay.addLink({ reference_id: later.id + ':1', amount: later.subtotalPaise + 3000, expire_by: expireBy.getTime() / 1000 + 60 })
  await sweepUntil(async () => (await order(adopted.id)).quoteState === 'QUOTED' && (await states(wrong.id))[0][1] === 'FAILED'
    && (await states(stale.id))[0][1] === 'FAILED' && (await states(later.id))[0][1] === 'FAILED')
  assert.deepEqual(await states(adopted.id), [[1, 'ACTIVE']])
  const linkExpiry = expireBy.getTime() - 30_000
  const adoptedRow = await db.deliveryQuote.findFirst({ where: { orderId: adopted.id, version: 1 } })
  const adoptedOrder = await order(adopted.id)
  assert.deepEqual([adoptedRow.expireBy.getTime(), adoptedOrder.heldUntil.getTime(), adoptedOrder.expiresAt.getTime()],
    [linkExpiry, linkExpiry + 10 * minute, linkExpiry + 30 * minute])
  assert.ok(razorpay.calls.some(item => item.path === 'payment_links/' + linkFor(adopted.id, 1).id + '/notify_by/sms'))
  assert.deepEqual(await states(missing.id), [[1, 'FAILED']])
  assert.equal(razorpay.links.get(odd.id).status, 'cancelled')
  assert.deepEqual([razorpay.links.get(longer.id).status, (await order(later.id)).quoteState], ['cancelled', 'AWAITING_QUOTE'])
  assert.deepEqual([razorpay.links.get(lapsed.id).status, (await order(stale.id)).quoteState], ['expired', 'AWAITING_QUOTE'])

  now += 25 * hour
  await sweepUntil(async () => (await order(missing.id)).quoteState === 'EXPIRED' && (await order(adopted.id)).quoteState === 'EXPIRED')
  assert.equal((await order(missing.id)).quoteEndReason, 'NOT_CONFIRMED')
  assert.equal((await order(adopted.id)).quoteEndReason, 'LINK_EXPIRED')
  assert.deepEqual(await states(adopted.id), [[1, 'EXPIRED']])
})

test('quote-order WhatsApp messages: one row with each change, each checked again just before it is sent (§7)', async () => {
  // Earlier tests move the clock past a quote's expiry, when 3 December can no longer be ordered.
  now = start
  // A second app whose order routes have WhatsApp and the shop alert on; the admin and payment routes are the same ones.
  const customer = (req, res, next) => {
    res.locals.customerUid = req.get('X-Order-Test-Actor')
    return res.locals.customerUid ? next() : res.sendStatus(401)
  }
  const app = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, customer, () => now, true, undefined, true, true), payments).listen(0, '127.0.0.1')
  await once(app, 'listening')
  const place = async (ticked = true) => {
    const buyer = await newBuyer()
    const response = await fetch('http://127.0.0.1:' + app.address().port + '/api/v1/orders', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Order-Test-Actor': buyer.uid },
      body: JSON.stringify({ address: { recipient: 'Gift Receiver', contact: '+919000079999', street: 'Example Street', city: 'New Delhi',
        state: 'Delhi', pincode: '110001' }, date: '2026-12-03', slotId: 'quote', items: [{ sku, quantity: 1 }], ...(ticked && { whatsappOptIn: true }) }) })
    const body = await response.json()
    assert.equal(response.status, 201, JSON.stringify(body))
    return { buyer, ...body.data }
  }
  // Earlier files may leave due rows behind; this test's sender runs see only its own. Graph is a fake that keeps the calls.
  await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'GAVE_UP', "leaseUntil" = NULL
    WHERE "state" IN ('QUEUED', 'SENDING')`
  const calls = []
  const graph = async (target, init) => {
    calls.push(JSON.parse(init.body))
    return Response.json({ messages: [{ id: 'wamid.R16W' + calls.length }] })
  }
  const sender = whatsAppSender(db, { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'x'.repeat(40) },
    graph, readQuoteMessages({ SHOP_ALERT_WHATSAPP_TO: '+919000070001', WHATSAPP_SHOP_ALERT_TEMPLATE: 'shop_new_quote_order' }), () => now)
  const run = async () => {
    calls.length = 0
    await sender.run()
    return [...calls]
  }
  const by = (sent, template) => sent.filter(call => call.template.name === template)
    .map(call => [call.to, ...call.template.components.find(part => part.type === 'body').parameters.map(parameter => parameter.text)])
  const rows = async id => (await db.commerceNotification.findMany({ where: { orderId: id }, orderBy: { channel: 'asc' } }))
    .map(row => [row.channel, row.state, row.lastError])
  try {
    const [a, b, c, d, e] = [await place(), await place(false), await place(), await place(), await place()]
    assert.deepEqual([(await order(a.id)).whatsappOptInLabel, (await order(b.id)).whatsappOptInLabel], ['wa-v2', null])
    for (const placed of [a, b, c, d, e]) assert.deepEqual(await rows(placed.id), [['WA_SHOP_NEW', 'QUEUED', null]])

    // The shop alert goes to the shop's number with the order, the sweets amount, the PIN and the deadline only.
    const first = await run()
    const alerts = by(first, 'shop_new_quote_order')
    assert.equal(alerts.length, 5)
    for (const placed of [a, b, c, d, e]) {
      assert.deepEqual(alerts.find(alert => alert[1] === placed.id),
        ['919000070001', placed.id, '200', '110001', istTime((await order(placed.id)).heldUntil)])
    }
    assert.ok(!/9000079999|Quote Buyer|Receiver|example\.test/.test(JSON.stringify(first)))

    // A row per quote version for a ticked buyer, none for the unticked one. Only the current version is sent, its link whole.
    assert.equal((await quote(a.id, dateQuote(0))).status, 200)
    assert.equal((await quote(a.id, soonQuote(1))).status, 200)
    for (const placed of [b, d, e]) assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
    const second = await run()
    const replaced = await order(a.id)
    assert.deepEqual(by(second, 'delivery_quote').find(call => call[2] === a.id), ['919000079999', 'Quote', a.id, '200', '40', '240',
      linkFor(a.id, 2).short_url, 'today, within 30 minutes', istTime(replaced.quotes[1].expireBy)])
    assert.deepEqual(by(second, 'delivery_quote').map(call => call[2]).sort(), [a.id, d.id, e.id].sort())
    assert.deepEqual(await rows(a.id), [['WA_QUOTE_1', 'FAILED', 'NOT_ELIGIBLE'], ['WA_QUOTE_2', 'SENT', null], ['WA_SHOP_NEW', 'SENT', null]])
    assert.deepEqual(await rows(b.id), [['WA_SHOP_NEW', 'SENT', null]])

    // Paid and marked as sent: "on its way" with the courier and the tracking number.
    razorpay.pay(linkFor(d.id, 1).id, 'pay_R16W1')
    assert.deepEqual((await quoteAction(d.id, 'check')).body.data, { outcome: 'paid', endedCharge: null })
    const sentOut = await admin('/orders/' + d.id + '/dispatch', { method: 'POST', body: { courier: 'Speed Post', tracking: 'EE123456789IN' } })
    assert.equal(sentOut.status, 200)

    // Ends: the shop's cancel tells the buyer, the buyer's own cancel doesn't, and a recorded capture stops "nothing was charged".
    // A minute on: an end moves heldUntil to the end time, which the window CHECK keeps after createdAt.
    now += minute
    assert.equal((await quoteAction(a.id, 'cancel', { version: 2, reason: 'CUSTOMER_ASKED' })).status, 200)
    assert.equal((await asBuyer(c.buyer, '/orders/' + c.id + '/cancel', { method: 'POST' })).status, 200)
    assert.equal((await quoteAction(e.id, 'cancel', { version: 1, reason: 'NOT_DELIVERABLE' })).status, 200)
    // A payment that reached Razorpay after the cancel, recorded to refund as the capture core records one.
    await db.commerceCapture.create({ data: { providerPaymentId: 'pay_R16W2', orderId: e.id, amountPaise: 26000, currency: 'INR',
      providerCreatedAt: new Date(now), reason: 'QUOTE_SUPERSEDED' } })
    const third = await run()
    assert.deepEqual(by(third, 'sks_order_on_the_way'), [['919000079999', 'Quote', d.id, 'Speed Post', 'EE123456789IN']])
    assert.deepEqual(by(third, 'order_not_completed'), [['919000079999', 'Quote', a.id, 'you asked us to cancel it']])
    assert.deepEqual((await rows(d.id)).filter(row => row[0].startsWith('WA_')),
      [['WA_DISPATCH', 'SENT', null], ['WA_QUOTE_1', 'SENT', null], ['WA_SHOP_NEW', 'SENT', null]])
    assert.deepEqual(await rows(c.id), [['WA_SHOP_NEW', 'SENT', null]])
    assert.deepEqual((await rows(e.id)).find(row => row[0] === 'WA_CLOSED'), ['WA_CLOSED', 'FAILED', 'NOT_ELIGIBLE'])
  } finally {
    await new Promise(resolve => app.close(resolve))
  }
})

// R16-1: a failed attempt must not block every later quote of the order (auditor probes AUDIT-A and AUDIT-B).
test('AUDIT-A: after an attempt fails on a foreign short_url, a changed quote with a new key goes through', async () => {
  now = start
  const placed = await placeOrder(await newBuyer())
  razorpay.shortUrlNext('https://rzp.example.test/i/1')
  const first = await quote(placed.id, dateQuote(0))
  assert.equal(first.status, 503) // the row ends FAILED and the link is cancelled
  const again = await quote(placed.id, dateQuote(0, 7000))
  assert.equal(again.status, 200)
  assert.equal((await states(placed.id)).at(-1)[1], 'ACTIVE')
  // The new attempt takes the next number and its own Razorpay reference; the order's version follows it.
  assert.deepEqual(await states(placed.id), [[1, 'FAILED'], [2, 'ACTIVE']])
  assert.deepEqual([again.body.data.version, (await order(placed.id)).quoteVersion, linkFor(placed.id, 2).amount], [2, 2, 27000])
  assert.equal((await quote(placed.id, soonQuote(2))).status, 200)
  assert.deepEqual(await states(placed.id), [[1, 'FAILED'], [2, 'CANCELLED'], [3, 'ACTIVE']])
})

test('AUDIT-B: after a create Razorpay could not answer, a changed quote with a new key goes through', async () => {
  const placed = await placeOrder(await newBuyer())
  razorpay.down.add('payment_links')
  assert.equal((await quote(placed.id, dateQuote(0))).status, 503) // the row stays CREATING until the resolver fails it
  razorpay.down.clear()
  const again = await quote(placed.id, dateQuote(0, 7000))
  assert.equal(again.status, 200)
  assert.equal((await states(placed.id)).at(-1)[1], 'ACTIVE')
  assert.deepEqual(await states(placed.id), [[1, 'FAILED'], [2, 'ACTIVE']])
})

test('R16-1: after transaction B refuses for stock, a re-quote for a later day goes through', async () => {
  const placed = await placeOrder(await newBuyer())
  // A "soon" quote moves the order to today; the last units go while Razorpay is still making the link.
  const before = await stock()
  razorpay.beforeCreate(() => db.product.updateMany({ where: sweetOf(), data: { stockLeftGrams: 0 } }))
  try {
    const refused = await quote(placed.id, soonQuote(0))
    assert.deepEqual([refused.status, refused.body.error.code], [409, 'STOCK_UNAVAILABLE'])
    assert.deepEqual(await states(placed.id), [[1, 'FAILED']])
    assert.equal(razorpay.links.get(linkFor(placed.id, 1).id).status, 'cancelled')
  } finally {
    await db.product.updateMany({ where: sweetOf(), data: { stockLeftGrams: before * 250 } })
  }
  const later = await quote(placed.id, { deliveryPaise: 6000, send: { kind: 'DATE', date: '2026-12-04' }, version: 0 })
  assert.equal(later.status, 200, JSON.stringify(later.body))
  assert.deepEqual(await states(placed.id), [[1, 'FAILED'], [2, 'ACTIVE']])
  assert.equal((await order(placed.id)).dispatchDate.toISOString().slice(0, 10), '2026-12-04')
})

// R16-2: a failed payment_id lookup is "unknown, retry", never "not ours" (auditor probe AUDIT-C).
test('AUDIT-C: a capture on a replaced link is recorded even when the first payment.captured lookup fails', async () => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  const old = linkFor(placed.id, 1)
  assert.equal((await quote(placed.id, dateQuote(1, 7000))).status, 200)
  // The buyer started paying the old link before its cancel; Razorpay still captures it.
  const late = razorpay.pay(old.id, 'pay_AUDITC' + tag)
  razorpay.down.add('payment_links?payment_id')
  assert.equal((await webhook('payment.captured', { payment: late })).status, 503)
  razorpay.down.clear()
  assert.ok([200, 204].includes((await webhook('payment.captured', { payment: late })).status))
  assert.equal(await capture(late.id), 'QUOTE_SUPERSEDED')
  assert.ok((await toRefund()).toRefund.some(item => item.providerPaymentId === late.id))
})

// R16-2b: past the retry window, a capture nobody could look up is not recorded, so it leaves one line for the owner.
test('R16-2b: after the retry window, a capture whose link lookup failed answers 204 with one unresolved log line', async t => {
  const lines = []
  t.mock.method(console, 'info', line => { try { lines.push(JSON.parse(line)) } catch { /* not a JSON log line */ } })
  const lost = { id: 'pay_R16U1' + tag, order_id: 'order_R16U1' + tag, amount: 100, currency: 'INR', status: 'captured',
    created_at: Math.floor((now - 31 * 60_000) / 1000) }
  razorpay.down.add('payment_links?payment_id')
  try {
    assert.equal((await webhook('payment.captured', { payment: lost })).status, 204)
  } finally {
    razorpay.down.clear()
  }
  assert.equal(await capture(lost.id), undefined)
  assert.deepEqual(lines.filter(line => line.event?.startsWith('payment_webhook')),
    [{ event: 'payment_webhook_unresolved', kind: 'payment.captured', paymentId: lost.id }])
})

test('a quote order with a coupon: sweets after the discount, then the charge, on the card, the link and the message (R17)', async () => {
  now = start
  const code = 'QUOTE' + tag.toUpperCase()
  await db.coupon.create({ data: { code, percentOff: 15, updatedBy: 'fixture-admin' } })
  // Earlier tests may leave due rows behind; this test's sender run sees only its own.
  await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'GAVE_UP', "leaseUntil" = NULL
    WHERE "state" IN ('QUEUED', 'SENDING')`
  const customer = (req, res, next) => {
    res.locals.customerUid = req.get('X-Order-Test-Actor')
    return res.locals.customerUid ? next() : res.sendStatus(401)
  }
  const app = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, customer, () => now, true, undefined, true, true), payments).listen(0, '127.0.0.1')
  await once(app, 'listening')
  try {
    const buyer = await newBuyer()
    const response = await fetch('http://127.0.0.1:' + app.address().port + '/api/v1/orders', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Order-Test-Actor': buyer.uid },
      body: JSON.stringify({ address: { recipient: 'Gift Receiver', contact: '+919000079999', street: 'Example Street', city: 'New Delhi',
        state: 'Delhi', pincode: '110001' }, date: '2026-12-03', slotId: 'quote', items: [{ sku, quantity: 1 }], whatsappOptIn: true,
        couponCode: code.toLowerCase() }) })
    const placed = (await response.json()).data
    assert.equal(response.status, 201)
    // 15% off ₹200 of sweets; the delivery waits for the shop.
    assert.deepEqual([placed.status, placed.subtotalPaise, placed.discountPaise, placed.deliveryPaise, placed.totalPaise, placed.coupon],
      ['AWAITING_QUOTE', 20000, 3000, 0, 17000, { code, percentOff: 15 }])
    const card = (await admin('/delivery-quotes')).body.data.waiting.find(item => item.orderId === placed.id)
    assert.deepEqual([card.subtotalPaise, card.discountPaise, card.coupon], [20000, 3000, { code, percentOff: 15 }])
    // The admin order carries them beside amountPaise, as the buyer's order does.
    const adminView = (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + placed.id,
      { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
    assert.deepEqual([adminView.discountPaise, adminView.coupon, 'discountPaise' in adminView.quote, 'coupon' in adminView.quote],
      [3000, { code, percentOff: 15 }, false, false])
    // The shop's alert names the sweets after the discount (₹170), never the ₹200 before it.
    const calls = []
    const graph = async (_target, init) => {
      calls.push(JSON.parse(init.body))
      return Response.json({ messages: [{ id: 'wamid.R17C' + calls.length }] })
    }
    const sender = whatsAppSender(db, { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'x'.repeat(40) },
      graph, readQuoteMessages({ SHOP_ALERT_WHATSAPP_TO: '+919000070001', WHATSAPP_SHOP_ALERT_TEMPLATE: 'shop_new_quote_order' }), () => now)
    await sender.run()
    const alert = calls.find(call => call.template.name === 'shop_new_quote_order')
    assert.deepEqual(alert.template.components[0].parameters.map(parameter => parameter.text).slice(0, 3), [placed.id, '170', '110001'])

    // A later change to the code never reaches the order: the quote uses the order's own 15%.
    await db.coupon.update({ where: { code }, data: { percentOff: 50 } })
    const sent = await quote(placed.id, dateQuote(0))
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    const link = linkFor(placed.id, 1)
    assert.deepEqual([sent.body.data.totalPaise, link.amount], [23000, 23000])
    const stored = await order(placed.id)
    assert.deepEqual([stored.deliveryPaise, stored.discountPaise, stored.totalPaise], [6000, 3000, 23000])
    const view = (await asBuyer(buyer, '/orders/' + placed.id)).body.data
    assert.deepEqual([view.quote.totalPaise, view.discountPaise, view.totalPaise], [23000, 3000, 23000])

    // The quote message adds up: sweets ₹170 + delivery ₹60 = total ₹230.
    await sender.run()
    const message = calls.find(call => call.template.name === 'delivery_quote')
    assert.deepEqual(message.template.components[0].parameters.map(parameter => parameter.text).slice(1, 5), [placed.id, '170', '60', '230'])

    // The buyer pays the link: the webhook's amount check passes against the discounted total.
    const payment = razorpay.pay(link.id, 'pay_R17C1')
    assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(link.id), payment })).status, 204)
    assert.deepEqual([(await order(placed.id)).paymentState, await capture('pay_R17C1')], ['PAID', 'APPLIED'])
  } finally {
    await new Promise(resolve => app.close(resolve))
  }
})

test('U-2: an ended order names a payment taken anyway, and says once its refund is done', async () => {
  const buyer = await newBuyer()
  const placed = await placeOrder(buyer)
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  assert.equal((await quote(placed.id, dateQuote(1, 5000))).status, 200)
  // The buyer pays the replaced link anyway (a race the shop can't prevent); the shop then cancels the order.
  const old = razorpay.links.get(linkFor(placed.id, 1).id)
  old.status = 'created'
  const late = razorpay.pay(old.id, 'pay_R16U1')
  old.status = 'cancelled'
  assert.equal((await webhook('payment_link.paid', { payment_link: old, payment: late })).status, 204)
  const charged = { amountPaise: 26000, refunded: false }
  // A cancel comes after the order: at the same instant heldUntil would equal createdAt, which the window CHECK refuses.
  now += minute
  const ended = await quoteAction(placed.id, 'cancel', { version: 2, reason: 'NOT_DELIVERABLE' })
  assert.equal(ended.status, 200, JSON.stringify(ended.body))
  assert.deepEqual(ended.body.data.endedCharge, charged)
  assert.deepEqual((await quoteAction(placed.id, 'check')).body.data, { outcome: 'expired', endedCharge: charged })
  const view = (await asBuyer(buyer, '/orders/' + placed.id)).body.data
  assert.deepEqual([view.status, view.quoteEndReason, view.endedCharge], ['CANCELLED', 'NOT_DELIVERABLE', charged])
  const adminOrder = async () => (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + placed.id,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
  assert.deepEqual((await adminOrder()).endedCharge, charged)
  // Refunded in full: every answer says so.
  assert.equal((await refund({ orderId: placed.id, reason: 'DUPLICATE_CHARGE', amountPaise: 26000, providerPaymentId: 'pay_R16U1' })).status, 201)
  const refunded = { amountPaise: 26000, refunded: true }
  assert.deepEqual((await asBuyer(buyer, '/orders/' + placed.id)).body.data.endedCharge, refunded)
  assert.deepEqual((await adminOrder()).endedCharge, refunded)
})

test('I-1: a quote whose row another attempt took over leaves the link for that attempt to adopt', async () => {
  const placed = await placeOrder(await newBuyer())
  // While Razorpay makes the link, another attempt takes the row over with a new lease token.
  razorpay.beforeCreate(() => db.deliveryQuote.updateMany({ where: { orderId: placed.id, state: 'CREATING' }, data: { leaseToken: randomUUID() } }))
  assert.equal((await quote(placed.id, dateQuote(0))).body.error.code, 'QUOTE_IN_PROGRESS')
  const link = linkFor(placed.id, 1)
  assert.equal(razorpay.links.get(link.id).status, 'created')
  // That attempt's lease runs out; the sweep adopts the same link, which was never cancelled.
  await db.deliveryQuote.updateMany({ where: { orderId: placed.id, state: 'CREATING' }, data: { leaseUntil: new Date(Date.now() - minute) } })
  await sweepUntil(async () => (await order(placed.id)).quoteState === 'QUOTED')
  const [row] = (await order(placed.id)).quotes
  assert.deepEqual([row.state, row.linkId, razorpay.links.get(link.id).status], ['ACTIVE', link.id, 'created'])
})

test('I-3: a buyer who cancels while a link create is unanswered gets no Pay link: the row fails and the link is cancelled', async () => {
  const buyer = await newBuyer()
  const placed = await placeOrder(buyer)
  razorpay.loseNextCreate()
  assert.equal((await quote(placed.id, dateQuote(0))).body.error.code, 'PAYMENT_LINK_UNAVAILABLE')
  const link = linkFor(placed.id, 1)
  await db.deliveryQuote.updateMany({ where: { orderId: placed.id, state: 'CREATING' }, data: { leaseUntil: new Date(Date.now() - minute) } })
  now += minute
  const cancelled = await asBuyer(buyer, '/orders/' + placed.id + '/cancel', { method: 'POST' })
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
  assert.equal(razorpay.calls.some(item => item.path.startsWith('payment_links/' + link.id + '/notify_by/')), false)
  assert.deepEqual([await states(placed.id), razorpay.links.get(link.id).status, (await order(placed.id)).quoteState],
    [[[1, 'FAILED']], 'cancelled', 'CANCELLED'])
})

test('readyToSend lists paid FIXED orders too, at most 100, while its count is the full number', async t => {
  const buyer = await newBuyer()
  const { id: customerId } = await db.customer.findUniqueOrThrow({ where: { firebaseUid: buyer.uid } })
  const before = (await admin('/delivery-quotes')).body.data.counts.readyToSend
  // 101 FIXED orders (no quoteState), paid before any other test's, so they fill the list.
  const paidAt = index => new Date(Date.UTC(2026, 0, 1, 0, 0, index))
  const ids = Array.from({ length: 101 }, () => randomUUID())
  await db.commerceOrder.createMany({ data: ids.map((id, index) => ({ id, customerId, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64),
    dispatchDate: new Date('2026-12-03'), deliverySlot: 'morning', deliveryAddress: { city: 'Chennai', pincode: '600001' },
    subtotalPaise: 20000, deliveryPaise: 5000, totalPaise: 25000, createdAt: new Date(now), heldUntil: new Date(now + hour),
    expiresAt: new Date(now + 2 * hour),
    paymentState: 'PAID', paidAt: paidAt(index) })) })
  // Sent once checked, so later lists are as before.
  t.after(() => db.commerceOrder.updateMany({ where: { id: { in: ids } }, data: { dispatchedAt: new Date(), courierName: 'Fixture' } }))
  const { counts, readyToSend } = (await admin('/delivery-quotes')).body.data
  assert.equal(counts.readyToSend, before + 101)
  assert.equal(readyToSend.length, 100)
  assert.deepEqual(readyToSend.map(item => item.orderId), ids.slice(0, 100))
  assert.deepEqual([readyToSend[0].totalPaise, readyToSend[0].city, readyToSend[0].zoneName], [25000, 'Chennai', null])
})

test('an offer on a quote order: the shop sets the charge, the coupon skips the box, and the link pays it (R19)', async () => {
  now = start
  const code = 'BOX' + tag.toUpperCase()
  await db.coupon.create({ data: { code, percentOff: 10, updatedBy: 'fixture-admin' } })
  const box = await db.specialOffer.create({ data: { kind: 'special', title: 'Quote fixture box ' + tag, description: 'd', details: 'x',
    basePricePaise: 75000, published: true } })
  const buyer = await newBuyer()
  const place = items => asBuyer(buyer, '/orders', { method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
    body: { address: { recipient: 'Gift Receiver', contact: '+919000079999', street: 'Example Street', city: 'New Delhi', state: 'Delhi',
      pincode: '110001' }, date: '2026-12-03', slotId: 'quote', items, couponCode: code } })

  // Sweets ₹200 less 10%, plus the ₹750 box at full price; the delivery waits for the shop.
  const placed = await place([{ sku, quantity: 1 }, { sku: 'OFFER-' + box.id, quantity: 1 }])
  assert.equal(placed.status, 201, JSON.stringify(placed.body))
  const mixed = placed.body.data
  assert.deepEqual([mixed.status, mixed.subtotalPaise, mixed.discountPaise, mixed.deliveryPaise, mixed.totalPaise],
    ['AWAITING_QUOTE', 95000, 2000, 0, 93000])
  // The shop's card and the admin order show the box beside the sweets.
  const card = (await admin('/delivery-quotes')).body.data.waiting.find(item => item.orderId === mixed.id)
  assert.deepEqual(card.items, [{ name: 'Quote fixture sweet', weight: 250, quantity: 1 }, { name: 'Quote fixture box ' + tag, weight: null, quantity: 1 }])
  const adminView = (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + mixed.id,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
  assert.deepEqual(adminView.quote.lines.at(-1), { sku: 'OFFER-' + box.id, name: 'Quote fixture box ' + tag, weight: 'Offer box', quantity: 1, totalPaise: 75000 })
  // The quote keeps the coupon off the box: ₹180 + ₹750 + ₹60.
  const units = await stock(days[1])
  const sent = await quote(mixed.id, dateQuote(0))
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  const link = linkFor(mixed.id, 1)
  assert.deepEqual([sent.body.data.totalPaise, link.amount], [99000, 99000])
  const payment = razorpay.pay(link.id, 'pay_R19M' + tag.slice(0, 4))
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(link.id), payment })).status, 204)
  assert.equal((await order(mixed.id)).paymentState, 'PAID')
  assert.equal(await stock(days[1]), units - 1)

  // A box alone on a quote order has no stock to check: the quote goes through (it used to be STOCK_UNAVAILABLE) and pays.
  const alone = await asBuyer(buyer, '/orders', { method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
    body: { address: { recipient: 'Gift Receiver', contact: '+919000079999', street: 'Example Street', city: 'New Delhi', state: 'Delhi',
      pincode: '110001' }, date: '2026-12-03', slotId: 'quote', items: [{ sku: 'OFFER-' + box.id, quantity: 2 }] } })
  assert.equal(alone.status, 201, JSON.stringify(alone.body))
  const boxes = alone.body.data
  assert.deepEqual([boxes.subtotalPaise, boxes.totalPaise], [150000, 150000])
  const sentAlone = await quote(boxes.id, dateQuote(0, 8000))
  assert.equal(sentAlone.status, 200, JSON.stringify(sentAlone.body))
  const linkAlone = linkFor(boxes.id, 1)
  assert.equal(linkAlone.amount, 158000)
  const paid = razorpay.pay(linkAlone.id, 'pay_R19A' + tag.slice(0, 4))
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(linkAlone.id), payment: paid })).status, 204)
  assert.deepEqual([(await order(boxes.id)).paymentState, (await order(boxes.id)).payment.state], ['PAID', 'CAPTURED'])
  assert.equal(await stock(days[1]), units - 1)
})

test('closing: no new orders or quotes, a link paid during closing is recorded, the sweep cancels open links, refunds stay', async t => {
  const buyer = await newBuyer()
  const paidDuring = await placeOrder(buyer)
  const unpaid = await placeOrder(await newBuyer())
  const waiting = await placeOrder(await newBuyer())
  const stuck = await placeOrder(await newBuyer())
  for (const placed of [paidDuring, unpaid, stuck]) assert.equal((await quote(placed.id, soonQuote(0))).status, 200)
  await useShop(t, 'live', true)

  const refusedOrder = await orderRequest(buyer)
  assert.deepEqual([refusedOrder.status, refusedOrder.body.error.code], [503, 'CHECKOUT_CLOSED'])
  const refusedQuote = await quote(waiting.id, soonQuote(0))
  assert.deepEqual([refusedQuote.status, refusedQuote.body.error.code], [503, 'CHECKOUT_CLOSED'])

  // A buyer pays an open link while the shop is closing: the webhook still applies it, never lost and never 404.
  const link = linkFor(paidDuring.id, 1)
  const payment = razorpay.pay(link.id, 'pay_R16CLOSE1')
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(link.id), payment })).status, 204)
  assert.deepEqual([(await order(paidDuring.id)).paymentState, await capture('pay_R16CLOSE1')], ['PAID', 'APPLIED'])

  // The sweep cancels the link nobody paid; the order then waits out its heldUntil like any order with no live link.
  const open = linkFor(unpaid.id, 1)
  // A link Razorpay will not cancel stays payable and does not hold up the rest (auditor CL-L2).
  const refusing = 'payment_links/' + linkFor(stuck.id, 1).id + '/cancel'
  razorpay.down.add(refusing)
  t.after(() => razorpay.down.delete(refusing))
  await sweepUntil(async () => razorpay.links.get(open.id).status === 'cancelled')
  assert.deepEqual(await states(unpaid.id), [[1, 'CANCELLED']])
  assert.deepEqual(await states(stuck.id), [[1, 'ACTIVE']])
  // Refunds stay mounted while closing.
  const refused = await refund({ orderId: paidDuring.id, reason: 'DUPLICATE_CHARGE', amountPaise: 100, providerPaymentId: 'pay_R16CLOSE404' })
  assert.equal(refused.body.error.code, 'PAYMENT_UNAVAILABLE')
})

// Points the helpers at a second shop on the same database, Razorpay fake and webhook secret, with a fake key of the
// given mode (payments-golive-spec §3), until the test ends.
async function useShop(t, mode, closing) {
  const customer = (req, res, next) => {
    const uid = req.get('X-Order-Test-Actor')
    if (!uid) return res.sendStatus(401)
    res.locals.customerUid = uid
    next()
  }
  const shopAdmin = (req, res, next) => {
    if (req.get('X-Order-Test-Admin') !== 'fixture-admin') return res.sendStatus(403)
    res.locals.adminUid = 'fixture-admin'
    next()
  }
  const shopPayments = commercePaymentRoutes(db, customer, { keyId: 'rzp_' + mode + '_fixture', keySecret: randomUUID(), webhookSecret, mode },
    razorpay.request, () => now, shopAdmin, closing)
  const shop = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    customerOrderRoutes(db, customer, () => now, true, undefined, false, false, undefined, closing), shopPayments).listen(0, '127.0.0.1')
  await once(shop, 'listening')
  const openApi = api, openPayments = payments
  api = 'http://127.0.0.1:' + shop.address().port + '/api/v1'
  payments = shopPayments
  t.after(async () => {
    api = openApi
    payments = openPayments
    await new Promise(resolve => shop.close(resolve))
  })
}

test('live mode (§3.5): a capture not ours is 204, ours is 503 inside 30 minutes and 204 after, a bad signature is 400', async t => {
  const placed = await placeOrder(await newBuyer())
  assert.equal((await quote(placed.id, dateQuote(0))).status, 200)
  await useShop(t, 'live', false)
  const stranger = { id: 'pay_R16LIVE0', order_id: 'order_R16LIVE0', amount: 100, currency: 'INR', status: 'captured',
    created_at: Math.floor(now / 1000) }
  assert.equal((await webhook('payment.captured', { payment: stranger })).status, 204)
  assert.equal(await capture('pay_R16LIVE0'), undefined)

  const link = linkFor(placed.id, 1)
  const payment = razorpay.pay(link.id, 'pay_R16LIVE1')
  const unreachable = ['payment_links/' + link.id, 'payments/pay_R16LIVE1']
  for (const path of unreachable) razorpay.down.add(path)
  t.after(() => { for (const path of unreachable) razorpay.down.delete(path) })
  const entities = { payment_link: razorpay.links.get(link.id), payment }
  assert.equal((await webhook('payment_link.paid', entities)).status, 503)
  now += 31 * minute
  assert.equal((await webhook('payment_link.paid', entities)).status, 204)
  assert.equal(await capture('pay_R16LIVE1'), 'UNVERIFIED')

  const unsigned = JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: Math.floor(now / 1000),
    payload: { payment: { entity: stranger } } })
  assert.equal((await deliver(unsigned, 'evt' + randomUUID().replaceAll('-', ''), '0'.repeat(64))).status, 400)
})

test('order stages: after every quote, link, cancel and refund above, the admin stage filter still agrees', async () => {
  await stagesAgree()
})

test('courier charge: the shop sends the courier fee plus 3 % on its own link, and paying it never touches the sweets payment', async () => {
  const placed = await placeOrder(await newBuyer())
  const send = (id, body) => admin('/orders/' + id + '/delivery-charge', { method: 'POST', body })
  const refused = (id, body) => send(id, body).then(answer => [answer.status, answer.body.error?.code])
  const adminOrder = async id => (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + id,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id }, include: { payment: true } })
  // Not paid yet: refused before Razorpay; bad input and unknown orders too.
  let calls = razorpay.calls.length
  assert.deepEqual(await refused(placed.id, { courierRupees: 100 }), [409, 'NOT_PAID'])
  for (const body of [{}, { courierRupees: 0 }, { courierRupees: 5001 }, { courierRupees: 1.5 }, { courierRupees: '100' },
    { courierRupees: 100, amountPaise: 1 }]) assert.equal((await send(placed.id, body)).status, 400, JSON.stringify(body))
  assert.deepEqual(await refused(randomUUID(), { courierRupees: 100 }), [404, 'ORDER_NOT_FOUND'])
  assert.equal(razorpay.calls.length, calls)
  // Delivery paid together with the sweets: no second charge, and Razorpay is not asked.
  const together = await placeOrder(await newBuyer())
  await db.commerceOrder.update({ where: { id: together.id }, data: { paymentState: 'PAID', paidAt: new Date(now), quoteState: null, deliveryPaise: 7000,
    totalPaise: { increment: 7000 } } })
  assert.deepEqual(await refused(together.id, { courierRupees: 100 }), [409, 'DELIVERY_ALREADY_PAID'])
  assert.equal(razorpay.calls.length, calls)
  // Sweets paid (set here; the paid flow is tested above). ₹100 → ₹103 on a fresh link.
  await db.commerceOrder.update({ where: { id: placed.id }, data: { paymentState: 'PAID', paidAt: new Date(now) } })
  const sweets = await row(placed.id)
  // A refusal changes nothing, and the admin reads Razorpay's own words (31 Dec: the first live link got a 400).
  razorpay.refuseCreates('Fixture refusal 42')
  const no = await send(placed.id, { courierRupees: 100 })
  razorpay.refuseCreates()
  assert.deepEqual([no.status, no.body.error.code, no.body.error.message.endsWith(' Razorpay says: "Fixture refusal 42"')], [503, 'PAYMENT_LINK_UNAVAILABLE', true])
  assert.deepEqual(await row(placed.id), sweets)
  // Razorpay may take longer than the 2 s of the other calls to make a link.
  razorpay.slow.set('payment_links', 2_500)
  const first = await send(placed.id, { courierRupees: 100 })
  razorpay.slow.delete('payment_links')
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const linkOf = answer => [...razorpay.links.values()].find(link => link.short_url === answer.body.data.shortUrl)
  const firstLink = linkOf(first)
  assert.deepEqual([first.body.data, firstLink.amount], [{ courierPaise: 10000, amountPaise: 10300, shortUrl: firstLink.short_url, status: 'SENT' }, 10300])
  assert.match(firstLink.reference_id, /^dc-[0-9a-f]{32}$/)
  assert.deepEqual(razorpay.calls.findLast(call => call.path === 'payment_links').body.customer, { name: 'Customer' }, 'a name, as Razorpay asks, but not the buyer\'s')
  // Sent again, ₹85 → ₹87.55, rounded up to ₹88: the open link is cancelled first.
  const second = await send(placed.id, { courierRupees: 85 })
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.deepEqual([second.status, second.body.data.courierPaise, second.body.data.amountPaise], [200, 8500, 8800])
  const secondLink = linkOf(second)
  assert.deepEqual([razorpay.links.get(firstLink.id).status, secondLink.amount], ['cancelled', 8800])
  const sent = await row(placed.id)
  assert.deepEqual([sent.deliveryChargeStatus, sent.deliveryChargePaise, sent.deliveryLinkId, sent.deliveryLinkUrl, sent.deliveryPaidAt],
    ['SENT', 8800, secondLink.id, secondLink.short_url, null])
  // The admin's order shows it beside the buyer's phone, for the WhatsApp message.
  const shown = await adminOrder(placed.id)
  assert.deepEqual([shown.deliveryChargeStatus, shown.deliveryChargePaise, shown.deliveryLinkUrl, shown.deliveryPaidAt, shown.quote.customer.contact],
    ['SENT', 8800, secondLink.short_url, null, '+919000079999'])
  // A late event for the cancelled link changes nothing.
  assert.equal((await webhook('payment_link.cancelled', { payment_link: razorpay.links.get(firstLink.id) })).status, 204)
  assert.equal((await row(placed.id)).deliveryChargeStatus, 'SENT')
  // The buyer pays: PAID once however often Razorpay says so, and the sweets order and payment stay as they were.
  const payment = razorpay.pay(secondLink.id, 'pay_DC1')
  const paid = await webhook('payment_link.paid', { payment_link: razorpay.links.get(secondLink.id), payment })
  assert.equal(paid.status, 204)
  const done = await row(placed.id)
  assert.deepEqual([done.deliveryChargeStatus, done.deliveryPaidAt?.getTime(), done.paymentState, done.totalPaise, JSON.stringify(done.payment)],
    ['PAID', now, 'PAID', sweets.totalPaise, JSON.stringify(sweets.payment)])
  now += 60_000
  assert.equal((await deliver(paid.body, paid.eventId)).status, 204)
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(secondLink.id), payment })).status, 204)
  assert.equal((await webhook('payment.captured', { payment })).status, 204)
  assert.equal((await row(placed.id)).deliveryPaidAt.getTime(), done.deliveryPaidAt.getTime())
  assert.equal((await adminOrder(placed.id)).deliveryChargeStatus, 'PAID')
  // Paid: refused, and nothing more reaches Razorpay.
  calls = razorpay.calls.length
  assert.deepEqual(await refused(placed.id, { courierRupees: 100 }), [409, 'DELIVERY_ALREADY_PAID'])
  assert.equal(razorpay.calls.length, calls)
  assert.deepEqual((await db.adminAuditEvent.findMany({ where: { action: 'Delivery charge sent', reference: placed.id } }))
    .map(event => event.detail).sort(), ['courier ₹100, buyer pays 10300 paise', 'courier ₹85, buyer pays 8800 paise'])
})

test('a paid courier link is found without the webhook, once; an open, expired or failing one changes nothing', async t => {
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id } })
  async function withLink() {
    const { id } = await placeOrder(await newBuyer())
    await db.commerceOrder.update({ where: { id }, data: { paymentState: 'PAID', paidAt: new Date(now) } })
    const sent = await admin('/orders/' + id + '/delivery-charge', { method: 'POST', body: { courierRupees: 200 } })
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    return { id, link: (await row(id)).deliveryLinkId }
  }
  const [paid, open, expired, failing, both] = [await withLink(), await withLink(), await withLink(), await withLink(), await withLink()]
  const paying = link => razorpay.pay(link, 'pay_DC' + randomUUID().replaceAll('-', '').slice(0, 12))
  assert.ok(await db.commerceOrder.count({ where: { deliveryChargeStatus: 'SENT' } }) <= 10, 'one round asks about every open link here')
  const lines = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')) })

  paying(paid.link)
  razorpay.links.get(expired.link).status = 'expired'
  const calls = razorpay.calls.length
  razorpay.down.add('payment_links/' + failing.link)
  const counts = await payments.sweep()
  razorpay.down.delete('payment_links/' + failing.link)
  assert.deepEqual([counts.courierPaid, counts.failed], [1, 1])
  for (const { link } of [paid, open, expired, failing]) assert.ok(razorpay.calls.slice(calls).some(call => call.method === 'GET' && call.path === 'payment_links/' + link), 'each link was asked about')
  const found = await row(paid.id)
  assert.deepEqual([found.deliveryChargeStatus, found.deliveryPaidAt.getTime()], ['PAID', now])
  for (const { id, link } of [open, expired, failing]) {
    const { deliveryChargeStatus, deliveryLinkId, deliveryPaidAt } = await row(id)
    assert.deepEqual([deliveryChargeStatus, deliveryLinkId, deliveryPaidAt], ['SENT', link, null])
  }

  // The webhook twice and two sweeps at the same time: paid once, and one email to the shop.
  const payment = paying(both.link)
  const event = () => webhook('payment_link.paid', { payment_link: razorpay.links.get(both.link), payment })
  const [first, second, ...sweeps] = await Promise.all([event(), event(), payments.sweep(), payments.sweep()])
  assert.deepEqual([first.status, second.status], [204, 204])
  assert.ok(sweeps[0].courierPaid + sweeps[1].courierPaid <= 1)
  const once = await row(both.id)
  assert.equal(once.deliveryChargeStatus, 'PAID')
  now += 60_000
  assert.equal((await event()).status, 204)
  assert.equal((await payments.sweep()).courierPaid, 0)
  assert.equal((await row(both.id)).deliveryPaidAt.getTime(), once.deliveryPaidAt.getTime())
  // The email's 24 hours run on the database's clock, not the suite's.
  await db.commerceOrder.update({ where: { id: both.id }, data: { deliveryPaidAt: new Date() } })
  const mails = []
  const mail = orderEmailSender(db, readOrderEmail({ RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test' }),
    async (_target, init) => { mails.push(JSON.parse(init.body).subject); return Response.json({ id: 'mail' }) })
  await mail.run()
  assert.equal((await event()).status, 204)
  await payments.sweep()
  await mail.run()
  // Only this order’s emails count: on a shared database other files’ paid orders get theirs too.
  const number = both.id.slice(0, 8).toUpperCase()
  assert.deepEqual(mails.filter(subject => subject.endsWith(number)), ['Delivery charge paid: ' + number])
  for (const line of lines) for (const { id, link } of [paid, open, expired, failing, both]) assert.ok(!line.includes(link) && !line.includes(id) && !line.includes('rzp.io'), line)
})

test('the admin page’s quiet read shows a paid courier link at once; any other read asks Razorpay nothing', async () => {
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id } })
  async function withLink() {
    const { id } = await placeOrder(await newBuyer())
    await db.commerceOrder.update({ where: { id }, data: { paymentState: 'PAID', paidAt: new Date(now) } })
    assert.equal((await admin('/orders/' + id + '/delivery-charge', { method: 'POST', body: { courierRupees: 41 } })).status, 200)
    const path = 'payment_links/' + (await row(id)).deliveryLinkId
    return { id, link: path.slice(14), path, asked: () => razorpay.calls.filter(call => call.method === 'GET' && call.path === path).length }
  }
  const pay = ({ link }) => razorpay.pay(link, 'pay_DC' + randomUUID().replaceAll('-', '').slice(0, 12))
  const read = async (path, quiet) => {
    const response = await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders' + path,
      { headers: { 'X-Order-Test-Admin': 'fixture-admin', ...(quiet && { 'X-SKS-Quiet': quiet }) } })
    assert.equal(response.status, 200)
    return (await response.json()).data
  }
  const one = async ({ id }, quiet = '1') => (await read('/' + id, quiet)).deliveryChargeStatus
  // By its number: on a shared database other files' orders are in the list too.
  const listed = async ({ id }, quiet = '1') => (await read('?q=' + id.slice(0, 8), quiet)).find(order => order.reference === id).deliveryChargeStatus

  const order = await withLink()
  pay(order)
  for (const look of [one, listed]) for (const quiet of [null, '0']) assert.equal(await look(order, quiet), 'SENT')
  assert.equal(order.asked(), 0)
  assert.equal(await listed(order), 'PAID')
  assert.deepEqual([order.asked(), (await row(order.id)).deliveryPaidAt.getTime()], [1, now])
  assert.equal((await payments.sweep()).courierPaid, 0)
  // The shop's email comes as it does after the sweep. Its 24 hours run on the database's clock, not the suite's.
  await db.commerceOrder.update({ where: { id: order.id }, data: { deliveryPaidAt: new Date() } })
  const mails = []
  await orderEmailSender(db, readOrderEmail({ RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test' }),
    async (_target, init) => { mails.push(JSON.parse(init.body).subject); return Response.json({ id: 'mail' }) }).run()
  const number = order.id.slice(0, 8).toUpperCase()
  assert.deepEqual(mails.filter(subject => subject.endsWith(number)), ['Delivery charge paid: ' + number])

  // Asked once in 15 seconds, by both routes together; paid in between, the next round shows it.
  const later = await withLink()
  assert.deepEqual([await one(later), await listed(later), later.asked()], ['SENT', 'SENT', 1])
  pay(later)
  now += 14_999
  assert.deepEqual([await one(later), later.asked()], ['SENT', 1])
  now += 1
  assert.deepEqual([await one(later), later.asked()], ['PAID', 2])

  // Razorpay down or slow: the stored state, within the 2 seconds.
  const waiting = await withLink()
  pay(waiting)
  razorpay.down.add(waiting.path)
  assert.equal(await one(waiting), 'SENT')
  razorpay.down.delete(waiting.path)
  now += 15_000
  razorpay.slow.set(waiting.path, 20_000)
  const started = Date.now()
  assert.equal(await one(waiting), 'SENT')
  assert.ok(Date.now() - started < 5_000)
  razorpay.slow.delete(waiting.path)

  // An order that is only the start of the next page is not asked about. A day of its own, so no other order is in the list.
  const next = await withLink()
  const day = n => new Date(Date.UTC(2001, 0, 1, 6, n))
  await db.commerceOrder.update({ where: { id: next.id }, data: { createdAt: day(0) } })
  const copy = Object.fromEntries(Object.entries(await row(next.id)).filter(([, value]) => value !== null))
  const newer = Array.from({ length: 20 }, (_, n) => ({ ...copy, id: randomUUID(), idempotencyKey: randomUUID(), createdAt: day(n + 1),
    deliveryChargeStatus: 'NONE', deliveryChargePaise: null, deliveryLinkId: null, deliveryLinkUrl: null }))
  await db.commerceOrder.createMany({ data: newer })
  const page = await read('?from=2001-01-01&to=2001-01-01', '1')
  assert.deepEqual([page.length, page.some(order => order.reference === next.id), next.asked()], [20, false, 0])
  await db.commerceOrder.deleteMany({ where: { id: { in: newer.map(order => order.id) } } })

  // An expired link changes nothing, and a cancelled order is not asked about.
  const expired = await withLink()
  razorpay.links.get(expired.link).status = 'expired'
  assert.deepEqual([await one(expired), (await row(expired.id)).deliveryPaidAt, expired.asked()], ['SENT', null, 1])
  const gone = await withLink()
  await db.commerceOrder.update({ where: { id: gone.id }, data: { cancelledAt: new Date(now), cancelReason: 'customer' } })
  assert.deepEqual([await one(gone), gone.asked()], ['SENT', 0])

  // At most 10 of a page's links in one read.
  const many = []
  for (let n = 0; n < 11; n++) many.push(await withLink())
  assert.equal(await payments.askCharges(many.map(item => item.link)), false)
  assert.equal(many.filter(item => item.asked()).length, 10)
  // Later tests count the sweep's open links.
  await db.commerceOrder.updateMany({ where: { id: { in: [waiting, next, expired, gone, ...many].map(item => item.id) } }, data: { deliveryChargeStatus: 'NONE', deliveryLinkUrl: null } })
})

test('"on the way" can be sent again for an order already marked as sent: one new email per click, and nothing when none can go', async t => {
  const env = { RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' }
  const mails = []
  const sender = customerEmailSender(db, readCustomerMail(readOrderEmail(env), env), async (_target, init) => {
    mails.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) })
    return Response.json({ id: 'mail' })
  })
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id } })
  const mailRow = id => db.commerceNotification.findUnique({ where: { orderId_channel: { orderId: id, channel: 'MAIL_DISPATCH' } } })
  const setMail = (id, data) => db.commerceNotification.update({ where: { orderId_channel: { orderId: id, channel: 'MAIL_DISPATCH' } }, data })
  // Other files' orders share this database, so their emails may go first.
  async function sendMine(id) {
    for (let round = 0; round < 30 && (await mailRow(id)).state === 'QUEUED'; round++) await sender.run()
    const { id: key, state, lastError } = await mailRow(id)
    assert.deepEqual([state, lastError], ['SENT', null])
    return mails.filter(mail => mail.key === key)
  }
  const dispatch = (id, body = {}) => admin('/orders/' + id + '/dispatch', { method: 'POST', body })
  const refused = async (id, body) => { const answer = await dispatch(id, body); return [answer.status, answer.body.error?.code] }
  const audits = id => db.adminAuditEvent.count({ where: { action: 'Order on the way sent again', reference: id } })
  async function paidOrder(fields = {}) {
    const placed = await placeOrder(await newBuyer())
    await db.commerceOrder.update({ where: { id: placed.id }, data: { paymentState: 'PAID', paidAt: new Date(now), ...fields } })
    return placed.id
  }

  // The first send is as before, also with "again". The suite's clock is days ago, so this order has no email row: as one sent before the emails existed.
  const id = await paidOrder({ whatsappOptInAt: new Date(now), whatsappOptInLabel: 'wa-v2' })
  assert.equal((await dispatch(id, { again: 'yes' })).status, 400)
  assert.equal((await dispatch(id, { again: false })).status, 400)
  const first = await dispatch(id, { courier: 'DTDC', tracking: 'WRONG1', again: true })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const sentAt = (await row(id)).dispatchedAt
  const whatsapp = () => db.commerceNotification.findMany({ where: { orderId: id, channel: 'WA_DISPATCH' } })
  const firstWhatsapp = await whatsapp()
  assert.deepEqual([firstWhatsapp.length, await audits(id), await mailRow(id)], [1, 0, null])
  assert.deepEqual(await refused(id, { courier: 'Else' }), [409, 'ALREADY_SENT'])

  // No row yet, then after a sent and after a failed one; the order was sent weeks ago and the email still goes.
  now += 60_000
  const keys = []
  for (const [tracking, before] of [['RIGHT2', undefined], ['RIGHT3', 'SENT'], [undefined, 'FAILED']]) {
    if (before === 'FAILED') await setMail(id, { state: 'FAILED', lastError: 'GAVE_UP' })
    const again = await dispatch(id, { courier: 'DTDC', tracking, again: true })
    assert.deepEqual([again.status, again.body.data], [200, { orderId: id, dispatch: { at: sentAt.toISOString(), courier: 'DTDC', tracking: tracking ?? null } }])
    const saved = await row(id)
    assert.deepEqual([saved.dispatchedAt.getTime(), saved.courierName, saved.trackingNumber], [sentAt.getTime(), 'DTDC', tracking ?? null])
    // While it waits or is on its way, another click changes nothing.
    assert.deepEqual(await refused(id, { courier: 'Else', again: true }), [409, 'MESSAGE_WAITING'])
    await setMail(id, { state: 'SENDING', leaseUntil: new Date(Date.now() + 60_000) })
    assert.deepEqual(await refused(id, { courier: 'Else', again: true }), [409, 'MESSAGE_WAITING'])
    assert.equal((await row(id)).courierName, 'DTDC')
    await setMail(id, { state: 'QUEUED', leaseUntil: null })
    const mine = await sendMine(id)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].subject, 'Your order ' + id.slice(0, 8).toUpperCase() + ' is on the way')
    assert.match(mine[0].text, new RegExp('Tracking number: ' + (tracking ?? 'not available')))
    keys.push(mine[0].key)
  }
  assert.equal(new Set(keys).size, 3, 'a new key each time, or Resend would not send it')
  assert.equal(await audits(id), 3)
  assert.deepEqual(await whatsapp(), firstWhatsapp, 'WhatsApp gets nothing new')

  // Two clicks at the same moment, also when no email row is there yet: one email.
  for (const fresh of [id, await paidOrder()]) {
    if (fresh !== id) assert.equal((await dispatch(fresh)).status, 200)
    const clicks = await Promise.all([dispatch(fresh, { again: true }), dispatch(fresh, { again: true })])
    assert.deepEqual(clicks.map(click => click.status).sort(), [200, 409])
    assert.equal((await sendMine(fresh)).length, 1)
  }
  // The 24 hours run from the click: a day later a waiting one is given up.
  assert.equal((await dispatch(id, { again: true })).status, 200)
  await db.adminAuditEvent.updateMany({ where: { action: 'Order on the way sent again', reference: id }, data: { occurredAt: new Date(Date.now() - 25 * hour) } })
  for (let round = 0; round < 30 && (await mailRow(id)).state === 'QUEUED'; round++) await sender.run()
  assert.equal((await mailRow(id)).lastError, 'GAVE_UP')

  // Nothing can or should go: a plain refusal, and the order, its rows and the log stay as they are.
  const erasedOrder = await paidOrder(), noAddress = await paidOrder(), cancelled = await paidOrder(), refunded = await paidOrder(), unpaid = (await placeOrder(await newBuyer())).id
  for (const order of [erasedOrder, noAddress, cancelled, refunded]) assert.equal((await dispatch(order, { courier: 'DTDC' })).status, 200)
  await db.commerceOrder.update({ where: { id: erasedOrder }, data: { deliveryAddress: { erased: true, state: 'Delhi', pincode: '110001' } } })
  await db.customer.update({ where: { id: (await row(noAddress)).customerId }, data: { email: null } })
  await db.commerceOrder.update({ where: { id: cancelled }, data: { cancelledAt: new Date(now), cancelReason: 'customer' } })
  await db.commerceRefund.create({ data: { orderId: refunded, idempotencyKey: randomUUID(), amountPaise: (await row(refunded)).totalPaise, reason: 'fixture', requestedBy: 'fixture' } })
  for (const [order, code] of [[erasedOrder, 'NO_EMAIL'], [noAddress, 'NO_EMAIL'], [cancelled, 'ORDER_CANCELLED'], [refunded, 'ORDER_REFUNDED'], [unpaid, 'NOT_PAID']]) {
    assert.deepEqual(await refused(order, { courier: 'Else', again: true }), [409, code])
    assert.deepEqual([(await row(order)).courierName, await mailRow(order), await audits(order)], [order === unpaid ? null : 'DTDC', null, 0], code)
  }
  // Emails off: the same.
  const off = express().use((_req, res, next) => { res.locals.adminUid = 'fixture-admin'; res.locals.requestId = randomUUID(); next() },
    deliveryQuoteAdminRoutes(db, {}, (_req, _res, next) => next(), () => now)).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => off.close(resolve)))
  await once(off, 'listening')
  const answer = await fetch('http://127.0.0.1:' + off.address().port + '/orders/' + id + '/dispatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"again":true}' })
  assert.deepEqual([answer.status, (await answer.json()).error], [409, { code: 'NO_EMAIL', message: 'No email can go to this customer: there is no email address, or emails are off. Nothing was changed.' }])
  assert.equal((await mailRow(id)).lastError, 'GAVE_UP')
  // Later tests run the WhatsApp sender on this database.
  await db.commerceNotification.deleteMany({ where: { orderId: id, channel: 'WA_DISPATCH' } })
})

test('courier charge on a refunded order: a full refund cancels the open link, and a paid charge goes back too', async () => {
  const send = (id, rupees) => admin('/orders/' + id + '/delivery-charge', { method: 'POST', body: { courierRupees: rupees } })
  const adminOrder = async id => (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + id,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id } })
  // A paid order with its own captured payment, as the refund flow needs.
  async function paidOrder() {
    const placed = await placeOrder(await newBuyer())
    const suffix = randomUUID().replaceAll('-', '')
    await db.commerceOrder.update({ where: { id: placed.id }, data: { paymentState: 'PAID', paidAt: new Date(now) } })
    await db.commercePayment.create({ data: { orderId: placed.id, providerOrderId: 'order_' + suffix, providerPaymentId: 'pay_' + suffix,
      state: 'CAPTURED', verifiedAt: new Date(now) } })
    return { id: placed.id, totalPaise: (await row(placed.id)).totalPaise }
  }
  const refundOf = (order, amountPaise) => refund({ orderId: order.id, amountPaise, reason: 'CUSTOMER_REQUEST' })

  // An open link: a part refund leaves it; the refund of the rest cancels it at Razorpay and takes it off the order.
  const open = await paidOrder()
  const sent = await send(open.id, 100)
  assert.equal(sent.status, 200, JSON.stringify(sent.body))
  const link = (await row(open.id)).deliveryLinkId
  assert.equal((await refundOf(open, 100)).status, 201)
  assert.deepEqual([(await row(open.id)).deliveryChargeStatus, razorpay.links.get(link).status], ['SENT', 'created'])
  assert.equal((await refundOf(open, open.totalPaise - 100)).status, 201)
  const closed = await row(open.id)
  assert.deepEqual([closed.deliveryChargeStatus, closed.deliveryLinkUrl, closed.deliveryLinkId, razorpay.links.get(link).status],
    ['NONE', null, link, 'cancelled'])
  assert.equal(await db.adminAuditEvent.count({ where: { action: 'Courier link cancelled', reference: open.id } }), 1)
  // A refunded order gets no new link, and Razorpay is not asked.
  const calls = razorpay.calls.length
  const again = await send(open.id, 100)
  assert.deepEqual([again.status, again.body.error?.code, razorpay.calls.length], [409, 'ORDER_REFUNDED', calls])
  assert.equal((await adminOrder(open.id)).courierRefundDue, false)

  // A paid charge stays paid on a full refund, and goes back too.
  const paid = await paidOrder()
  assert.equal((await send(paid.id, 85)).status, 200)
  const paidLink = (await row(paid.id)).deliveryLinkId
  const payment = razorpay.pay(paidLink, 'pay_DC' + randomUUID().replaceAll('-', '').slice(0, 12))
  assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(paidLink), payment })).status, 204)
  assert.equal((await adminOrder(paid.id)).courierRefundDue, false)
  assert.equal((await refundOf(paid, paid.totalPaise)).status, 201)
  const shown = await adminOrder(paid.id)
  assert.deepEqual([shown.deliveryChargeStatus, shown.deliveryChargePaise, shown.courierRefundDue, shown.courierRefundedAt], ['PAID', 8800, false, new Date(now).toISOString()])
})

test('cancel with a refund: once, with the stock, the courier link, the lists and the numbers right, whatever arrives at the same time', async () => {
  const adminRead = async path => (await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin' + path,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id }, include: { refunds: true } })
  async function paidOrder(fields = {}) {
    const buyer = await newBuyer()
    const placed = await placeOrder(buyer)
    const suffix = randomUUID().replaceAll('-', '')
    const { totalPaise } = await db.commerceOrder.update({ where: { id: placed.id }, data: { paymentState: 'PAID', paidAt: new Date(now), ...fields } })
    await db.commercePayment.create({ data: { orderId: placed.id, providerOrderId: 'order_' + suffix, providerPaymentId: 'pay_' + suffix,
      state: 'CAPTURED', verifiedAt: new Date(now) } })
    assert.equal(totalPaise, 20000)
    return { id: placed.id, buyer, seen: async () => (await asBuyer(buyer, '/orders/' + placed.id)).body.data }
  }
  const cancel = (order, amountPaise, by = 'customer', key = randomUUID()) =>
    refund({ orderId: order.id, amountPaise, reason: by === 'customer' ? 'CUSTOMER_REQUEST' : 'ORDER_ISSUE', cancel: by }, key)
  const partRefund = (order, amountPaise) => refund({ orderId: order.id, amountPaise, reason: 'CUSTOMER_REQUEST' })
  const send = order => admin('/orders/' + order.id + '/dispatch', { method: 'POST', body: {} })
  const courier = order => admin('/orders/' + order.id + '/delivery-charge', { method: 'POST', body: { courierRupees: 100 } })
  const refused = async answer => { const { status, body } = await answer; return [status, body.error?.code] }

  // The shop keeps a part. The grams come back once, the open courier link closes, and every reader calls the order cancelled.
  const first = await paidOrder()
  assert.equal((await courier(first)).status, 200)
  const link = (await row(first.id)).deliveryLinkId
  const ready = async order => (await admin('/delivery-quotes')).body.data.readyToSend.some(item => item.orderId === order.id)
  assert.equal(await ready(first), true)
  const before = await stock()
  const key = randomUUID()
  const done = await cancel(first, 14000, 'customer', key)
  assert.deepEqual([done.status, done.body.data.amountPaise, done.body.data.state], [201, 14000, 'PROCESSED'])
  const again = await cancel(first, 14000, 'customer', key)
  assert.deepEqual([again.status, again.body.data.id], [200, done.body.data.id])
  assert.deepEqual(await refused(cancel(first, 14000, 'shop', key)), [409, 'REFUND_CHANGED'])
  assert.deepEqual(await refused(cancel(first, 13000, 'customer', key)), [409, 'REFUND_CHANGED'])
  assert.deepEqual(await refused(refund({ orderId: first.id, amountPaise: 14000, reason: 'CUSTOMER_REQUEST' }, key)), [409, 'REFUND_CHANGED'])
  // Another key: the same cancel gets the stored refund, another amount or side is refused.
  const repeat = await cancel(first, 14000)
  assert.deepEqual([repeat.status, repeat.body.data.id], [200, done.body.data.id])
  for (const other of [cancel(first, 6000), cancel(first, 0), cancel(first, 14000, 'shop')]) assert.deepEqual(await refused(other), [409, 'ALREADY_CANCELLED'])
  assert.equal(await stock(), before + 1)
  const saved = await row(first.id)
  assert.deepEqual([saved.cancelReason, saved.cancelRefundPaise, saved.cancelledAt.getTime(), saved.refunds.length], ['customer_asked', 14000, now, 1])
  assert.deepEqual([saved.deliveryChargeStatus, saved.deliveryLinkUrl, razorpay.links.get(link).status], ['NONE', null, 'cancelled'])
  assert.deepEqual((await db.adminAuditEvent.findMany({ where: { reference: first.id, action: 'Order cancelled' } })).map(event => event.detail), ['sent back ₹140 of ₹200; rule ₹160'])
  assert.equal(await ready(first), false)
  assert.deepEqual(await refused(send(first)), [409, 'ORDER_CANCELLED'])
  assert.deepEqual(await refused(courier(first)), [409, 'ORDER_CANCELLED'])
  const seen = await first.seen()
  assert.deepEqual([seen.stage, seen.cancelledAt, seen.money], ['cancelled', new Date(now).toISOString(),
    { paidPaise: 20000, refundPaise: 14000, keptPaise: 6000, refundState: 'done' }])
  assert.ok(!('refunds' in seen) && !('cancelRefundPaise' in seen))
  const shown = await adminRead('/orders/' + first.id)
  assert.deepEqual([shown.stage, shown.cancel], ['cancelled', { at: new Date(now).toISOString(), reason: 'customer_asked', refundPaise: 14000, keptPaise: 6000, missingPaise: 0 }])
  assert.deepEqual(shown.refunds.map(item => [item.amountPaise, item.state, Object.keys(item).sort().join()]), [[14000, 'PROCESSED', 'amountPaise,createdAt,id,state']])
  // The admin finds it by the order number people see, in either case; other text that looks like one finds nothing.
  const number = first.id.slice(0, 8)
  for (const q of [number, number.toUpperCase()]) assert.ok((await adminRead('/orders?q=' + q)).some(item => item.reference === first.id), q)
  assert.ok(!(await adminRead('/orders?q=' + number.slice(0, 7))).some(item => item.reference === first.id))
  // The buyer's own cancel route still refuses it.
  assert.equal((await asBuyer(first.buyer, '/orders/' + first.id + '/cancel', { method: 'POST' })).status, 409)

  // Nothing back: no refund row, no call to Razorpay; a repeat gets the first answer, whatever its key.
  const none = await paidOrder()
  const calls = razorpay.calls.length
  for (const status of [201, 200]) {
    const answer = await cancel(none, 0)
    assert.deepEqual([answer.status, answer.body.data], [status, null])
  }
  for (const other of [cancel(none, 100), cancel(none, 0, 'shop')]) assert.deepEqual(await refused(other), [409, 'ALREADY_CANCELLED'])
  assert.deepEqual([(await row(none.id)).refunds.length, razorpay.calls.length], [0, calls])
  assert.deepEqual((await none.seen()).money, { paidPaise: 20000, refundPaise: 0, keptPaise: 20000, refundState: 'done' })

  // Refusals change nothing.
  const unpaid = { id: (await placeOrder(await newBuyer())).id }
  assert.deepEqual(await refused(cancel(unpaid, 0)), [409, 'NOT_PAID'])
  assert.deepEqual(await refused(cancel({ id: randomUUID() }, 100)), [409, 'PAYMENT_UNAVAILABLE'])
  const open = await paidOrder()
  assert.deepEqual(await refused(cancel(open, 20001)), [409, 'REFUND_LIMIT'])
  for (const body of [{ amountPaise: 0 }, { amountPaise: 100, cancel: 'admin' }, { amountPaise: 100, cancel: 'shop', providerPaymentId: 'pay_Fixture1' }, { amountPaise: -1, cancel: 'shop' }]) {
    assert.equal((await refund({ orderId: open.id, reason: 'OTHER', ...body })).status, 400, JSON.stringify(body))
  }
  assert.deepEqual([(await row(open.id)).cancelledAt, (await open.seen()).money], [null, null])

  // A part refund first, then the cancel: the stored amount is the total. The parcel is gone, so its grams stay gone.
  assert.equal((await partRefund(open, 2000)).status, 201)
  assert.deepEqual((await open.seen()).money, { paidPaise: 20000, refundPaise: 2000, keptPaise: null, refundState: 'done' })
  assert.equal((await send(open)).status, 200)
  const sentStock = await stock()
  now += 1000
  // Razorpay does not answer: the cancel is saved, and "Check again" sends the money.
  razorpay.down.add('payments/')
  const lost = await cancel(open, 12000)
  razorpay.down.delete('payments/')
  assert.deepEqual([lost.status, lost.body.data.state, (await open.seen()).money.refundState], [202, 'UNCONFIRMED', 'on_its_way'])
  // A repeat of a cancel never asks Razorpay, even while the refund is unconfirmed.
  const asked = razorpay.calls.length
  const waiting = await cancel(open, 12000)
  assert.deepEqual([waiting.status, waiting.body.data.id, razorpay.calls.length], [202, lost.body.data.id, asked])
  const checked = await admin('/refunds/' + lost.body.data.id + '/check', { method: 'POST' })
  assert.deepEqual([checked.status, checked.body.data.state], [200, 'PROCESSED'])
  assert.deepEqual([(await row(open.id)).cancelRefundPaise, await stock(), (await open.seen()).stage], [14000, sentStock, 'cancelled'])
  // A refund that fails is still owed; a normal refund tries again.
  await db.commerceRefund.update({ where: { id: lost.body.data.id }, data: { state: 'FAILED' } })
  assert.deepEqual((await open.seen()).money, { paidPaise: 20000, refundPaise: 14000, keptPaise: 6000, refundState: 'on_its_way' })
  assert.equal((await adminRead('/orders/' + open.id)).cancel.missingPaise, 12000)
  assert.equal((await partRefund(open, 12000)).status, 201)
  assert.equal((await adminRead('/orders/' + open.id)).cancel.missingPaise, 0)
  assert.deepEqual((await open.seen()).money, { paidPaise: 20000, refundPaise: 14000, keptPaise: 6000, refundState: 'done' })
  assert.deepEqual((await adminRead('/orders/' + open.id)).refunds.map(item => item.state).sort(), ['FAILED', 'PROCESSED', 'PROCESSED'])

  // A paid courier charge goes back too when the parcel was not sent.
  const charged = await paidOrder({ deliveryChargePaise: 10300, deliveryChargeStatus: 'PAID', deliveryPaidAt: new Date(now) })
  assert.equal((await cancel(charged, 16000)).status, 201)
  assert.equal((await db.adminAuditEvent.findFirstOrThrow({ where: { reference: charged.id, action: 'Order cancelled' } })).detail, 'sent back ₹160 of ₹200')
  assert.equal((await adminRead('/orders/' + charged.id)).courierRefundDue, true)
  // Cancel, then the courier link gets paid: Razorpay could not close the link, or the payment was already under way when
  // it did; before or after the parcel went. The money is recorded and shown for refund, never kept silently.
  for (const [closes, isSent] of [[false, false], [true, false], [true, true]]) {
    const paidLate = await paidOrder()
    assert.equal((await courier(paidLate)).status, 200)
    if (isSent) assert.equal((await send(paidLate)).status, 200)
    const lateLink = (await row(paidLate.id)).deliveryLinkId
    if (!closes) razorpay.down.add('payment_links/' + lateLink)
    assert.equal((await cancel(paidLate, 14000)).status, 201)
    razorpay.down.clear()
    assert.deepEqual([(await row(paidLate.id)).deliveryChargeStatus, (await adminRead('/orders/' + paidLate.id)).courierRefundDue], [closes ? 'NONE' : 'SENT', false])
    const payment = razorpay.pay(lateLink, 'pay_DC' + randomUUID().replaceAll('-', '').slice(0, 12))
    assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(lateLink), payment })).status, 204)
    const late = await adminRead('/orders/' + paidLate.id)
    assert.deepEqual([late.deliveryChargeStatus, late.courierRefundDue, late.cancel.refundPaise, late.cancel.keptPaise], ['PAID', true, 14000, 6000])
    // The button sends the money back: the first press stores the time, a second changes nothing.
    const mark = async id => { const { status, body } = await admin('/orders/' + id + '/courier-refunded', { method: 'POST' }); return [status, body] }
    const refundedAt = new Date(now).toISOString()
    const pressed = await mark(paidLate.id)
    assert.deepEqual(pressed, [200, { data: { courierRefundedAt: refundedAt, courierRefundId: [...razorpay.refunds.values()].find(item => item.payment_id === payment.id).id } }])
    now += 1000
    assert.deepEqual(await mark(paidLate.id), [200, { data: { courierRefundedAt: refundedAt, courierRefundId: null } }])
    now -= 1000
    // Razorpay sends the same event again: still refunded.
    assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(lateLink), payment })).status, 204)
    const marked = await adminRead('/orders/' + paidLate.id)
    assert.deepEqual([marked.deliveryChargeStatus, marked.courierRefundDue, marked.courierRefundedAt], ['PAID', false, refundedAt])
    assert.deepEqual((await db.adminAuditEvent.findMany({ where: { action: 'Courier charge refunded', reference: paidLate.id } })).map(event => event.detail), ['₹103, ' + [...razorpay.refunds.values()].find(item => item.payment_id === payment.id).id])
    assert.deepEqual([...razorpay.refunds.values()].filter(item => item.payment_id === payment.id).map(item => item.amount), [10300])
    const [status, body] = await mark(none.id)
    assert.deepEqual([status, body.error.code, (await mark(randomUUID()))[0], (await mark('x'))[0]], [409, 'NOT_DUE', 404, 400])
  }

  // Two admins at once: one cancel. A cancel against "Mark as sent": the grams come back only if it was not sent first.
  // A cancel against a part refund: no deadlock, and never more than was paid.
  for (let round = 0; round < 4; round++) {
    const twice = await paidOrder()
    let left = await stock()
    const both = await Promise.all([cancel(twice, 14000), cancel(twice, 20000, 'shop')])
    assert.deepEqual(both.map(answer => answer.status).sort(), [201, 409])
    assert.deepEqual([(await row(twice.id)).refunds.length, await stock()], [1, left + 1])
    const alike = await paidOrder()
    left = await stock()
    assert.ok((await Promise.all([cancel(alike, 14000), cancel(alike, 14000)])).every(answer => answer.status < 300))
    assert.deepEqual([(await row(alike.id)).refunds.length, await stock()], [1, left + 1])

    const race = await paidOrder()
    left = await stock()
    const [sent, ended] = await Promise.all([send(race), cancel(race, 14000)])
    assert.equal(ended.status, 201)
    assert.ok(sent.status === 200 || sent.body.error.code === 'ORDER_CANCELLED', JSON.stringify(sent.body))
    assert.equal(await stock(), sent.status === 200 ? left : left + 1)

    const mixed = await paidOrder()
    const pair = await Promise.all([partRefund(mixed, 10000), cancel(mixed, 14000)])
    assert.deepEqual(pair.map(answer => answer.status).sort(), [201, 409], JSON.stringify(pair))
    assert.ok((await row(mixed.id)).refunds.reduce((sum, item) => sum + item.amountPaise, 0) <= 20000)
  }
  await stagesAgree()
  now -= 1000
})

test('a paid courier charge that is due back goes back by itself, whole and only once', async t => {
  now += 1000
  const warnings = []
  t.mock.method(console, 'warn', line => { warnings.push(String(line)) })
  const row = id => db.commerceOrder.findUniqueOrThrow({ where: { id }, include: { refunds: true } })
  // An order paid for its sweets (₹200), with its courier charge (₹103) paid on the courier link.
  async function charged({ sent = false } = {}) {
    const buyer = await newBuyer()
    const { id } = await placeOrder(buyer)
    const suffix = randomUUID().replaceAll('-', '')
    await db.commerceOrder.update({ where: { id }, data: { paymentState: 'PAID', paidAt: new Date(now) } })
    await db.commercePayment.create({ data: { orderId: id, providerOrderId: 'order_' + suffix, providerPaymentId: 'pay_' + suffix, state: 'CAPTURED', verifiedAt: new Date(now) } })
    assert.equal((await admin('/orders/' + id + '/delivery-charge', { method: 'POST', body: { courierRupees: 100 } })).status, 200)
    const linkId = (await row(id)).deliveryLinkId
    const payment = razorpay.pay(linkId, 'pay_CB' + suffix.slice(0, 20))
    assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(linkId), payment })).status, 204)
    assert.equal((await row(id)).deliveryChargeStatus, 'PAID')
    if (sent) assert.equal((await admin('/orders/' + id + '/dispatch', { method: 'POST', body: {} })).status, 200)
    return { id, linkId, paymentId: payment.id, sweetsId: 'pay_' + suffix, money: async () => (await asBuyer(buyer, '/orders/' + id)).body.data.money }
  }
  const cancel = (order, amountPaise, by = 'customer') => refund({ orderId: order.id, amountPaise, reason: 'CUSTOMER_REQUEST', cancel: by })
  const press = async order => { const { status, body } = await admin('/orders/' + order.id + '/courier-refunded', { method: 'POST' }); return [status, body.error?.code ?? body.data.courierRefundedAt] }
  const posts = order => razorpay.calls.filter(call => call.method === 'POST' && call.path === 'payments/' + order.paymentId + '/refund')
  // What Razorpay really sent back of the courier payment.
  const back = order => [...razorpay.refunds.values()].filter(item => item.payment_id === order.paymentId && item.status !== 'failed').map(item => item.amount)
  const audits = async order => (await db.adminAuditEvent.findMany({ where: { reference: order.id, action: 'Courier charge refunded' } })).map(event => event.detail)
  // Cancelled while Razorpay can't be asked about the courier link: the cancel stands and the charge stays due.
  async function stillDue() {
    const order = await charged()
    razorpay.down.add('payment_links/' + order.linkId)
    assert.equal((await cancel(order, 16000)).status, 201)
    razorpay.down.clear()
    // The sweep and a repeated webhook never send money.
    await payments.sweep()
    assert.equal((await webhook('payment_link.paid', { payment_link: razorpay.links.get(order.linkId), payment: { id: order.paymentId } })).status, 204)
    assert.deepEqual([(await row(order.id)).deliveryRefundedAt, back(order), await audits(order)], [null, [], []])
    return order
  }
  const at = new Date(now).toISOString()

  // Cancelled by the customer or by the shop before it was sent, or refunded in full while the order goes on.
  for (const end of [order => cancel(order, 16000), order => cancel(order, 20000, 'shop'), order => refund({ orderId: order.id, amountPaise: 20000, reason: 'ORDER_ISSUE' })]) {
    const order = await charged()
    const answer = await end(order)
    assert.equal(answer.status, 201, JSON.stringify(answer.body))
    assert.deepEqual([back(order), (await row(order.id)).deliveryRefundedAt?.toISOString()], [[10300], at])
    const receipt = 'dc-' + order.id.replaceAll('-', '') + '-0'
    assert.deepEqual(posts(order).map(call => [call.body, call.headers['X-Refund-Idempotency']]), [[{ amount: 10300, receipt }, receipt]])
    const money = await order.money()
    assert.deepEqual([money.refundPaise, money.deliveryBackPaise, money.deliveryBackAt], [answer.body.data.amountPaise, 10300, at])
    assert.match((await audits(order)).join(), /^₹103, rfnd_\w+$/)
    // The button afterwards: the same time, and no more money.
    now += 1000
    assert.deepEqual(await press(order), [200, at])
    now -= 1000
    assert.deepEqual([posts(order).length, (await audits(order)).length], [1, 1])
  }

  // It stays: the parcel was sent before the cancel, only a part went back, or Razorpay refused the full refund of an order that goes on.
  const gone = await charged({ sent: true }), part = await charged(), refusedFull = await charged()
  // Later than its charge was paid: the clock stands still here.
  now += 1000
  assert.equal((await cancel(gone, 16000)).status, 201)
  now -= 1000
  assert.equal((await refund({ orderId: part.id, amountPaise: 2000, reason: 'ORDER_ISSUE' })).status, 201)
  razorpay.nextRefund('failed')
  assert.equal((await refund({ orderId: refusedFull.id, amountPaise: 20000, reason: 'ORDER_ISSUE' })).body.data.state, 'FAILED')
  for (const order of [gone, part, refusedFull]) {
    assert.deepEqual([back(order), (await row(order.id)).deliveryRefundedAt, 'deliveryBackPaise' in (await order.money() ?? {})], [[], null, false])
    assert.deepEqual(await press(order), [409, 'NOT_DUE'])
  }
  assert.deepEqual([(await admin('/orders/' + randomUUID() + '/courier-refunded', { method: 'POST' })).body.error.code, (await admin('/orders/x/courier-refunded', { method: 'POST' })).status], ['NOT_FOUND', 400])

  // Two presses at once: one refund, one audit row.
  const twice = await stillDue()
  assert.deepEqual([(await twice.money()).deliveryBackPaise, (await twice.money()).deliveryBackAt], [10300, null])
  assert.deepEqual(await Promise.all([press(twice), press(twice)]), [[200, at], [200, at]])
  assert.deepEqual([posts(twice).length, back(twice), (await audits(twice)).length], [1, [10300], 1])

  // The cancel and a press at once.
  const race = await charged()
  assert.deepEqual([(await Promise.all([cancel(race, 16000), press(race)]))[0].status, (await row(race.id)).deliveryRefundedAt?.toISOString()], [201, at])
  assert.deepEqual([posts(race).length, back(race), (await audits(race)).length], [1, [10300], 1])

  // The answer got lost: nothing is saved, and the next press finds the refund, also while Razorpay's list doesn't show it yet.
  for (const lags of [false, true]) {
    const lost = await stillDue()
    razorpay.nextRefund('lost')
    assert.deepEqual(await press(lost), [503, 'COURIER_REFUND_UNCONFIRMED'])
    assert.deepEqual([(await row(lost.id)).deliveryRefundedAt, await audits(lost)], [null, []])
    razorpay.listLags(lags)
    assert.deepEqual(await press(lost), [200, at])
    // A refund of this hour that the list doesn't show yet is not taken for a failed one.
    assert.equal((await payments.sweep()).courierDueAgain, 0)
    razorpay.listLags(false)
    assert.deepEqual([posts(lost).length, back(lost)], [lags ? 2 : 1, [10300]])
  }

  // Made by hand in Razorpay: all of it is only marked; of a part, only the rest goes.
  const byHand = await stillDue(), partByHand = await stillDue()
  razorpay.addRefund(byHand.paymentId, 10300)
  razorpay.addRefund(partByHand.paymentId, 4000)
  razorpay.addRefund(partByHand.paymentId, 6300, null, 'failed')
  for (const order of [byHand, partByHand]) assert.deepEqual(await press(order), [200, at])
  assert.deepEqual([posts(byHand).length, back(byHand), await audits(byHand)], [0, [10300], ['₹103, already back in Razorpay']])
  assert.deepEqual([posts(partByHand).map(call => call.body.amount), back(partByHand)], [[6300], [4000, 6300]])
  assert.match((await audits(partByHand)).join(), /^₹63 of ₹103, rfnd_/)

  // Razorpay refuses: the admin reads its words, and nothing is saved. After a refund that failed there, the next one gets a new key.
  const poor = await stillDue()
  razorpay.nextRefund('Your account does not have enough balance of 42.')
  const answer = await admin('/orders/' + poor.id + '/courier-refunded', { method: 'POST' })
  assert.deepEqual([answer.status, answer.body.error.code], [409, 'COURIER_REFUND_FAILED'])
  assert.match(answer.body.error.message, /^Razorpay did not send the delivery charge back\. .*enough balance of ##\./)
  razorpay.nextRefund('failed')
  assert.deepEqual(await press(poor), [409, 'COURIER_REFUND_FAILED'])
  assert.deepEqual([(await row(poor.id)).deliveryRefundedAt, await audits(poor)], [null, []])
  assert.deepEqual(await press(poor), [200, at])
  assert.deepEqual([posts(poor).map(call => call.body.receipt.slice(-2)), back(poor)], [['-0', '-0', '-1'], [10300]])

  // A link that doesn't show exactly this one payment: nothing is sent.
  for (const change of [{ amount_paid: 5000 }, { status: 'created', amount_paid: 0, payments: null }, { currency: 'USD' }, { payments: [] }, 'two payments', 'another amount']) {
    const odd = await stillDue()
    const link = razorpay.links.get(odd.linkId)
    if (change === 'two payments') link.payments.push({ ...link.payments[0], payment_id: odd.sweetsId })
    else if (change === 'another amount') razorpay.payments.get(odd.paymentId).amount = 9000
    else Object.assign(link, change)
    assert.deepEqual(await press(odd), [409, 'COURIER_REFUND_FAILED'])
    assert.deepEqual([posts(odd).length, (await row(odd.id)).deliveryRefundedAt], [0, null], JSON.stringify(change))
  }
  // A field in the press is refused before anything is asked.
  const strict = await stillDue()
  assert.equal((await admin('/orders/' + strict.id + '/courier-refunded', { method: 'POST', body: { amountPaise: 1 } })).status, 400)
  assert.equal(posts(strict).length, 0)

  // A refund that fails after Razorpay took it: due again, in the admin's list too, and the next press pays once more with a new key.
  const shown = async order => { const { courierRefundDue, courierRefundedAt, courierRefundId, courierRefundFailed } = await (await fetch('http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin/orders/' + order.id,
    { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json().then(answer => answer.data); return [courierRefundDue, courierRefundedAt, courierRefundId, courierRefundFailed] }
  const bounced = await charged()
  assert.equal((await cancel(bounced, 16000)).status, 201)
  const sentBack = [...razorpay.refunds.values()].find(item => item.payment_id === bounced.paymentId)
  assert.deepEqual(await shown(bounced), [false, at, sentBack.id, false])
  const others = (await db.commerceOrder.findMany({ where: { deliveryRefundedAt: { not: null }, id: { not: bounced.id } }, select: { id: true } })).map(item => item.id)
  await db.commerceOrder.updateMany({ where: { id: { in: others } }, data: { deliveryRefundedAt: new Date(now - 30 * 86_400_000) } })
  now += 2 * hour
  assert.equal((await payments.sweep()).courierDueAgain, 0)
  assert.deepEqual(await shown(bounced), [false, at, sentBack.id, false])
  sentBack.status = 'failed'
  assert.equal((await payments.sweep()).courierDueAgain, 1)
  assert.equal((await payments.sweep()).courierDueAgain, 0)
  assert.deepEqual([await shown(bounced), posts(bounced).length], [[true, null, null, true], 1])
  assert.deepEqual((await db.adminAuditEvent.findMany({ where: { reference: bounced.id, action: 'Courier refund came back' } })).map(event => [event.actor, event.detail]), [['payment-sweep', '₹103 of ₹103 is not back']])
  // Marked by hand before, perhaps paid back in cash, or found already back in Razorpay: never due again by itself.
  const cash = await stillDue()
  await db.adminAuditEvent.create({ data: { actor: 'fixture-admin', requestId: randomUUID(), action: 'Courier charge refunded', reference: cash.id, detail: '₹103, in Razorpay' } })
  for (const item of razorpay.refunds.values()) if (item.payment_id === byHand.paymentId) item.status = 'failed'
  for (const order of [cash, byHand]) {
    await db.commerceOrder.update({ where: { id: order.id }, data: { deliveryRefundedAt: new Date(at) } })
    assert.equal((await payments.sweep()).courierDueAgain, 0)
    assert.equal((await row(order.id)).deliveryRefundedAt?.toISOString(), at)
  }
  assert.deepEqual(await press(bounced), [200, new Date(now).toISOString()])
  assert.deepEqual([posts(bounced).map(call => call.body.receipt.slice(-2)), back(bounced), (await shown(bounced))[3]], [['-0', '-1'], [10300], false])
  now -= 2 * hour

  // Logged with the order and codes only.
  const failures = warnings.filter(line => line.includes('courier_refund_failed'))
  assert.ok(failures.length >= 10)
  for (const line of failures) assert.deepEqual(Object.keys(JSON.parse(line)), ['event', 'orderId', 'code', 'status'])
  for (const line of failures) assert.doesNotMatch(line, /pay_|rfnd_|plink_|Quote|@/)
  now -= 1000
})

test('admin WhatsApp messages: the shop sends the confirmed, cancelled and delivery charge templates from stored order data only', async () => {
  const on = express().use('/api/v1/admin', postgresAdminRoutes(db, catalog.specialOffers(), (req, res, next) => {
    res.locals.adminUid = 'fixture-admin'
    res.locals.requestId = randomUUID()
    next()
  }, undefined, undefined, undefined, undefined, () => now, true, async () => codes, true)).listen(0, '127.0.0.1')
  await once(on, 'listening')
  const base = 'http://127.0.0.1:' + on.address().port + '/api/v1/admin'
  // The order list shows today's checkout codes; without an answer, or with WhatsApp off, the field is left out.
  let codes = { today: 12, limit: 170 }
  const list = async (url, headers) => {
    const response = await fetch(url + '/orders', { headers })
    assert.equal(response.status, 200)
    const { data, ...rest } = await response.json()
    assert.ok(data.length)
    return rest
  }
  assert.deepEqual((await list(base)).whatsappCodes, codes)
  codes = undefined
  assert.deepEqual(Object.keys(await list(base)), ['nextCursor'])
  const off = 'http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin'
  assert.deepEqual(Object.keys(await list(off, { 'X-Order-Test-Admin': 'fixture-admin' })), ['nextCursor'])
  const say = async (id, body, server = base) => {
    const response = await fetch(server + '/orders/' + id + '/whatsapp', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-Test-Admin': 'fixture-admin' }, body: JSON.stringify(body) })
    const text = await response.text()
    return [response.status, text ? JSON.parse(text).error?.code ?? JSON.parse(text).status : null]
  }
  const shown = async id => (await (await fetch(base + '/orders/' + id)).json()).data.whatsappMessages
  const logged = []
  const keep = { info: console.info, warn: console.warn, error: console.error }
  for (const level of Object.keys(keep)) console[level] = (...args) => { logged.push(args.join(' ')); keep[level](...args) }
  await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'GAVE_UP', "leaseUntil" = NULL
    WHERE "state" IN ('QUEUED', 'SENDING')`
  const calls = []
  const sender = whatsAppSender(db, { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'x'.repeat(40) },
    async (_target, init) => { calls.push(JSON.parse(init.body)); return Response.json({ messages: [{ id: 'wamid.ADM' + calls.length }] }) },
    readQuoteMessages({}), () => now)
  const sent = async () => {
    calls.length = 0
    await sender.run()
    return calls.map(call => [call.template.name, ...call.template.components.find(part => part.type === 'body').parameters.map(parameter => parameter.text)])
  }
  // wa-v3 is the checkout consent for all non-quote orders since 21 Dec; it covers all three messages.
  async function paidOrder(label = 'wa-v3') {
    const placed = await placeOrder(await newBuyer())
    const suffix = randomUUID().replaceAll('-', '')
    await db.commerceOrder.update({ where: { id: placed.id }, data: { paymentState: 'PAID', paidAt: new Date(),
      ...(label && { whatsappOptInAt: new Date(now), whatsappOptInLabel: label }) } })
    await db.commercePayment.create({ data: { orderId: placed.id, providerOrderId: 'order_' + suffix, providerPaymentId: 'pay_' + suffix,
      state: 'CAPTURED', verifiedAt: new Date(now) } })
    mine.push(placed.id)
    return db.commerceOrder.findUniqueOrThrow({ where: { id: placed.id } })
  }
  const mine = []
  try {
    // The customer's emails: a state for each one with a row, the courier one only for the link that is open now.
    const mailed = await paidOrder(null)
    const emails = async (server = base) => (await (await fetch(server + '/orders/' + mailed.id, { headers: { 'X-Order-Test-Admin': 'fixture-admin' } })).json()).data.emails
    await db.customer.update({ where: { id: mailed.customerId }, data: { email: null } })
    assert.equal(await emails(), undefined, 'no stored address')
    await db.customer.update({ where: { id: mailed.customerId }, data: { email: 'ravi@example.test' } })
    assert.equal(await emails(off), undefined, 'email is off')
    assert.deepEqual(await emails(), {})
    await db.commerceOrder.update({ where: { id: mailed.id }, data: { deliveryLinkId: 'plink_mailed' } })
    await db.commerceNotification.createMany({ data: [['MAIL_CONFIRMED', 'SENT'], ['MAIL_DISPATCH', 'FAILED'], [mailLinkChannel('plink_before'), 'SENT'], ['MAIL_SHOP_ORDER', 'SENT']]
      .map(([channel, state]) => ({ orderId: mailed.id, channel, state, nextAttemptAt: new Date(), ...(state === 'FAILED' && { lastError: 'GAVE_UP' }) })) })
    assert.deepEqual(await emails(), { order_confirmed: 'sent', order_on_its_way: 'failed' })
    await db.commerceNotification.create({ data: { orderId: mailed.id, channel: mailLinkChannel('plink_mailed'), state: 'QUEUED', nextAttemptAt: new Date(Date.now() + 3_600_000) } })
    assert.deepEqual(await emails(), { order_confirmed: 'sent', delivery_charge: 'queued', order_on_its_way: 'failed' })
    await db.commerceOrder.update({ where: { id: mailed.id }, data: { deliveryAddress: { ...mailed.deliveryAddress, erased: true } } })
    assert.equal(await emails(), undefined, 'erased')
    const order = await paidOrder()
    // Off, a bad body, an unknown order.
    assert.deepEqual(await say(order.id, { message: 'order_confirmed' }, 'http://127.0.0.1:' + adminServer.address().port + '/api/v1/admin'),
      [409, 'WHATSAPP_OFF'])
    for (const body of [{}, { message: 'hello' }, { message: 'order_confirmed', name: 'Someone Else' }, { message: ['order_confirmed'] }]) {
      assert.equal((await say(order.id, body))[0], 422, JSON.stringify(body))
    }
    assert.deepEqual(await say(randomUUID(), { message: 'order_confirmed' }), [404, 'NOT_FOUND'])

    // Confirmed: the automatic message gave up, so the shop sends it once more on the same row; never twice.
    await db.commerceNotification.create({ data: { orderId: order.id, channel: 'WHATSAPP', state: 'FAILED', lastError: 'GAVE_UP',
      nextAttemptAt: new Date() } })
    assert.deepEqual(await shown(order.id), { enabled: true, optedIn: true,
      allowed: { order_confirmed: true, order_cancelled: false, delivery_charge: false }, status: { order_confirmed: 'failed' } })
    assert.deepEqual(await say(order.id, { message: 'order_confirmed' }), [202, 'queued'])
    assert.deepEqual(await say(order.id, { message: 'order_confirmed' }), [409, 'ALREADY_SENT'])
    assert.equal((await shown(order.id)).status.order_confirmed, 'queued')
    const confirmed = await sent()
    assert.deepEqual(confirmed.map(call => call.slice(0, 4)), [['order_confirmed', 'Quote', order.id,
      (order.totalPaise / 100).toLocaleString('en-IN')]])
    assert.equal((await shown(order.id)).status.order_confirmed, 'sent')
    assert.equal(await db.adminAuditEvent.count({ where: { action: 'WhatsApp message queued', reference: order.id, detail: 'order_confirmed' } }), 1)

    // Delivery charge: only for an open courier link, once per link; a new link can go again. Amounts from the stored charge.
    assert.deepEqual(await say(order.id, { message: 'delivery_charge' }), [409, 'NOT_ALLOWED_NOW'])
    assert.equal((await admin('/orders/' + order.id + '/delivery-charge', { method: 'POST', body: { courierRupees: 100 } })).status, 200)
    const link = await db.commerceOrder.findUniqueOrThrow({ where: { id: order.id } })
    assert.equal((await shown(order.id)).allowed.delivery_charge, true)
    assert.deepEqual(await say(order.id, { message: 'delivery_charge' }), [202, 'queued'])
    assert.deepEqual(await say(order.id, { message: 'delivery_charge' }), [409, 'ALREADY_SENT'])
    assert.deepEqual(await sent(), [['sks_delivery_charge', 'Quote', order.id, '100', '3', '103']])
    assert.deepEqual(calls[0].template.components.map(part => part.type), ['body', 'button'])
    assert.deepEqual(calls[0].template.components[1], { type: 'button', sub_type: 'url', index: '0',
      parameters: [{ type: 'text', text: link.deliveryLinkUrl.slice('https://rzp.io/'.length) }] })
    assert.equal((await admin('/orders/' + order.id + '/delivery-charge', { method: 'POST', body: { courierRupees: 85 } })).status, 200)
    const relinked = await db.commerceOrder.findUniqueOrThrow({ where: { id: order.id } })
    assert.deepEqual([(await shown(order.id)).status.delivery_charge, (await shown(order.id)).allowed.delivery_charge], [undefined, true])
    assert.deepEqual(await say(order.id, { message: 'delivery_charge' }), [202, 'queued'])
    assert.deepEqual(await sent(), [['sks_delivery_charge', 'Quote', order.id, '85', '3', '88']])
    // A link off the button's base cannot go.
    await db.commerceOrder.update({ where: { id: order.id }, data: { deliveryLinkUrl: 'https://pay.example.test/x' } })
    assert.equal((await shown(order.id)).allowed.delivery_charge, false)
    await db.commerceOrder.update({ where: { id: order.id }, data: { deliveryLinkUrl: relinked.deliveryLinkUrl } })

    // Cancelled: only once the payment is refunded in full; the amount is what was refunded.
    assert.deepEqual(await say(order.id, { message: 'order_cancelled' }), [409, 'NOT_ALLOWED_NOW'])
    assert.equal((await refund({ orderId: order.id, amountPaise: order.totalPaise, reason: 'CUSTOMER_REQUEST' })).status, 201)
    assert.deepEqual(await shown(order.id), { enabled: true, optedIn: true,
      allowed: { order_confirmed: false, order_cancelled: true, delivery_charge: false },
      status: { order_confirmed: 'sent', delivery_charge: 'sent' } })
    assert.deepEqual(await say(order.id, { message: 'order_cancelled' }), [202, 'queued'])
    assert.deepEqual(await sent(), [['sks_order_cancelled', 'Quote', order.id, (order.totalPaise / 100).toLocaleString('en-IN')]])

    // A paid order cancelled with a part sent back: no confirmation any more, and the cancelled message names what goes back.
    const cancelled = await paidOrder()
    assert.equal((await refund({ orderId: cancelled.id, amountPaise: 14000, reason: 'CUSTOMER_REQUEST', cancel: 'customer' })).status, 201)
    assert.deepEqual((await shown(cancelled.id)).allowed, { order_confirmed: false, order_cancelled: true, delivery_charge: false })
    assert.deepEqual(await say(cancelled.id, { message: 'order_cancelled' }), [202, 'queued'])
    assert.deepEqual(await sent(), [['sks_order_cancelled', 'Quote', cancelled.id, '140']])
    // With a paid courier charge that goes back: the sum.
    for (const [amountPaise, sum] of [[14000, '243'], [0, '103']]) {
      const both = await paidOrder()
      await db.commerceOrder.update({ where: { id: both.id }, data: { deliveryChargeStatus: 'PAID', deliveryChargePaise: 10300, deliveryPaidAt: new Date(now) } })
      assert.equal((await refund({ orderId: both.id, amountPaise, reason: 'CUSTOMER_REQUEST', cancel: 'customer' })).status, 201)
      assert.deepEqual(await say(both.id, { message: 'order_cancelled' }), [202, 'queued'])
      assert.deepEqual(await sent(), [['sks_order_cancelled', 'Quote', both.id, sum]])
    }
    // Nothing goes back at all: no message.
    const nothing = await paidOrder()
    assert.equal((await refund({ orderId: nothing.id, amountPaise: 0, reason: 'CUSTOMER_REQUEST', cancel: 'customer' })).status, 201)
    assert.deepEqual(await say(nothing.id, { message: 'order_cancelled' }), [409, 'NOT_ALLOWED_NOW'])
    assert.equal(await db.commerceNotification.count({ where: { orderId: cancelled.id, channel: 'WHATSAPP' } }), 0)
    // A confirmation queued just before the cancel is not sent.
    const late = await paidOrder()
    await db.commerceNotification.create({ data: { orderId: late.id, channel: 'WHATSAPP', state: 'QUEUED', nextAttemptAt: new Date() } })
    assert.equal((await refund({ orderId: late.id, amountPaise: 0, reason: 'CUSTOMER_REQUEST', cancel: 'customer' })).status, 201)
    assert.deepEqual(await sent(), [])
    // Nothing goes back, so the message that names an amount does not fit.
    assert.deepEqual(await say(late.id, { message: 'order_cancelled' }), [409, 'NOT_ALLOWED_NOW'])

    // The confirmation consent (wa-v1) covers only the confirmation; no opt-in covers nothing.
    const confirmationOnly = await paidOrder('wa-v1')
    await refund({ orderId: confirmationOnly.id, amountPaise: confirmationOnly.totalPaise, reason: 'CUSTOMER_REQUEST' })
    assert.deepEqual(await say(confirmationOnly.id, { message: 'order_cancelled' }), [409, 'NO_WHATSAPP_OPT_IN'])
    const none = await paidOrder(null)
    assert.deepEqual(await say(none.id, { message: 'order_confirmed' }), [409, 'NO_WHATSAPP_OPT_IN'])
    assert.equal((await shown(none.id)).optedIn, false)

    // "On its way" goes by itself with "Mark as sent", once, on any order-updates consent.
    const dispatch = (id, body = {}) => admin('/orders/' + id + '/dispatch', { method: 'POST', body })
    const onItsWay = async () => (await sent()).filter(([template]) => template === 'sks_order_on_the_way').map(([, ...parameters]) => parameters)
    const outcome = async id => (await db.commerceNotification.findMany({ where: { orderId: id, channel: 'WA_DISPATCH' } })).map(row => [row.state, row.lastError])
    const parcel = await paidOrder()
    const presses = await Promise.all([1, 2].map(() => dispatch(parcel.id, { courier: 'Speed Post', tracking: 'EE123456789IN' })))
    assert.deepEqual(presses.map(({ status }) => status).sort(), [200, 409])
    assert.equal((await shown(parcel.id)).status.order_on_its_way, 'queued')
    assert.deepEqual(await onItsWay(), [['Quote', parcel.id, 'Speed Post', 'EE123456789IN']])
    assert.deepEqual(calls.find(call => call.template.name === 'sks_order_on_the_way').template.components.map(part => part.type), ['body'])
    assert.deepEqual([await onItsWay(), await outcome(parcel.id)], [[], [['SENT', null]]])
    assert.equal((await shown(parcel.id)).status.order_on_its_way, 'sent')
    // Without courier details, and with a part of the money sent back: it still goes.
    const plain = await paidOrder()
    assert.equal((await refund({ orderId: plain.id, amountPaise: 5000, reason: 'CUSTOMER_REQUEST' })).status, 201)
    assert.equal((await dispatch(plain.id)).status, 200)
    assert.deepEqual(await onItsWay(), [['Quote', plain.id, "the shop's delivery", 'not available']])
    // The confirmation consent (wa-v1) and no consent get no row at all.
    for (const label of ['wa-v1', null]) {
      const quiet = await paidOrder(label)
      assert.equal((await dispatch(quiet.id)).status, 200)
      assert.deepEqual([await onItsWay(), await outcome(quiet.id), (await shown(quiet.id)).status.order_on_its_way], [[], [], undefined], String(label))
    }
    // Cancelled or refunded in full before it went, or a day late: nothing is sent.
    const stopped = await paidOrder()
    assert.equal((await dispatch(stopped.id)).status, 200)
    await db.commerceOrder.update({ where: { id: stopped.id }, data: { cancelledAt: new Date(now), cancelReason: 'customer' } })
    assert.deepEqual([await onItsWay(), await outcome(stopped.id)], [[], [['FAILED', 'NOT_ELIGIBLE']]])
    assert.equal((await shown(stopped.id)).status.order_on_its_way, 'failed')
    const refunded = await paidOrder()
    assert.equal((await dispatch(refunded.id)).status, 200)
    assert.equal((await refund({ orderId: refunded.id, amountPaise: refunded.totalPaise, reason: 'CUSTOMER_REQUEST' })).status, 201)
    assert.deepEqual([await onItsWay(), await outcome(refunded.id)], [[], [['FAILED', 'NOT_ELIGIBLE']]])
    const overdue = await paidOrder()
    assert.equal((await dispatch(overdue.id)).status, 200)
    now += 24 * 3_600_000
    try { assert.deepEqual([await onItsWay(), await outcome(overdue.id)], [[], [['FAILED', 'GAVE_UP']]]) } finally { now -= 24 * 3_600_000 }
    // Codes only in the logs: never the phone number, the token or the link.
    for (const line of logged) assert.doesNotMatch(line, /9000079999|EAAfixture|rzp\.io|https:/)
  } finally {
    // Back on the suite clock, so later files' automatic sender does not take these paid, opted-in orders.
    await db.commerceOrder.updateMany({ where: { id: { in: mine } }, data: { paidAt: new Date(now) } })
    Object.assign(console, keep)
    on.close()
  }
})
