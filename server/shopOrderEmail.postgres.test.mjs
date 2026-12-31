import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { customerEmailSender, readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { orderEmailSender, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { readQuoteMessages, whatsAppSender } from './dist/server/infrastructure/whatsapp.js'

// The shop's own email per paid order. Tests never call Resend: the sender's fetch is injected; the key is a fake shape.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
test.after(() => db.$disconnect())

const key = 're_fixture_' + 'x'.repeat(24)
const config = readOrderEmail({ RESEND_API_KEY: key, AUTH_ORIGIN: 'https://shop.example.test' })
const hour = 60 * 60_000
const day = new Date('2026-12-12T00:00:00Z')
let shop

async function pay({ paid = Date.now(), ...data } = {}) {
  shop ??= {
    customer: await db.customer.create({ data: { firebaseUid: 'fixture-order-email', name: 'Priya Devi' } }),
    variant: (await db.product.create({ data: { name: 'Fixture email sweet', slug: 'fixture-email-sweet', description: 'Email exercise',
      category: { create: { name: 'Fixture email', slug: 'fixture-email' } },
      variants: { create: [{ sku: 'KS-9002-250g', weightGrams: 250, pricePaise: 124950 }] } }, include: { variants: true } })).variants[0],
  }
  return db.commerceOrder.create({ data: {
    customerId: shop.customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: day, deliverySlot: 'morning',
    deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000071234', street: '12 Fixture Street', city: 'Chennai', pincode: '600001' },
    subtotalPaise: 124950, deliveryPaise: 0, totalPaise: 124950, heldUntil: new Date(Date.now() + hour / 4), expiresAt: new Date(Date.now() + hour / 2),
    paymentState: paid ? 'PAID' : 'UNPAID', paidAt: paid ? new Date(paid) : null,
    lines: { create: { variantId: shop.variant.id, sku: 'KS-9002-250g', productName: 'Fixture email sweet', weightGrams: 250, quantity: 1,
      unitPricePaise: 124950, lineTotalPaise: 124950 } }, ...data } })
}
const row = async (order, channel = 'MAIL_SHOP_ORDER') => {
  const [found, ...more] = await db.commerceNotification.findMany({ where: { orderId: order.id, channel } })
  assert.equal(more.length, 0)
  return found && [found.state, found.lastError, found.attempts]
}
const due = order => db.$executeRaw`UPDATE "CommerceNotification" SET "nextAttemptAt" = now() - interval '1 second' WHERE "orderId" = ${order.id}::uuid`
const settle = () => db.$executeRaw`UPDATE "CommerceOrder" SET "paidAt" = now() - interval '2 days', "deliveryPaidAt" = "deliveryPaidAt" - interval '2 days' WHERE "paidAt" IS NOT NULL`
function resend(...answers) {
  const calls = []
  return { calls, request: async (_target, init) => {
    calls.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) })
    return Response.json({ id: 'mail-' + calls.length }, { status: answers.shift() ?? 200 })
  } }
}
function logsOf(t) {
  const lines = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')) })
  t.after(() => { for (const line of lines) assert.doesNotMatch(line, /re_fixture|gmail|9000071234|Gift|Chennai/) })
  return lines
}

test('each paid order gives one email, however often the sender runs; no other order gives any', async t => {
  logsOf(t)
  await settle()
  const order = await pay()
  const others = [await pay({ paid: null }), await pay({ paid: Date.now() - 25 * hour }), await pay({ cancelledAt: new Date(), cancelReason: 'customer' }),
    await pay({ deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } })]
  const { calls, request } = resend()
  const sender = orderEmailSender(db, config, request)
  await Promise.all([sender.run(), orderEmailSender(db, config, request).run()])
  await sender.run()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].subject, 'New order ' + order.id.slice(0, 8).toUpperCase())
  assert.match(calls[0].text, /Sweets: Fixture email sweet 250g × 1\nTown and PIN code: Chennai, 600001/)
  assert.deepEqual(await row(order), ['SENT', null, 1])
  for (const other of others) assert.equal(await row(other), undefined)
})

