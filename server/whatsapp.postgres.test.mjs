import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { createApp } from './dist/server/app.js'
import { catalogDatabase } from './dist/server/catalogDatabase.js'
import { customerOrderRoutes } from './dist/server/infrastructure/customerOrders.js'
import { commercePaymentRoutes, createCommercePaymentService } from './dist/server/infrastructure/commercePayments.js'
import { readQuoteMessages, whatsAppSender } from './dist/server/infrastructure/whatsapp.js'
import express from 'express'
import { inquiryRoutes } from './dist/server/inquiries.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'
import { topics } from './dist/shared/supportTopics.js'

// WhatsApp order confirmation, spec revision 2 (docs/whatsapp-order-messages-spec.md). Tests never call Meta: the
// sender's fetch is injected. Phone numbers are fictional (+91 90000 xxxxx) and the token is a fake shape.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
test.after(() => db.$disconnect())

const config = { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'y'.repeat(40),
  headerImageBase: 'https://images.example.test/brand/' }
const credentials = { keyId: 'rzp_test_whatsapp', keySecret: randomUUID() }
const day = new Date('2026-12-12T00:00:00Z')
const hour = 60 * 60_000
let serial = 0
let fixture

async function setup() {
  fixture ??= (async () => {
    const customer = await db.customer.create({ data: { firebaseUid: 'fixture-whatsapp', name: 'Priya Devi' } })
    const product = await db.product.create({ data: {
      name: 'Fixture WhatsApp sweet', slug: 'fixture-whatsapp-sweet', description: 'Notification exercise',
      category: { create: { name: 'Fixture WhatsApp', slug: 'fixture-whatsapp' } },
      variants: { create: [{ sku: 'KS-9001-250g', weightGrams: 250, pricePaise: 124950,
        inventory: { create: [{ dispatchDate: day, stock: 1000 }, { dispatchDate: new Date('2026-11-26T00:00:00Z'), stock: 1000 }] } }] },
    }, include: { variants: true } })
    return { customer, variant: product.variants[0] }
  })()
  return fixture
}

// An order as the order route would store it. paid: a PAID order paid at that instant; optIn: the stored opt-in.
async function placeOrder({ optIn = true, paid = Date.now(), state = paid ? 'PAID' : 'UNPAID', contact, expired = false } = {}) {
  const { customer, variant } = await setup()
  const n = ++serial
  contact ??= '+9190000' + String(n).padStart(5, '0')
  const created = Date.now() - (expired ? 2 * hour : 0)
  const order = await db.commerceOrder.create({ data: {
    customerId: customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: day, deliverySlot: 'morning',
    deliveryAddress: { recipient: 'Gift Receiver', contact, pincode: '600001' }, subtotalPaise: 124950, deliveryPaise: 0, totalPaise: 124950,
    createdAt: new Date(created), heldUntil: new Date(created + 15 * 60_000), expiresAt: new Date(created + 30 * 60_000),
    paymentState: state, paidAt: state === 'PAID' ? new Date(paid) : null,
    ...(optIn && { whatsappOptInAt: new Date(created), whatsappOptInLabel: 'wa-v1' }),
    lines: { create: { variantId: variant.id, sku: variant.sku, productName: 'Fixture WhatsApp sweet', weightGrams: 250,
      quantity: 1, unitPricePaise: 124950, lineTotalPaise: 124950 } },
    payment: { create: { providerOrderId: 'order_wa' + n, ...(state === 'PAID' ? { state: 'CAPTURED', providerPaymentId: 'pay_wa' + n, verifiedAt: new Date(paid) } : { state: 'PENDING' }) } },
  } })
  return { order, contact, gateway: { id: 'pay_wa' + n, order_id: 'order_wa' + n, amount: 124950, currency: 'INR', status: 'captured',
    created_at: Math.floor(created / 1000) } }
}

