import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import express from 'express'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { customerEmailSender, readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { orderEmailSender, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'
import { courierChannel, readQuoteMessages, whatsAppSender } from './dist/server/infrastructure/whatsapp.js'

// The customer's own order emails. Tests never call Resend: the sender's fetch is injected; the key is a fake shape.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
test.after(() => db.$disconnect())

const key = 're_fixture_' + 'x'.repeat(24)
const env = { RESEND_API_KEY: key, AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' }
const shopConfig = readOrderEmail(env), config = readCustomerMail(shopConfig, env)
const hour = 60 * 60_000, ago = hours => new Date(Date.now() - hours * hour)
const erased = { erased: true, state: 'Tamil Nadu', pincode: '600001' }
const refund = amountPaise => ({ refunds: { create: { idempotencyKey: randomUUID(), amountPaise, reason: 'fixture', requestedBy: 'fixture' } } })
const cancelled = { cancelledAt: new Date(), cancelReason: 'customer', cancelRefundPaise: 100000 }
let variant

async function buyer(email = 'ravi@example.test') {
  return db.customer.create({ data: { firebaseUid: 'fixture-' + randomUUID(), name: 'Ravi Kumar', email } })
}
async function pay({ customer, linkAge = 0, ...data } = {}) {
  variant ??= (await db.product.create({ data: { name: 'Fixture customer sweet', slug: 'fixture-customer-sweet', description: 'Email exercise',
    category: { create: { name: 'Fixture customer', slug: 'fixture-customer' } },
    variants: { create: [{ sku: 'KS-9003-250g', weightGrams: 250, pricePaise: 124950 }] } }, include: { variants: true } })).variants[0]
  const order = await db.commerceOrder.create({ data: {
    customerId: (customer ?? await buyer()).id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: new Date('2026-12-12T00:00:00Z'), deliverySlot: 'morning',
    deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000071234', email: 'typed@example.test', street: '12 Fixture Street', city: 'Chennai', pincode: '600001' },
    subtotalPaise: 124950, deliveryPaise: 0, totalPaise: 124950, heldUntil: new Date(Date.now() + hour / 4), expiresAt: new Date(Date.now() + hour / 2),
    paymentState: 'PAID', paidAt: new Date(),
    lines: { create: { variantId: variant.id, sku: 'KS-9003-250g', productName: 'Fixture customer sweet', weightGrams: 250, quantity: 1,
      unitPricePaise: 124950, lineTotalPaise: 124950 } }, ...data } })
  if (data.deliveryLinkId) await linked(order.id, linkAge)
  return order
}
const linked = (reference, age = 0) => db.adminAuditEvent.create({ data: { actor: 'fixture', action: 'Delivery charge sent', reference, requestId: randomUUID(), occurredAt: ago(age) } })
const link = (name, age = 0) => ({ deliveryChargePaise: 12400, deliveryChargeStatus: 'SENT', deliveryLinkId: 'plink_' + name, deliveryLinkUrl: 'https://rzp.io/rzp/' + name, linkAge: age })
const linkChannel = name => courierChannel('plink_' + name).replace('WA_', 'ML_')
const old = { paidAt: ago(30) }
const states = async order => Object.fromEntries((await db.commerceNotification.findMany({ where: { orderId: order.id }, orderBy: { channel: 'asc' } }))
  .map(item => [item.channel, item.state === 'FAILED' ? item.lastError : item.state]))
const due = () => db.$executeRaw`UPDATE "CommerceNotification" SET "nextAttemptAt" = now() - interval '1 second' WHERE "state" = 'QUEUED'`
// Earlier orders and rows, of this file or another one on the same database, are over.
async function settle() {
  await db.$executeRaw`UPDATE "CommerceOrder" SET "paidAt" = CASE WHEN "paidAt" IS NULL THEN NULL ELSE now() - interval '2 days' END,
    "cancelledAt" = CASE WHEN "cancelledAt" IS NULL THEN NULL ELSE now() - interval '2 days' END, "dispatchedAt" = CASE WHEN "dispatchedAt" IS NULL THEN NULL ELSE now() - interval '2 days' END`
  await db.$executeRaw`UPDATE "CommercePayment" SET "failedAt" = now() - interval '2 days' WHERE "failedAt" IS NOT NULL`
  await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'FAILED', "lastError" = 'GAVE_UP', "leaseUntil" = NULL WHERE "state" IN ('QUEUED', 'SENDING')`
}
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
  // Node's own notice about the database driver ("pg@9.0") is not ours.
  t.after(() => { for (const line of lines.filter(line => !line.includes('DeprecationWarning'))) assert.doesNotMatch(line, /re_fixture|@|9000071234|Ravi|rzp|Chennai/) })
  return lines
}

test('each event gives the customer one email at the address of the account, however often the sender runs', async t => {
  logsOf(t)
  await settle()
  const orders = { paid: await pay(), gone: await pay({ ...old, ...cancelled }), charge: await pay({ ...old, ...link('one') }), sent: await pay({ ...old, dispatchedAt: new Date(), courierName: 'DTDC', trackingNumber: 'X1' }) }
  const { calls, request } = resend()
  const sender = customerEmailSender(db, config, request)
  await Promise.all([sender.run(), customerEmailSender(db, config, request).run()])
  await sender.run()
  const name = order => order.id.slice(0, 8).toUpperCase()
  assert.deepEqual(calls.map(call => call.subject).sort(), [`Your order ${name(orders.paid)} is confirmed`, `Your order ${name(orders.gone)} is cancelled`,
    `Delivery charge for your order ${name(orders.charge)}: ₹124`, `Your order ${name(orders.sent)} is on the way`].sort())
  assert.equal(new Set(calls.map(call => call.key)).size, 4)
  for (const call of calls) {
    assert.deepEqual([call.from, call.to, call.reply_to], ['Sri Kanagadhara Sweets <orders@shop.example.test>', 'ravi@example.test', 'srikanagadharasweets@gmail.com'])
    assert.doesNotMatch(JSON.stringify(call), /typed@|9000071234|Fixture Street/)
  }
  assert.deepEqual(await states(orders.paid), { MAIL_CONFIRMED: 'SENT' })
  assert.deepEqual(await states(orders.gone), { MAIL_CANCELLED: 'SENT' })
  assert.deepEqual(await states(orders.charge), { [linkChannel('one')]: 'SENT' })
  assert.deepEqual(await states(orders.sent), { MAIL_DISPATCH: 'SENT' })

  // A new link for the same order is a new email; the old one stays.
  await db.commerceOrder.update({ where: { id: orders.charge.id }, data: { deliveryLinkId: 'plink_two', deliveryLinkUrl: 'https://rzp.io/rzp/two' } })
  await linked(orders.charge.id)
  await sender.run()
  assert.equal(calls.length, 5)
  assert.match(calls[4].text, /Pay now: https:\/\/rzp\.io\/rzp\/two\n/)
})

test('no address, no money, an old event or an erased person gives no row', async t => {
  logsOf(t)
  await settle()
  const none = [await pay({ customer: await buyer(null) }), await pay({ paymentState: 'UNPAID', paidAt: null }), await pay(old), await pay({ deliveryAddress: erased }), await pay({ ...old, ...refund(124950) }),
    await pay({ ...old, ...cancelled, cancelRefundPaise: 0 }), await pay({ ...old, ...cancelled, cancelledAt: ago(25) }),
    await pay({ ...old, ...link('stale', 25) }), await pay({ ...old, ...link('paid'), deliveryChargeStatus: 'PAID' }), await pay({ ...old, ...link('else'), deliveryLinkUrl: 'https://evil.example/x' }),
    await pay({ ...old, dispatchedAt: ago(25) }), await pay({ ...old, ...cancelled, cancelledAt: ago(25), dispatchedAt: new Date() })]
  const { calls, request } = resend()
  await customerEmailSender(db, config, request).run()
  assert.equal(calls.length, 0)
  for (const [n, order] of none.entries()) assert.deepEqual(await states(order), {}, 'order ' + n)
})

test('the cancel email names a paid delivery charge only when it goes back', async t => {
  logsOf(t)
  const paid = { deliveryChargePaise: 20600, deliveryChargeStatus: 'PAID', deliveryPaidAt: ago(2) }
  const before = { ...old, ...cancelled, cancelledAt: ago(1) }
  for (const [data, sum] of [[{ ...before, ...paid }, '1,206'], [{ ...before, ...paid, deliveryRefundedAt: new Date() }, '1,206'],
    [{ ...before, ...paid, dispatchedAt: ago(3), deliveryPaidAt: ago(0.5) }, '1,206'], [{ ...before, ...paid, dispatchedAt: ago(1.5) }, '1,000'], [before, '1,000'],
    // Nothing of the sweets goes back: the email still goes for the charge alone, and not at all when that stays too.
    [{ ...before, ...paid, cancelRefundPaise: 0 }, '206'], [{ ...before, ...paid, cancelRefundPaise: 0, dispatchedAt: ago(1.5) }, null], [{ ...before, cancelRefundPaise: 0 }, null]]) {
    await settle()
    const order = await pay(data)
    const { calls, request } = resend()
    await customerEmailSender(db, config, request).run()
    assert.deepEqual(await states(order), sum ? { MAIL_CANCELLED: 'SENT' } : {})
    if (!sum) continue
    const mail = calls.find(call => call.subject.includes(order.id.slice(0, 8).toUpperCase()))
    assert.match(mail.text, new RegExp('Goes back to you: ₹' + sum + '\n'))
    assert.equal(mail.text.includes('You paid for delivery: ₹206'), sum !== '1,000')
  }
})

test('what changed while an email waits is seen before it is sent', async t => {
  logsOf(t)
  for (const [data, change, channel, code] of [
    [{}, cancelled, 'MAIL_CONFIRMED', 'NOT_ELIGIBLE'], [{}, refund(124950), 'MAIL_CONFIRMED', 'NOT_ELIGIBLE'], [{}, { deliveryAddress: erased }, 'MAIL_CONFIRMED', 'ERASED'],
    [{ ...old, ...link('three') }, { deliveryLinkId: 'plink_four' }, linkChannel('three'), 'NOT_ELIGIBLE'], [{ ...old, ...link('five') }, { deliveryChargeStatus: 'PAID' }, linkChannel('five'), 'NOT_ELIGIBLE'],
    [{ ...old, dispatchedAt: new Date() }, { dispatchedAt: null }, 'MAIL_DISPATCH', 'NOT_ELIGIBLE']]) {
    await settle()
    const order = await pay(data)
    const { calls, request } = resend(503)
    const sender = customerEmailSender(db, config, request)
    await sender.run()
    assert.equal((await states(order))[channel], 'QUEUED')
    await db.commerceOrder.update({ where: { id: order.id }, data: change })
    // Only the waiting row: a cancelled order also gets its own email.
    await db.commerceNotification.updateMany({ where: { orderId: order.id }, data: { nextAttemptAt: ago(1) } })
    await sender.run()
    assert.equal(calls.filter(call => call.key === calls[0].key).length, 1, channel + ' ' + code)
    assert.equal((await states(order))[channel], code)
  }
  // The address went away, or a day has passed since the event itself.
  for (const [age, code] of [[0, 'NOT_ELIGIBLE'], [25, 'GAVE_UP']]) {
    await settle()
    const order = await pay({ paidAt: ago(23) })
    const { calls, request } = resend(503)
    await customerEmailSender(db, config, request).run()
    if (age) await db.commerceOrder.update({ where: { id: order.id }, data: { paidAt: ago(age) } })
    else await db.customer.update({ where: { id: order.customerId }, data: { email: null } })
    await due()
    await customerEmailSender(db, config, request).run()
    assert.equal(calls.length, 1)
    assert.deepEqual(await states(order), { MAIL_CONFIRMED: code })
  }
})

test('a lease that runs out while an email is on its way: the second sender uses the same key and the late answer changes nothing', async t => {
  logsOf(t)
  await settle()
  const order = await pay()
  const { calls, request } = resend()
  const slow = async (target, init) => {
    await db.$executeRaw`UPDATE "CommerceNotification" SET "leaseUntil" = now() - interval '1 second' WHERE "orderId" = ${order.id}::uuid`
    await customerEmailSender(db, config, request).run()
    await request(target, init)
    return Response.json({}, { status: 503 })
  }
  await customerEmailSender(db, config, slow).run()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].key, calls[1].key, 'one key, so Resend sends one email')
  assert.deepEqual(await states(order), { MAIL_CONFIRMED: 'SENT' })
})

test('a row left in SENDING is checked again, and the address of an erased person is never read', async t => {
  logsOf(t)
  for (const [change, code] of [[cancelled, 'NOT_ELIGIBLE'], [refund(124950), 'NOT_ELIGIBLE'], [{ deliveryAddress: erased }, 'ERASED']]) {
    await settle()
    const order = await pay()
    await customerEmailSender(db, config, resend(503).request).run()
    await db.commerceOrder.update({ where: { id: order.id }, data: change })
    await db.$executeRaw`UPDATE "CommerceNotification" SET "state" = 'SENDING', "claimToken" = gen_random_uuid(), "leaseUntil" = now() - interval '1 second' WHERE "orderId" = ${order.id}::uuid`
    const { calls, request } = resend(), read = []
    const watched = new Proxy(db, { get: (target, name) => name === '$queryRaw'
      ? async (...query) => { const rows = await target.$queryRaw(...query); read.push(JSON.stringify(rows)); return rows }
      : typeof target[name] === 'function' ? target[name].bind(target) : target[name] })
    await customerEmailSender(watched, config, request).run()
    assert.equal((await states(order)).MAIL_CONFIRMED, code)
    assert.equal(calls.filter(call => call.subject.includes('confirmed')).length, 0)
    assert.ok(read.length)
    if (code === 'ERASED') assert.doesNotMatch(read.join(''), /@|Ravi/)
  }
})

test('the shop email and the customer emails never wait for each other, and WhatsApp takes neither', async t => {
  const logs = logsOf(t)
  await settle()
  const order = await pay({ whatsappOptInAt: new Date(), whatsappOptInLabel: 'wa-v3' })
  await customerEmailSender(db, config, resend(403).request).run()
  await orderEmailSender(db, shopConfig, resend().request).run()
  assert.deepEqual(await states(order), { MAIL_CONFIRMED: 'QUEUED', MAIL_SHOP_ORDER: 'SENT' })
  assert.deepEqual(logs.filter(line => line.includes('auth')), ['{"event":"shop_mail_auth_failed"}'])

  await settle()
  const next = await pay({ whatsappOptInAt: new Date(), whatsappOptInLabel: 'wa-v3' })
  await orderEmailSender(db, shopConfig, resend(429).request).run()
  await due()
  await customerEmailSender(db, config, resend().request).run()
  assert.deepEqual(await states(next), { MAIL_CONFIRMED: 'SENT', MAIL_SHOP_ORDER: 'QUEUED' })

  await settle()
  const last = await pay({ whatsappOptInAt: new Date(), whatsappOptInLabel: 'wa-v3' })
  await customerEmailSender(db, config, resend(503).request).run()
  await due()
  await whatsAppSender(db, { phoneNumberId: '1234567890', templateName: 'order_confirmed', language: 'en', token: 'EAAfixture' + 'x'.repeat(40) },
    async () => Response.json({ messages: [{ id: 'wamid.x' }] }), readQuoteMessages({})).run()
  assert.deepEqual(await states(last), { MAIL_CONFIRMED: 'QUEUED', WHATSAPP: 'SENT' })
})

test('a used-up daily allowance is tried again for hours, not eight times; the test shop writes to the shop only', async t => {
  logsOf(t)
  await settle()
  const order = await pay()
  const test = { ...env, CHECKOUT_MODE: 'staging' }
  const { calls, request } = resend(...Array(12).fill(429))
  const sender = customerEmailSender(db, readCustomerMail(readOrderEmail(test), test), request)
  for (let n = 0; n < 13; n++) { await sender.run(); await due() }
  assert.deepEqual(await states(order), { MAIL_CONFIRMED: 'SENT' })
  for (const call of calls) {
    assert.equal(call.to, 'srikanagadharasweets@gmail.com')
    assert.match(call.subject, /^TEST: Your order /)
    assert.doesNotMatch(JSON.stringify(call), /ravi@|typed@/)
  }
  await settle()
})

// The admin's order answer and the button of each email, with the senders behind it.
async function desk(t, emailsOn = true, stillFailed = undefined) {
  const server = express().use('/admin', postgresAdminRoutes(db, {}, (req, res, next) => {
    // 'revoked' passes the first guard and fails the write's second check.
    res.locals.checks = (res.locals.checks ?? 0) + 1
    if (req.get('X-Fixture-Admin') === 'revoked' && res.locals.checks > 1) return res.sendStatus(403)
    res.locals.adminUid = 'fixture-admin'
    res.locals.requestId ??= randomUUID()
    next()
  }, undefined, undefined, undefined, undefined, Date.now, false, undefined, emailsOn, undefined, stillFailed)).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/admin/orders/'
  const post = (id, body, admin = 'fixture') => fetch(base + id + '/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fixture-Admin': admin }, body: JSON.stringify(body) })
  const read = async order => (await (await fetch(base + order.id)).json()).data
  return { post, read,
    press: async (order, mail) => { const answer = await post(order.id, { mail }); return answer.status === 202 ? (await answer.json()).status : (await answer.json()).error.code },
    check: async (order, mail) => { const { state, reason, canSend } = (await read(order)).mails.find(item => item.mail === mail) ?? {}; return [state, reason, canSend] } }
}
const rowId = async (order, channel) => (await db.commerceNotification.findUnique({ where: { orderId_channel: { orderId: order.id, channel } } }))?.id
// An unpaid order whose last try to pay failed this many minutes ago.
const failedPay = (minutes, { customer, payment, ...data } = {}) => pay({ customer, paymentState: 'UNPAID', paidAt: null,
  payment: { create: { state: 'PENDING', providerOrderId: 'order_' + randomUUID().replaceAll('-', ''), failedAt: new Date(Date.now() - minutes * 60_000), failureCode: 'declined', ...payment } }, ...data })
const pressed = order => db.adminAuditEvent.findMany({ where: { action: 'Email sent by hand', reference: order.id }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }], select: { actor: true, detail: true } })

test('the admin sends an email by hand: a failed one, one that never went, and a sent one again, each once per click', async t => {
  logsOf(t)
  await settle()
  const { press, check, read } = await desk(t)
  const { calls, request } = resend()
  const customers = customerEmailSender(db, config, request), shop = orderEmailSender(db, shopConfig, request)
  const mine = order => calls.filter(call => call.subject.toUpperCase().includes(order.id.slice(0, 8).toUpperCase()))

  // 30 hours after the payment nothing goes by itself. By hand it does, to the account's address, and its 24 hours count from the click.
  const order = await pay(old)
  await customers.run()
  await shop.run()
  assert.deepEqual([await check(order, 'order_confirmed'), await states(order)], [['not_yet', null, true], {}])
  assert.equal(await press(order, 'order_confirmed'), 'queued')
  assert.deepEqual([await check(order, 'order_confirmed'), await press(order, 'order_confirmed')], [['waiting', null, false], 'MESSAGE_WAITING'])
  await customers.run()
  assert.deepEqual([mine(order).map(call => call.to), await check(order, 'order_confirmed')], [['ravi@example.test'], ['sent', null, true]])
  assert.ok((await read(order)).mails[0].at)
  // Once more, with a new id, because Resend would drop the old one.
  const first = await rowId(order, 'MAIL_CONFIRMED')
  assert.equal(await press(order, 'order_confirmed'), 'queued')
  const second = await rowId(order, 'MAIL_CONFIRMED')
  await customers.run()
  assert.deepEqual([mine(order).map(call => call.key), first === second], [[first, second], false])
  // The third is the last one of the day, however many clicks come at once; other emails and other orders have their own count.
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => press(order, 'order_confirmed')))).sort(), ['MESSAGE_WAITING', 'MESSAGE_WAITING', 'queued'])
  await customers.run()
  assert.equal(await press(order, 'order_confirmed'), 'MAIL_LIMIT')
  assert.deepEqual([await states(order), mine(order).length], [{ MAIL_CONFIRMED: 'SENT' }, 3])
  await db.adminAuditEvent.updateMany({ where: { reference: order.id }, data: { occurredAt: ago(25) } })
  assert.equal(await press(order, 'order_confirmed'), 'queued')
  assert.deepEqual(await pressed(order), Array(4).fill({ actor: 'fixture-admin', detail: 'order_confirmed' }))

  // The shop's own email too, and a busy service doesn't end it, although the payment is 30 hours old.
  assert.equal(await press(order, 'shop_new_order'), 'queued')
  const busy = resend(503)
  await orderEmailSender(db, shopConfig, busy.request).run()
  assert.deepEqual([busy.calls.map(call => call.to), await check(order, 'shop_new_order')], [['srikanagadharasweets@gmail.com'], ['waiting', 'NO_ANSWER', true]])
  // It waits for its next try: now, as the same email.
  const waiting = await rowId(order, 'MAIL_SHOP_ORDER')
  // Not while the sender has it in hand.
  await db.commerceNotification.update({ where: { id: waiting }, data: { state: 'SENDING', leaseUntil: new Date(Date.now() + 60_000) } })
  assert.equal(await press(order, 'shop_new_order'), 'MESSAGE_WAITING')
  await db.commerceNotification.update({ where: { id: waiting }, data: { state: 'QUEUED', leaseUntil: null } })
  assert.equal(await press(order, 'shop_new_order'), 'queued')
  assert.deepEqual([await rowId(order, 'MAIL_SHOP_ORDER'), await check(order, 'shop_new_order')], [waiting, ['waiting', null, false]])
  await shop.run()
  assert.equal((await db.commerceNotification.findUnique({ where: { id: waiting } })).attempts, 2)
  assert.deepEqual([mine(order).at(-1).key, await check(order, 'shop_new_order')], [waiting, ['sent', null, true]])

  // Two clicks at once: one email.
  const twice = await pay(old)
  assert.deepEqual((await Promise.all([press(twice, 'order_confirmed'), press(twice, 'order_confirmed')])).sort(), ['MESSAGE_WAITING', 'queued'])
  // A failed one, sent again with the stored courier details.
  const sent = await pay({ ...old, dispatchedAt: ago(40), courierName: 'DTDC', trackingNumber: 'X1' })
  await db.commerceNotification.create({ data: { orderId: sent.id, channel: 'MAIL_DISPATCH', state: 'FAILED', lastError: 'GAVE_UP', nextAttemptAt: new Date() } })
  assert.deepEqual([await check(sent, 'order_on_its_way'), await press(sent, 'order_on_its_way')], [['failed', 'GAVE_UP', true], 'queued'])
  await customers.run()
  assert.match(mine(sent)[0].text, /DTDC[\s\S]*X1/)
  await db.adminAuditEvent.createMany({ data: [1, 2].map(() => ({ actor: 'fixture', action: 'Order on the way sent again', reference: sent.id, requestId: randomUUID() })) })
  assert.equal(await press(sent, 'order_on_its_way'), 'MAIL_LIMIT')
})

test('an email by hand is refused when it does not fit, has no address, or the browser asks for more than its name', async t => {
  logsOf(t)
  await settle()
  const { post, press, check, read } = await desk(t)
  const order = await pay(old)
  for (const body of [{}, { mail: 'anything' }, { mail: 'order_confirmed', to: 'x@example.test' }, { mail: 'order_confirmed', text: 'x' }]) assert.equal((await post(order.id, body)).status, 400)
  assert.deepEqual([(await post('x', { mail: 'order_confirmed' })).status, (await post(randomUUID(), { mail: 'order_confirmed' })).status, (await post(order.id, { mail: 'order_confirmed' }, 'revoked')).status], [400, 404, 403])
  for (const mail of ['order_cancelled', 'delivery_charge', 'order_on_its_way', 'shop_charge_paid']) assert.equal(await press(order, mail), 'NOT_ALLOWED_NOW', mail)
  // An old link doesn't work any more: refused, and the sender refuses it too.
  const late = await pay({ ...old, ...link('late', 7 * 24 + 1) }), works = await pay({ ...old, ...link('works', 3 * 24) })
  assert.deepEqual([await press(late, 'delivery_charge'), await press(works, 'delivery_charge')], ['NOT_ALLOWED_NOW', 'queued'])
  await db.adminAuditEvent.create({ data: { actor: 'fixture', action: 'Email sent by hand', reference: late.id, detail: 'delivery_charge', requestId: randomUUID() } })
  await db.commerceNotification.create({ data: { orderId: late.id, channel: linkChannel('late'), nextAttemptAt: new Date() } })
  const { calls, request } = resend()
  await customerEmailSender(db, config, request).run()
  assert.deepEqual([await states(late), await states(works), calls.length], [{ [linkChannel('late')]: 'NOT_ELIGIBLE' }, { [linkChannel('works')]: 'SENT' }, 1])
  // No address, erased, archived, cancelled; and with emails off there are no checks at all.
  const nobody = await pay({ ...old, customer: await buyer(null) })
  assert.deepEqual([await press(nobody, 'order_confirmed'), await check(nobody, 'order_confirmed')], ['NO_EMAIL', ['failed', 'NO_EMAIL', false]])
  assert.equal(await press(await pay({ ...old, deliveryAddress: erased }), 'order_confirmed'), 'NOT_ALLOWED_NOW')
  assert.equal(await press(await pay({ ...old, adminArchivedAt: new Date() }), 'order_confirmed'), 'NOT_FOUND')
  assert.equal(await press(await pay({ ...old, ...cancelled }), 'order_confirmed'), 'NOT_ALLOWED_NOW')
  const off = await desk(t, false)
  assert.deepEqual([await off.press(order, 'order_confirmed'), (await off.read(order)).mails, (await read(order)).paymentFailed], ['NO_EMAIL', [], null])
  assert.deepEqual([await states(order), await pressed(order)], [{}, []])
})

test('a failed payment: one email per order, 15 minutes after the last try, only while nothing else happened', async t => {
  logsOf(t)
  await settle()
  const failed = await failedPay(16)
  const capture = { create: { providerPaymentId: 'pay_' + randomUUID().replaceAll('-', ''), amountPaise: 124950, currency: 'INR', providerCreatedAt: new Date(), reason: 'UNVERIFIED' } }
  const quiet = { early: await failedPay(14), old: await failedPay(24 * 60 + 1), none: await failedPay(0, { payment: { failedAt: null } }), checking: await failedPay(16, { payment: { reportedAt: new Date() } }),
    paid: await failedPay(16, { paymentState: 'PAID', paidAt: ago(30) }), review: await failedPay(16, { paymentState: 'PAYMENT_REVIEW' }), gone: await failedPay(16, { cancelledAt: new Date(), cancelReason: 'customer' }),
    quote: await failedPay(16, { quoteState: 'QUOTED' }), late: await failedPay(16, { captures: capture }), nobody: await failedPay(16, { customer: await buyer(null) }), erased: await failedPay(16, { deliveryAddress: erased }) }
  const { calls, request } = resend()
  const asked = [], clicks = []
  let answer = async () => 'failed'
  const sender = customerEmailSender(db, config, request, id => { asked.push(id); return answer() })
  await Promise.all([sender.run(), sender.run()])
  await sender.run()
  assert.deepEqual(asked, [failed.id])
  assert.deepEqual([calls.map(call => call.to), await states(failed)], [['ravi@example.test'], { MAIL_PAY_FAILED: 'SENT' }])
  assert.match(calls[0].text, /your payment did not go through, so your order is not confirmed[\s\S]*₹1,249\.50/)
  for (const [name, order] of Object.entries(quiet)) assert.deepEqual(await states(order), {}, name)
  // A second failure of the same order: no second email by itself, but the shop can send it.
  await db.commercePayment.update({ where: { orderId: failed.id }, data: { failedAt: new Date(Date.now() - 17 * 60_000) } })
  await sender.run()
  const { press, check, read, post } = await desk(t, true, id => { clicks.push(id); return answer() })
  const { mails, paymentFailed } = await read(failed)
  assert.deepEqual([calls.length, mails.map(({ mail, to, state }) => [mail, to, state]), paymentFailed.reason], [1, [['payment_failed', 'customer', 'sent']], 'declined'])
  assert.deepEqual([await press(failed, 'payment_failed'), await press(quiet.old, 'payment_failed'), await press(quiet.early, 'payment_failed'), await press(quiet.gone, 'payment_failed')],
    ['queued', 'queued', 'MESSAGE_WAITING', 'NOT_ALLOWED_NOW'])
  // Paid before the email went out: it no longer fits.
  await db.commerceOrder.update({ where: { id: quiet.old.id }, data: { paymentState: 'PAID', paidAt: ago(30) } })
  await sender.run()
  // The customer paid another order after the failure: no email, no check and no send button. One paid before it changes nothing.
  const ravi = await buyer(), again = await failedPay(20, { customer: ravi }), meera = await buyer(), before = await failedPay(20, { customer: meera })
  await db.commerceNotification.createMany({ data: [again, before].map(({ id }) => ({ orderId: id, channel: 'MAIL_PAY_FAILED', nextAttemptAt: new Date() })) })
  await pay({ customer: ravi, paidAt: new Date(Date.now() - 60_000) })
  await pay({ customer: meera, paidAt: ago(1) })
  const enqueued = await failedPay(20, { customer: ravi })
  await sender.run()
  assert.deepEqual([await states(again), await states(before), await states(enqueued)], [{ MAIL_PAY_FAILED: 'NOT_ELIGIBLE' }, { MAIL_PAY_FAILED: 'SENT' }, {}])
  assert.deepEqual([(await read(enqueued)).mails, await press(enqueued, 'payment_failed')], [[], 'NOT_ALLOWED_NOW'])
  // A newer try failed too, or the failure is fresh again: this email goes, and a new one comes after its own 15 minutes.
  const twice = await failedPay(16), fresh = await failedPay(5)
  await db.commerceNotification.create({ data: { orderId: fresh.id, channel: 'MAIL_PAY_FAILED', nextAttemptAt: new Date() } })
  answer = async () => 'later'
  await sender.run()
  assert.deepEqual([await states(twice), await states(fresh), asked.includes(fresh.id)], [{}, {}, false])
  answer = async () => 'failed'
  await sender.run()
  assert.deepEqual([await states(twice), await states(fresh), await check(fresh, 'payment_failed')], [{ MAIL_PAY_FAILED: 'SENT' }, {}, ['waiting', 'ANOTHER_TRY', false]])
  // By hand Razorpay is asked before anything is queued: a refusal or no answer changes nothing and uses up no send.
  const byHand = await failedPay(25 * 60)
  for (const [reply, status, words] of [[async () => 'no', 409, 'Razorpay still shows a payment for this order. Check it there first.'],
    [async () => 'later', 409, 'The customer tried again a short time ago. Look here again in 15 minutes.'],
    [async () => { throw new Error('Razorpay is down') }, 503, 'Razorpay did not answer. Try again in a minute.']]) {
    answer = reply
    const refused = await post(byHand.id, { mail: 'payment_failed' })
    assert.deepEqual([refused.status, (await refused.json()).error.message], [status, words])
  }
  assert.deepEqual([await states(byHand), await pressed(byHand)], [{}, []])
  // It is not asked when the email doesn't fit anyway, or for another email.
  clicks.length = 0
  answer = async () => 'failed'
  await press(quiet.gone, 'payment_failed')
  await press(quiet.paid, 'order_confirmed')
  assert.deepEqual([await press(byHand, 'payment_failed'), clicks], ['queued', [byHand.id]])
  await sender.run()
  assert.deepEqual(await states(byHand), { MAIL_PAY_FAILED: 'SENT' })
  const sentSoFar = calls.length
  // Razorpay doesn't answer: later. It shows money: never. And a sender that can't ask sends none.
  const open = await failedPay(16), money = await failedPay(16), unasked = await failedPay(16)
  await customerEmailSender(db, config, request).run()
  for (const order of [open, money, unasked]) assert.deepEqual(await states(order), { MAIL_PAY_FAILED: 'NOT_ELIGIBLE' })
  await db.commerceNotification.deleteMany({ where: { orderId: { in: [open.id, money.id] } } })
  answer = async () => { throw new Error('Razorpay is down') }
  await sender.run()
  assert.equal((await states(open)).MAIL_PAY_FAILED, 'QUEUED')
  answer = async () => asked.at(-1) === open.id ? 'failed' : 'no'
  await due()
  await sender.run()
  assert.deepEqual([await states(open), await states(money)], [{ MAIL_PAY_FAILED: 'SENT' }, { MAIL_PAY_FAILED: 'NOT_ELIGIBLE' }])
  assert.deepEqual([calls.length - sentSoFar + 1, await states(quiet.old), await check(quiet.old, 'payment_failed')], [2, { MAIL_PAY_FAILED: 'NOT_ELIGIBLE' }, [undefined, undefined, undefined]])
})