test('an order cancelled, refunded in full, erased or grown old while it waits gives no email', async t => {
  logsOf(t)
  await settle()
  const { calls, request } = resend(503, 503, 503, 503)
  const sender = orderEmailSender(db, config, request)
  for (const [data, code] of [[{ cancelledAt: new Date(), cancelReason: 'customer' }, 'NOT_ELIGIBLE'], [{ refunds: { create: { idempotencyKey: randomUUID(), amountPaise: 124950, reason: 'fixture', requestedBy: 'fixture' } } }, 'NOT_ELIGIBLE'],
    [{ paidAt: new Date(Date.now() - 25 * hour) }, 'GAVE_UP'], [{ deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } }, 'ERASED']]) {
    const order = await pay()
    await sender.run()
    assert.equal((await row(order))[0], 'QUEUED')
    await db.commerceOrder.update({ where: { id: order.id }, data })
    await due(order)
    const before = calls.length
    await sender.run()
    assert.equal(calls.length, before, code)
    assert.deepEqual((await row(order)).slice(0, 2), ['FAILED', code])
  }
})

test('a busy or failing Resend is tried again with the same key until 24 hours after payment, and stops the run', async t => {
  logsOf(t)
  await settle()
  const [first, second] = [await pay(), await pay()]
  const { calls, request } = resend(429, 200, 200)
  const sender = orderEmailSender(db, config, request)
  await sender.run()
  assert.equal(calls.length, 1, 'the second order waits for the next run')
  await due(first); await due(second)
  await sender.run()
  assert.equal(calls.length, 3)
  assert.equal(new Set(calls.map(call => call.key)).size, 2, 'the retry has the key of its first try')
  for (const order of [first, second]) assert.equal((await row(order))[0], 'SENT')

  // More tries than a WhatsApp message gets: a used-up daily allowance lasts for hours.
  await settle()
  const long = await pay()
  const busy = orderEmailSender(db, config, resend(...Array(12).fill(429)).request)
  for (let n = 0; n < 12; n++) { await busy.run(); await due(long) }
  assert.deepEqual(await row(long), ['QUEUED', 'RATE_LIMITED', 12])
})

test('a refused key keeps the email waiting and logs one fixed event', async t => {
  const logs = logsOf(t)
  await settle()
  const order = await pay()
  await orderEmailSender(db, config, resend(401).request).run()
  assert.deepEqual(await row(order), ['QUEUED', 'AUTH_ERROR', 0])
  assert.deepEqual(logs.filter(line => line.includes('auth')), ['{"event":"shop_mail_auth_failed"}'])
  await due(order)
  await orderEmailSender(db, config, resend().request).run()
  assert.deepEqual(await row(order), ['SENT', null, 1])
})

test('the WhatsApp sender leaves the email rows alone, and the email sender leaves the WhatsApp rows alone', async t => {
  logsOf(t)
  await settle()
  const order = await pay({ whatsappOptInAt: new Date(), whatsappOptInLabel: 'wa-v3' })
  await orderEmailSender(db, config, resend(503).request).run()
  await due(order)
  const whatsapp = whatsAppSender(db, { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'x'.repeat(40) },
    async () => Response.json({ messages: [{ id: 'wamid.x' }] }), readQuoteMessages({}))
  await whatsapp.enqueue()
  await orderEmailSender(db, config, resend(503).request).run()
  const state = async () => Object.fromEntries((await db.commerceNotification.findMany({ where: { orderId: order.id } })).map(item => [item.channel, item.state]))
  assert.deepEqual(await state(), { MAIL_SHOP_ORDER: 'QUEUED', WHATSAPP: 'QUEUED' })
  await due(order)
  await whatsapp.run()
  assert.deepEqual(await state(), { MAIL_SHOP_ORDER: 'QUEUED', WHATSAPP: 'SENT' })
})

// A paid delivery charge on an order whose own email is long done.
const payDelivery = (data = {}) => pay({ paid: Date.now() - 48 * hour, deliveryChargePaise: 20600, deliveryChargeStatus: 'PAID', deliveryPaidAt: new Date(), ...data })
const fullRefund = { refunds: { create: { idempotencyKey: randomUUID(), amountPaise: 124950, reason: 'fixture', requestedBy: 'fixture' } } }