const rows = orderId => db.commerceNotification.findMany({ where: { orderId } })
// Leaves no due row behind, so each sender test sees only its own rows.
const settle = () => db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'GAVE_UP', "leaseUntil" = NULL
  WHERE "state" IN ('QUEUED', 'SENDING')`
const due = id => db.$executeRaw`UPDATE "CommerceNotification" SET "nextAttemptAt" = now() - interval '1 second' WHERE "id" = ${id}::uuid`
const waitMinutes = async id => (await db.$queryRaw`SELECT round(extract(epoch FROM "nextAttemptAt" - now()) / 60)::int AS wait
  FROM "CommerceNotification" WHERE "id" = ${id}::uuid`)[0].wait
const ok = id => ({ status: 200, body: { messages: [{ id: id ?? 'wamid.fixture' + randomUUID().slice(0, 8) }] } })

function graph(answers) {
  const calls = []
  const request = async (target, init) => {
    calls.push({ target, init, body: JSON.parse(init.body) })
    const answer = typeof answers === 'function' ? await answers(calls.length) : answers.shift()
    if (answer === undefined) throw new Error('unexpected Graph call')
    if (answer instanceof Error) throw answer
    return Response.json(answer.body ?? {}, { status: answer.status })
  }
  return { calls, request }
}

function captureLogs(t) {
  const lines = []
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')) })
  }
  return lines
}
const clean = (logs, contact) => {
  for (const line of logs) assert.ok(!line.includes(contact.slice(3)) && !line.includes(config.token), line)
}

test('enqueue: one row per paid, opted-in order paid within 24 h; nothing for any other order; twice is still one', async t => {
  captureLogs(t)
  const eligible = await placeOrder()
  const others = [
    await placeOrder({ optIn: false }), await placeOrder({ state: 'PAYMENT_REVIEW', paid: null }),
    await placeOrder({ paid: null }), await placeOrder({ paid: null, expired: true }), await placeOrder({ paid: Date.now() - 25 * hour }),
  ]
  const sender = whatsAppSender(db, config, graph([]).request)
  assert.equal(await sender.enqueue(), 1)
  assert.equal(await sender.enqueue(), 0)
  const [row] = await rows(eligible.order.id)
  assert.deepEqual([row.channel, row.state, row.attempts, row.claimToken, row.lastError], ['WHATSAPP', 'QUEUED', 0, null, null])
  for (const { order } of others) assert.deepEqual(await rows(order.id), [])
  await settle()
})

test('the payment path stays untouched: a capture queues nothing, and the next sender run sends the message', async t => {
  const logs = captureLogs(t)
  const { order, gateway, contact } = await placeOrder({ paid: null })
  const payments = createCommercePaymentService(db, credentials, async () => { throw new Error('no Razorpay calls') }, Date.now)
  assert.equal(await payments.applyCapture(gateway), 'paid')
  assert.deepEqual(await rows(order.id), [], 'no WhatsApp code runs in the payment transaction')
  const { calls, request } = graph([ok('wamid.fixture1')])
  const sender = whatsAppSender(db, config, request)
  assert.deepEqual(await sender.run(), { enqueued: 1, claimed: 1, sent: 1, retried: 0, failed: 0 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, 'https://graph.facebook.com/v23.0/1234567890/messages')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + config.token)
  assert.deepEqual(calls[0].body, {
    messaging_product: 'whatsapp', to: contact.slice(1), type: 'template',
    template: { name: 'order_confirmed', language: { code: 'en' }, components: [
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://images.example.test/brand/whatsapp-confirmed.jpg' } }] }, { type: 'body', parameters:
      ['Priya', order.id, '1,249.50', '12 December 2026', '09:00–12:00 IST'].map(text => ({ type: 'text', text })) }] },
  }, 'the buyer name, never the gift receiver on the address')
  const [row] = await rows(order.id)
  assert.deepEqual([row.state, row.providerMessageId, row.attempts, row.lastError, row.leaseUntil], ['SENT', 'wamid.fixture1', 1, null, null])
  assert.ok(row.sentAt)
  assert.deepEqual(await sender.run(), { enqueued: 0, claimed: 0, sent: 0, retried: 0, failed: 0 })
  assert.equal(calls.length, 1)
  clean(logs, contact)
})

test('500, 429 and a timeout re-queue with backoff, then one success leaves one SENT row', async t => {
  const logs = captureLogs(t)
  const { order, contact } = await placeOrder()
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  const { calls, request } = graph([{ status: 500 }, { status: 429 }, timeout, ok('wamid.fixture2')])
  const sender = whatsAppSender(db, config, request)
  for (const [code, attempts, minutes] of [['PROVIDER_ERROR', 1, 1], ['RATE_LIMITED', 2, 2], ['TIMEOUT', 3, 5]]) {
    const counts = await sender.run()
    assert.deepEqual([counts.claimed, counts.retried], [1, 1], code)
    const [row] = await rows(order.id)
    assert.deepEqual([row.state, row.lastError, row.attempts, row.leaseUntil], ['QUEUED', code, attempts, null])
    assert.equal(await waitMinutes(row.id), minutes, code)
    assert.equal((await sender.run()).claimed, 0, 'not due again before the backoff')
    await due(row.id)
  }
  assert.equal((await sender.run()).sent, 1)
  assert.equal(calls.length, 4)
  assert.deepEqual((await rows(order.id)).map(row => [row.state, row.providerMessageId, row.lastError]), [['SENT', 'wamid.fixture2', null]])
  clean(logs, contact)
})

test('permanent errors fail once with a fixed code, and a bad stored number never reaches Meta', async t => {
  const logs = captureLogs(t)
  const notOnWhatsApp = await placeOrder()
  const { calls, request } = graph(() => ({ status: 400, body: { error: { code: 131026, message: 'Recipient +919000000000 is not on WhatsApp' } } }))
  const sender = whatsAppSender(db, config, request)
  assert.equal((await sender.run()).failed, 1)
  assert.deepEqual((await rows(notOnWhatsApp.order.id)).map(row => [row.state, row.lastError]), [['FAILED', 'NOT_WHATSAPP_USER']])
  assert.equal((await sender.run()).claimed, 0)
  assert.equal(calls.length, 1)

  const template = await placeOrder()
  const missing = graph([1, 2].map(() => ({ status: 400, body: { error: { code: 132001 } } })))
  await whatsAppSender(db, config, missing.request).run()
  assert.deepEqual((await rows(template.order.id)).map(row => [row.state, row.lastError, row.attempts]), [['FAILED', 'TEMPLATE_ERROR', 1]])
  assert.equal(missing.calls.length, 2, 'with the picture and once without it')

  const badNumber = await placeOrder({ contact: '+911234567890' })
  const none = graph([])
  await whatsAppSender(db, config, none.request).run()
  assert.deepEqual((await rows(badNumber.order.id)).map(row => [row.state, row.lastError]), [['FAILED', 'INVALID_NUMBER']])
  assert.equal(none.calls.length, 0)
  clean(logs, notOnWhatsApp.contact)
  clean(logs, badNumber.contact)
})

// The template at Meta may have a picture header or a plain text one; nobody has to tell the shop which (owner, 30 Dec).
test('a picture that the template refuses is left out at once; every other answer means one call', async t => {
  const logs = captureLogs(t)
  const refused = { status: 400, body: { error: { code: 132012, message: 'Fixture provider text' } } }
  const parts = call => call.body.template.components.map(part => part.type)
  for (const [answers, expected, state, lastError] of [
    [[ok()], [['header', 'body']], 'SENT', null],
    [[refused, ok()], [['header', 'body'], ['body']], 'SENT', null],
    [[refused, { status: 500 }], [['header', 'body'], ['body']], 'QUEUED', 'PROVIDER_ERROR'],
    [[{ status: 429 }], [['header', 'body']], 'QUEUED', 'RATE_LIMITED'],
    [[Object.assign(new Error('slow'), { name: 'TimeoutError' })], [['header', 'body']], 'QUEUED', 'TIMEOUT'],
    [[{ status: 400, body: { error: { code: 131026 } } }], [['header', 'body']], 'FAILED', 'NOT_WHATSAPP_USER'],
  ]) {
    await settle()
    const { order } = await placeOrder()
    const meta = graph(answers)
    await whatsAppSender(db, config, meta.request).run()
    assert.deepEqual([meta.calls.map(parts), (await rows(order.id)).map(row => [row.state, row.lastError, row.attempts])],
      [expected, [[state, lastError, 1]]], lastError ?? state)
    if (meta.calls[1]) assert.deepEqual(meta.calls[1].body.template.components[0], meta.calls[0].body.template.components[1], 'the same text')
  }
  assert.ok(logs.length && !logs.some(line => line.includes('Fixture provider text')), 'the text from Meta is not logged')
  await settle()
})

test('an auth error stays queued for 30 minutes with one warning code, and leaves attempts unchanged', async t => {
  const logs = captureLogs(t)
  const { order } = await placeOrder()
  const sender = whatsAppSender(db, config, graph(() => ({ status: 401, body: { error: { code: 190, message: 'Invalid OAuth access token' } } })).request)
  assert.deepEqual(await sender.run(), { enqueued: 1, claimed: 1, sent: 0, retried: 1, failed: 0 })
  const [row] = await rows(order.id)
  assert.deepEqual([row.state, row.lastError, row.attempts], ['QUEUED', 'AUTH_ERROR', 0])
  assert.equal(await waitMinutes(row.id), 30)
  await due(row.id)
  await sender.run()
  assert.equal((await rows(order.id))[0].attempts, 0, 'still unchanged after a second auth error')
  assert.equal(logs.filter(line => line.includes('"whatsapp_auth_failed"') && line.includes('"AUTH_ERROR"')).length, 2, 'one warning per run')
  assert.ok(!logs.some(line => line.includes('OAuth') || line.includes(config.token)))
  await settle()
})

test('GAVE_UP after 8 counted attempts or 24 h after paidAt; NOT_ELIGIBLE when the order no longer qualifies', async t => {
  captureLogs(t)
  const tired = await placeOrder()
  const late = await placeOrder({ paid: Date.now() - 23 * hour })
  const changed = await placeOrder()
  const sender = whatsAppSender(db, config, graph(() => ({ status: 503 })).request)
  assert.equal(await sender.enqueue(), 3)
  // The tired row has used 7 counted attempts and is not due yet.
  await db.$executeRaw`UPDATE "CommerceNotification" SET "attempts" = 7, "nextAttemptAt" = now() + interval '1 hour'
    WHERE "orderId" = ${tired.order.id}::uuid`
  // Paid 23 h ago when queued; by the time the sender gets to it, 24 h have passed since payment.
  await db.commerceOrder.update({ where: { id: late.order.id }, data: { paidAt: new Date(Date.now() - 25 * hour) } })
  await db.commerceOrder.update({ where: { id: changed.order.id }, data: { whatsappOptInAt: null, whatsappOptInLabel: null } })
  const none = graph([])
  const counts = await whatsAppSender(db, config, none.request).run()
  assert.equal(counts.failed, 2)
  assert.equal(none.calls.length, 0, 'neither the late nor the changed order is sent')
  assert.deepEqual((await rows(late.order.id)).map(row => [row.state, row.lastError]), [['FAILED', 'GAVE_UP']])
  assert.deepEqual((await rows(changed.order.id)).map(row => [row.state, row.lastError]), [['FAILED', 'NOT_ELIGIBLE']])
  // Its 8th counted attempt fails with a temporary error, which ends it.
  await due((await rows(tired.order.id))[0].id)
  assert.equal((await sender.run()).failed, 1)
  assert.deepEqual((await rows(tired.order.id)).map(row => [row.state, row.lastError, row.attempts]), [['FAILED', 'GAVE_UP', 8]])
})

// WA-5: the 24 h edge passes while Meta is answering, so only the retry write's own window check can end the row.
test('a 500 that arrives after 24 h have passed since payment gives up instead of re-queuing', async t => {
  captureLogs(t)
  const { order } = await placeOrder({ paid: Date.now() - 23 * hour })
  const { calls, request } = graph(async () => {
    await db.commerceOrder.update({ where: { id: order.id }, data: { paidAt: new Date(Date.now() - 25 * hour) } })
    return { status: 500 }
  })
  const counts = await whatsAppSender(db, config, request).run()
  assert.deepEqual([counts.claimed, counts.failed, counts.retried, calls.length], [1, 1, 0, 1])
  assert.deepEqual((await rows(order.id)).map(row => [row.state, row.lastError, row.attempts]), [['FAILED', 'GAVE_UP', 1]])
})

test('a live lease is never claimed; an expired one is; a late worker\'s result is refused by the claim-token fence', async t => {
  captureLogs(t)
  const { order } = await placeOrder()
  const sender = whatsAppSender(db, config, graph([]).request)
  await sender.enqueue()
  const [row] = await rows(order.id)
  await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'SENDING', "attempts" = 1, "claimToken" = gen_random_uuid(),
    "leaseUntil" = now() + interval '2 minutes' WHERE "id" = ${row.id}::uuid`
  const idle = graph([])
  assert.equal((await whatsAppSender(db, config, idle.request).run()).claimed, 0)
  assert.equal(idle.calls.length, 0)
  await db.$executeRaw`UPDATE "CommerceNotification" SET "leaseUntil" = now() - interval '1 second' WHERE "id" = ${row.id}::uuid`

  // Worker A claims it and stalls inside Meta's call; its lease runs out and worker B claims and sends the row.
  let release
  const stalled = new Promise(resolve => { release = resolve })
  let reachedMeta
  const atMeta = new Promise(resolve => { reachedMeta = resolve })
  const workerA = whatsAppSender(db, config, graph(async () => { reachedMeta(); await stalled; return { status: 500 } }).request).run()
  await atMeta
  const claimedByA = (await rows(order.id))[0]
  assert.deepEqual([claimedByA.state, claimedByA.attempts], ['SENDING', 2])
  await db.$executeRaw`UPDATE "CommerceNotification" SET "leaseUntil" = now() - interval '1 second' WHERE "id" = ${row.id}::uuid`
  assert.equal((await whatsAppSender(db, config, graph([ok('wamid.fixtureB')]).request).run()).sent, 1)
  release()
  const countsA = await workerA
  assert.deepEqual([countsA.claimed, countsA.retried, countsA.sent], [1, 0, 0], 'A\'s late write changed nothing')
  const [final] = await rows(order.id)
  assert.deepEqual([final.state, final.providerMessageId, final.lastError, final.attempts], ['SENT', 'wamid.fixtureB', null, 3])
  assert.notEqual(final.claimToken, claimedByA.claimToken)
})

// WA-2: the SENT and FAILED writes are fenced too. A stalls at Meta, its lease runs out, B claims the row and gets a
// retry; A's late success or permanent failure must then change nothing.
for (const [label, late] of [['SENT', ok('wamid.lateA')], ['FAILED', { status: 400, body: { error: { code: 131026 } } }]]) {
  test(`a late ${label} write with a stale claim token changes nothing`, async t => {
    captureLogs(t)
    await settle()
    const { order } = await placeOrder()
    let release
    const stalled = new Promise(resolve => { release = resolve })
    let reachedMeta
    const atMeta = new Promise(resolve => { reachedMeta = resolve })
    const workerA = whatsAppSender(db, config, graph(async () => { reachedMeta(); await stalled; return late }).request).run()
    await atMeta
    const [claimedByA] = await rows(order.id)
    await db.$executeRaw`UPDATE "CommerceNotification" SET "leaseUntil" = now() - interval '1 second' WHERE "id" = ${claimedByA.id}::uuid`
    assert.equal((await whatsAppSender(db, config, graph([{ status: 500 }]).request).run()).retried, 1)
    const [afterB] = await rows(order.id)
    release()
    const countsA = await workerA
    assert.deepEqual([countsA.claimed, countsA.sent, countsA.failed, countsA.retried], [1, 0, 0, 0], "A's late write changed nothing")
    assert.deepEqual(await rows(order.id), [afterB])
    assert.deepEqual([afterB.state, afterB.lastError, afterB.providerMessageId, afterB.attempts], ['QUEUED', 'PROVIDER_ERROR', null, 2])
  })
}