test('each paid delivery charge gives the shop one email with the right next step, however often the sender runs', async t => {
  logsOf(t)
  await settle()
  const ago = hours => new Date(Date.now() - hours * hour)
  const [next, none, back] = [/\n\nNext: give the parcel to the courier\. [^\n]+\nOpen the orders: /, /\n\nOpen the orders: /, /\n\nThis order is cancelled\. Please send the delivery charge back: open the order\.\nOpen the orders: /]
  const cancelled = { cancelledAt: ago(2), cancelReason: 'customer' }
  const wanted = [[await payDelivery(), next], [await payDelivery({ dispatchedAt: ago(1) }), none], [await payDelivery(cancelled), back], [await payDelivery(fullRefund), back],
    // Sent, then cancelled: the charge was used, so it is kept, as the admin's order says. Paid after the cancel: it goes back.
    [await payDelivery({ dispatchedAt: ago(3), ...cancelled, deliveryPaidAt: ago(4) }), none], [await payDelivery({ dispatchedAt: ago(3), ...cancelled }), back]]
  const quiet = [await payDelivery({ deliveryPaidAt: ago(25) }), await payDelivery({ deliveryChargeStatus: 'SENT', deliveryPaidAt: null }), await payDelivery({ deliveryRefundedAt: new Date() }),
    await payDelivery({ deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } })]
  const { calls, request } = resend()
  const sender = orderEmailSender(db, config, request)
  await Promise.all([sender.run(), orderEmailSender(db, config, request).run()])
  await sender.run()
  assert.equal(calls.length, wanted.length)
  for (const [order, words] of wanted) {
    const number = order.id.slice(0, 8).toUpperCase()
    const mine = calls.filter(call => call.subject === 'Delivery charge paid: ' + number)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].to, 'srikanagadharasweets@gmail.com')
    assert.ok(mine[0].text.startsWith('Order: ' + number + '\nDelivery charge paid: ₹206\nTown and PIN code: Chennai, 600001\n\n'), mine[0].text)
    assert.match(mine[0].text, words)
    assert.deepEqual(await row(order, 'MAIL_SHOP_DC'), ['SENT', null, 1])
  }
  assert.doesNotMatch(JSON.stringify(calls), /Priya|Gift|9000071234|Fixture Street/)
  for (const order of quiet) assert.equal(await row(order, 'MAIL_SHOP_DC'), undefined)
})

test('a waiting delivery-paid email goes after a new order, counts its 24 hours from the delivery payment, and stops for an erased order', async t => {
  logsOf(t)
  await settle()
  const paid = await payDelivery()
  const fresh = await pay()
  const { calls, request } = resend(200, 503)
  const sender = orderEmailSender(db, config, request)
  await sender.run()
  assert.deepEqual(calls.map(call => call.subject), ['New order ' + fresh.id.slice(0, 8).toUpperCase(), 'Delivery charge paid: ' + paid.id.slice(0, 8).toUpperCase()])
  // The sweets were paid two days ago; only the delivery payment counts here.
  assert.deepEqual(await row(paid, 'MAIL_SHOP_DC'), ['QUEUED', 'PROVIDER_ERROR', 1])
  for (const [data, code] of [[{ deliveryPaidAt: new Date(Date.now() - 25 * hour) }, 'GAVE_UP'], [{ deliveryRefundedAt: new Date() }, 'NOT_ELIGIBLE'],
    [{ deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } }, 'ERASED']]) {
    const order = await payDelivery()
    await orderEmailSender(db, config, resend(503).request).run()
    await db.commerceOrder.update({ where: { id: order.id }, data })
    await due(order)
    const before = calls.length
    await sender.run()
    assert.equal(calls.length, before, code)
    assert.deepEqual((await row(order, 'MAIL_SHOP_DC')).slice(0, 2), ['FAILED', code])
  }
  // A failed try after the 24 hours is the last one.
  const late = await payDelivery()
  await orderEmailSender(db, config, async () => {
    await db.commerceOrder.update({ where: { id: late.id }, data: { deliveryPaidAt: new Date(Date.now() - 25 * hour) } })
    return new Response(null, { status: 503 })
  }).run()
  assert.deepEqual((await row(late, 'MAIL_SHOP_DC')).slice(0, 2), ['FAILED', 'GAVE_UP'])
})

test('the customers’ email sender leaves a waiting delivery-paid email alone', async t => {
  logsOf(t)
  await settle()
  const order = await payDelivery()
  await orderEmailSender(db, config, resend(503).request).run()
  await due(order)
  const { calls, request } = resend()
  await customerEmailSender(db, readCustomerMail(config, { AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' }), request).run()
  // Only this row counts: on a shared database the customers also get the emails of other files’ orders.
  const { id } = await db.commerceNotification.findFirstOrThrow({ where: { orderId: order.id, channel: 'MAIL_SHOP_DC' } })
  assert.deepEqual([calls.filter(call => call.key === id), await row(order, 'MAIL_SHOP_DC')], [[], ['QUEUED', 'PROVIDER_ERROR', 1]])
  await orderEmailSender(db, config, resend().request).run()
  assert.deepEqual(await row(order, 'MAIL_SHOP_DC'), ['SENT', null, 2])
})