test('two senders in parallel never send the same row', async t => {
  captureLogs(t)
  const placed = []
  for (let i = 0; i < 12; i++) placed.push(await placeOrder())
  const slow = graph(async () => { await new Promise(resolve => setTimeout(resolve, 20)); return ok() })
  const [a, b] = await Promise.all([whatsAppSender(db, config, slow.request).run(), whatsAppSender(db, config, slow.request).run()])
  assert.equal(a.claimed + b.claimed, 12)
  assert.equal(slow.calls.length, 12)
  assert.equal(new Set(slow.calls.map(call => call.body.to)).size, 12)
  for (const { order } of placed) assert.equal((await rows(order.id))[0].state, 'SENT')
})

test('order create stores the opt-in only while the feature is on and never for a gift; the status route reports it', async t => {
  await setup()
  const logs = captureLogs(t)
  const fixtureCustomer = (req, res, next) => { res.locals.customerUid = 'fixture-whatsapp'; next() }
  // Every delivery zone starts closed; this test delivers locally at a fixture charge.
  await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'FIXED', chargePaise: 5000 } })
  const catalog = catalogDatabase(':memory:')
  const at = Date.parse('2026-11-25T05:00:00Z')
  const payments = commercePaymentRoutes(db, fixtureCustomer, credentials, async () => { throw new Error('no Razorpay calls') }, () => at)
  // The phone this session proved with a WhatsApp code (the code routes have their own tests).
  let verified = '+919000099999'
  const servers = await Promise.all([true, false].map(async whatsapp => {
    const orders = customerOrderRoutes(db, fixtureCustomer, () => at, true, undefined, whatsapp, false, undefined, false,
      // As in index.ts: given only while WhatsApp is on.
      whatsapp ? async (_res, phone) => phone === verified : undefined)
    const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined, orders, payments).listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server
  }))
  t.after(async () => {
    for (const server of servers) await new Promise(resolve => server.close(resolve))
    catalog.close()
    await db.deliveryZone.update({ where: { id: 'local' }, data: { mode: 'CLOSED', chargePaise: null } })
  })
  const [on, off] = servers.map(server => 'http://127.0.0.1:' + server.address().port + '/api/v1')
  const input = {
    address: { recipient: 'Test Guest', contact: '+919000099999', street: 'Example Street', city: 'Ambur', state: 'Tamil Nadu', pincode: '635802' },
    date: '2026-11-26', slotId: 'morning', items: [{ sku: 'KS-9001-250g', quantity: 1 }],
  }
  const post = (base, key, body) => fetch(base + '/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body) })
  const stored = async response => {
    const { id } = (await response.json()).data
    const order = await db.commerceOrder.findUniqueOrThrow({ where: { id } })
    const status = (await (await fetch(on + '/payments/attempts/' + id + '/status')).json()).data
    assert.equal(status.whatsappOptIn, order.whatsappOptInAt !== null, 'the status route reports the stored choice')
    return [order.whatsappOptInAt?.toISOString() ?? null, order.whatsappOptInLabel]
  }

  const chosen = randomUUID()
  const created = await post(on, chosen, { ...input, whatsappOptIn: true })
  assert.equal(created.status, 201)
  assert.deepEqual(await stored(created), ['2026-11-25T05:00:00.000Z', 'wa-v3'])
  assert.equal((await post(on, chosen, { ...input, whatsappOptIn: true })).status, 200)
  // Owner, 30 Dec: with WhatsApp on, only a customer who proved the order's number can buy, with or without the tick, a coupon
  // or a gift. A repeat of a placed order still answers, and with WhatsApp off nothing is asked.
  const gift = { ...input, address: { ...input.address, giftMessage: 'Happy Diwali', receiverContact: '+919000077777' } }
  const refusal = async (base, body) => { const response = await post(base, randomUUID(), body); return [response.status, (await response.json()).error?.code] }
  for (const other of ['+919000088888', '+919000077777', undefined]) {
    verified = other
    for (const body of [{ ...input, whatsappOptIn: true }, input, { ...input, couponCode: 'NOSUCHCODE' }, gift]) {
      assert.deepEqual(await refusal(on, body), [409, 'WHATSAPP_NOT_VERIFIED'], JSON.stringify(body))
    }
  }
  assert.equal((await post(on, chosen, { ...input, whatsappOptIn: true })).status, 200)
  assert.equal((await post(off, randomUUID(), input)).status, 201, 'off: as before')
  verified = '+919000099999'
  assert.deepEqual(await refusal(on, { ...input, couponCode: 'NOSUCHCODE' }), [409, 'COUPON_INVALID'], 'proved: on to the coupon')
  assert.equal((await post(on, chosen, input)).status, 409, 'a different choice is a different intent')
  assert.deepEqual(await stored(await post(off, randomUUID(), { ...input, whatsappOptIn: true })), [null, null], 'nothing stored while off')
  // The order keeps that the number was checked, and only the server can say so.
  const address = async response => (await db.commerceOrder.findUniqueOrThrow({ where: { id: (await response.json()).data.id } })).deliveryAddress
  assert.deepEqual(await address(await post(on, randomUUID(), gift)), { ...gift.address, whatsappChecked: true })
  assert.deepEqual(await address(await post(off, randomUUID(), gift)), gift.address)
  assert.deepEqual(await refusal(on, { ...input, address: { ...input.address, whatsappChecked: true } }), [400, 'INVALID_INPUT'])
  // A gift carries the receiver's phone too, for the courier: needed while on, and only for a gift.
  const { receiverContact, ...noReceiver } = gift.address
  assert.deepEqual(await refusal(on, { ...gift, address: noReceiver }), [409, 'RECEIVER_PHONE_REQUIRED'])
  assert.equal((await post(off, randomUUID(), { ...gift, address: noReceiver })).status, 201)
  assert.deepEqual(await refusal(on, { ...input, address: { ...input.address, receiverContact } }), [400, 'INVALID_INPUT'])
  assert.deepEqual(await refusal(on, { ...gift, address: { ...gift.address, receiverContact: '98765' } }), [400, 'INVALID_INPUT'])
  assert.deepEqual(await stored(await post(on, randomUUID(), { ...gift, whatsappOptIn: true })), [null, null], 'never for a gift')
  // The checkout sends giftMessage whenever its gift option is on, even empty: any giftMessage, '' included, is a gift.
  for (const giftMessage of ['', '   ']) {
    const emptyGift = { ...gift, address: { ...gift.address, giftMessage } }
    assert.deepEqual(await stored(await post(on, randomUUID(), { ...emptyGift, whatsappOptIn: true })), [null, null], JSON.stringify(giftMessage))
  }
  const plain = randomUUID()
  assert.deepEqual(await stored(await post(on, plain, input)), [null, null])
  assert.equal((await post(on, plain, { ...input, whatsappOptIn: false })).status, 200, 'false is the same intent as leaving it out')
  for (const whatsappOptIn of ['yes', 1, null]) {
    assert.equal((await post(on, randomUUID(), { ...input, whatsappOptIn })).status, 400, String(whatsappOptIn))
  }
  assert.ok(!logs.some(line => line.includes(receiverContact.slice(3))), 'the receiver is never logged')
})

test('enquiry forms: the contact type, the WhatsApp tick, and one request received message from the stored enquiry', async t => {
  const logs = captureLogs(t)
  const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } })
  const serve = async store => {
    const server = express().use('/api/v1/inquiries', inquiryRoutes(store, fail)).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return 'http://127.0.0.1:' + server.address().port + '/api/v1/inquiries'
  }
  const on = await serve(postgresEnquiries(db, true))
  const off = await serve(postgresEnquiries(db))
  const send = async (body, { base = on, id = randomUUID() } = {}) => {
    const response = await fetch(base, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Inquiry-Request': '1', 'Idempotency-Key': id } })
    return { id, status: response.status, body: await response.json() }
  }
  const phone = '+919000071111'
  const contact = { type: 'contact', name: 'Meena Kumari', phone, message: 'Do you deliver on Sunday?', whatsappOptIn: true }
  // Contact: name, phone and message, no email or topic; anything else is refused.
  const first = await send(contact)
  assert.deepEqual([first.status, first.body.data], [201, { reference: first.id, whatsappQueued: true }])
  const stored = await db.customerEnquiry.findUniqueOrThrow({ where: { id: first.id } })
  assert.deepEqual([stored.subject, stored.email, stored.whatsappOptIn], ['Message to the shop', '', true])
  const repeat = await send(contact, { id: first.id })
  assert.deepEqual([repeat.status, repeat.body.data.whatsappQueued], [200, true])
  assert.equal(await db.enquiryNotification.count({ where: { enquiryId: first.id } }), 1, 'a repeat queues nothing more')
  const { phone: _p, ...noPhone } = contact
  for (const body of [noPhone, { ...contact, whatsappOptIn: 'yes' }, { ...contact, type: 'other' },
    { ...contact, extra: 1 }, { name: 'A', email: 'a@example.test', subject: 'Raise a concern', message: 'x', whatsappOptIn: true },
    { name: 'A', subject: 'Raise a concern', message: 'x' }]) {
    assert.equal((await send(body)).status, 400, JSON.stringify(body))
  }
  // Other forms keep email and topic; the tick is optional and nothing is queued without it, off, or for a non-Indian number.
  const bulk = await send({ name: 'Ravi', email: 'ravi@example.test', phone: '+919000071112', subject: topics['bulk-enquiry'].title,
    message: '200 boxes for a wedding', whatsappOptIn: true })
  assert.deepEqual([bulk.status, bulk.body.data.whatsappQueued], [201, true])
  const plain = await send({ name: 'Anu', email: 'anu@example.test', subject: 'Raise a concern', message: 'Late delivery' })
  assert.deepEqual([plain.status, plain.body.data.whatsappQueued], [201, false])
  const foreign = await send({ ...contact, phone: '+14155550100' })
  assert.deepEqual([foreign.status, foreign.body.error.code], [422, 'WHATSAPP_INDIA_ONLY'])
  assert.equal((await send({ ...contact, whatsappOptIn: false, phone: '+14155550100' })).status, 201, 'no tick, any number')
  const sameDay = await send({ ...contact, subject: 'Contact us' })
  assert.deepEqual([sameDay.status, sameDay.body.data.whatsappQueued], [201, false], 'one message per phone a day')
  assert.equal((await send(contact, { base: off })).body.data.whatsappQueued, false)

  // Earlier tests may leave due order rows; this run sees only its enquiry rows. Parameters come from the stored enquiry.
  const graphed = graph(() => ({ body: { messages: [{ id: 'wamid.enquiry' }] } }))
  const sender = whatsAppSender(db, config, graphed.request, readQuoteMessages({}))
  assert.deepEqual(await sender.runEnquiries(), { claimed: 2, sent: 2, retried: 0, failed: 0 })
  const sent = graphed.calls.map(call => [call.body.to, call.body.template.name, call.body.template.components[0].parameters[0].image.link,
    ...call.body.template.components[1].parameters.map(parameter => parameter.text)])
  const picture = 'https://images.example.test/brand/whatsapp-request-received.jpg'
  assert.deepEqual(sent.sort(), [
    ['919000071111', 'sks_request_received', picture, 'there', first.id, 'Message to the shop'],
    ['919000071112', 'sks_request_received', picture, 'there', bulk.id, 'Bulk order'],
  ].sort())
  assert.deepEqual(await sender.runEnquiries(), { claimed: 0, sent: 0, retried: 0, failed: 0 }, 'sent once')
  // 50 a day in all: with 50 rows today, a new number gets none.
  const filler = await db.$queryRaw`SELECT count(*)::int AS n FROM "EnquiryNotification" WHERE "createdAt" > now() - interval '1 day'`
  const extra = []
  for (let i = filler[0].n; i < 50; i++) {
    const id = randomUUID()
    extra.push(id)
    await db.customerEnquiry.create({ data: { id, name: 'Filler', email: '', subject: 'Message to the shop', message: 'x', phone: '+9190000' + String(72000 + i),
      notification: { create: { state: 'SENT', nextAttemptAt: new Date() } } } })
  }
  assert.equal((await send({ ...contact, phone: '+919000079990' })).body.data.whatsappQueued, false, 'the day cap')
  await db.customerEnquiry.deleteMany({ where: { id: { in: extra } } })
  // Erasing the enquiry takes its message row with it; logs carry codes only.
  await db.customerEnquiry.delete({ where: { id: first.id } })
  assert.equal(await db.enquiryNotification.count({ where: { enquiryId: first.id } }), 0)
  for (const line of logs) assert.ok(!line.includes('9000071111') && !line.includes('9000071112') && !line.includes(config.token), line)
})

test('the shop gets one message per paid order, at the number saved when it is sent', async t => {
  const logs = captureLogs(t)
  await settle()
  await db.$executeRaw`UPDATE "CommerceOrder" SET "paidAt" = now() - interval '2 days' WHERE "paidAt" IS NOT NULL` // earlier tests' orders
  t.after(() => db.orderAlert.deleteMany({}))
  const first = '+919876543210', second = '+919000070009'
  const save = phone => db.orderAlert.upsert({ where: { id: 1 }, create: { id: 1, phone, version: 1, updatedBy: 'fixture' }, update: { phone } })
  const messages = readQuoteMessages({})
  const { calls, request } = graph(() => ok())
  const sender = whatsAppSender(db, config, request, messages)
  const alert = async id => (await rows(id)).filter(row => row.channel === 'WA_SHOP_ORDER').map(row => [row.state, row.lastError])
  const pay = options => placeOrder({ optIn: false, ...options }).then(placed => placed.order)

  // No number saved, or an empty one: nothing.
  const order = await pay()
  assert.equal((await sender.run()).enqueued, 0)
  await save(null)
  assert.equal((await sender.run()).enqueued, 0)
  assert.deepEqual(await rows(order.id), [])

  // Saved: the paid order only, without the customer's consent, once however often the sender runs.
  await save(first)
  const others = [await pay({ paid: null }), await pay({ paid: Date.now() - 25 * hour }), await pay()]
  await db.commerceOrder.update({ where: { id: others[2].id }, data: { cancelledAt: new Date(), cancelReason: 'customer' } })
  assert.deepEqual(await sender.run(), { enqueued: 1, claimed: 1, sent: 1, retried: 0, failed: 0 })
  assert.equal((await sender.run()).claimed, 0)
  assert.deepEqual(await alert(order.id), [['SENT', null]], 'two runs, one row')
  for (const other of others) assert.deepEqual(await rows(other.id), [])
  assert.equal(calls.length, 1)
  assert.deepEqual([calls[0].body.to, calls[0].body.template.name], [first.slice(1), 'sks_new_order'])
  assert.deepEqual(calls[0].body.template.components, [{ type: 'body', parameters:
    [order.id.slice(0, 8).toUpperCase(), 'Fixture WhatsApp sweet 250g × 1', '1,249.50', '600001'].map(text => ({ type: 'text', text })) }], 'text header: no picture')

  // Queued, then changed before it is sent: the new number; removed: none.
  const moved = await pay()
  await sender.enqueue()
  await save(second)
  await sender.run()
  assert.equal(calls.at(-1).body.to, second.slice(1))
  const count = calls.length
  const removed = await pay()
  await sender.enqueue()
  await save(null)
  await sender.run()
  assert.deepEqual([await alert(moved.id), await alert(removed.id)], [[['SENT', null]], [['FAILED', 'NOT_ELIGIBLE']]])

  // Queued, then cancelled, too old or erased: nothing goes.
  await save(first)
  for (const [data, code] of [[{ cancelledAt: new Date(), cancelReason: 'customer' }, 'NOT_ELIGIBLE'], [{ paidAt: new Date(Date.now() - 25 * hour) }, 'GAVE_UP'],
    [{ deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } }, 'ERASED']]) {
    const late = await pay()
    await sender.enqueue()
    await db.commerceOrder.update({ where: { id: late.id }, data })
    await sender.run()
    assert.deepEqual(await alert(late.id), [['FAILED', code]])
  }
  assert.equal(calls.length, count)
  // Without the message settings the sender leaves this channel alone.
  await pay()
  assert.equal((await whatsAppSender(db, config, request).run()).enqueued, 0)
  for (const phone of [first, second]) clean(logs, phone)
})
