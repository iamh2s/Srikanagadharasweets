import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import express from 'express'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { postgresAdminRoutes } from './dist/server/infrastructure/postgresAdmin.js'

// "Order delivered" with the customer's code (owner, 2 Jan 2027). The file's name puts it after orders.postgres, which needs an empty database. Tests never call Resend: the routes' fetch is injected; the key is a fake shape.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
test.after(() => db.$disconnect())

const env = { RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' }
const mailOf = change => { const all = { ...env, ...change }; return readCustomerMail(readOrderEmail(all), all) }
const ago = hours => new Date(Date.now() - hours * 3_600_000)
const share = { couponCode: 'DELIV5', couponPercent: 10, couponSharePercent: 5, discountPaise: 10000, totalPaise: 90000 }

async function place({ email = 'ravi@example.test', ...data } = {}) {
  const customer = await db.customer.create({ data: { firebaseUid: 'fixture-' + randomUUID(), name: 'Ravi Kumar', email } })
  return db.commerceOrder.create({ data: { customerId: customer.id, idempotencyKey: randomUUID(), intentHash: '0'.repeat(64), dispatchDate: new Date('2026-12-12T00:00:00Z'), deliverySlot: 'morning',
    deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000071234', email: 'typed@example.test', street: '12 Fixture Street', city: 'Chennai', pincode: '600001' },
    subtotalPaise: 100000, deliveryPaise: 0, totalPaise: 100000, heldUntil: ago(-1), expiresAt: ago(-2), paymentState: 'PAID', paidAt: ago(41), dispatchedAt: ago(30), ...data } })
}
// Every line the server logs must be free of the code, the address and the person.
function watchLogs(t) {
  const lines = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')) })
  t.after(() => { for (const line of lines.filter(line => !line.includes('DeprecationWarning'))) assert.doesNotMatch(line, /re_fixture|@|Ravi|\d{3} \d{3}/) })
  return lines
}
async function desk(t, { mail = mailOf(), answers = [] } = {}) {
  const calls = []
  const request = async (_target, init) => {
    calls.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) })
    const answer = answers.shift() ?? 200
    if (answer === 'timeout') throw Object.assign(new Error('fixture'), { name: 'TimeoutError' })
    return Response.json({ id: 'mail-' + calls.length }, { status: answer })
  }
  const server = express().use('/admin', postgresAdminRoutes(db, {}, (req, res, next) => {
    // 'revoked' passes the first guard and fails the write's second check.
    res.locals.checks = (res.locals.checks ?? 0) + 1
    if (req.get('X-Fixture-Admin') === 'revoked' && res.locals.checks > 1) return res.sendStatus(403)
    res.locals.adminUid = 'fixture-admin'
    res.locals.requestId ??= randomUUID()
    next()
  }, undefined, undefined, undefined, undefined, Date.now, false, undefined, Boolean(mail), undefined, undefined, mail ?? undefined, request)).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/admin'
  const post = async (path, body, admin = 'fixture') => {
    const response = await fetch(base + '/orders/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fixture-Admin': admin }, body: JSON.stringify(body) })
    const answer = await response.json().catch(() => ({}))
    return [response.status, answer.error?.code ?? answer.data]
  }
  return { calls, post, read: async path => (await (await fetch(base + path)).json()).data,
    press: (order, ...rest) => post(order.id + '/delivery-code', {}, ...rest), type: (order, code, ...rest) => post(order.id + '/delivered', { code }, ...rest),
    codeIn: (n = calls.length - 1) => calls[n].text.match(/Your code: (\d{3}) (\d{3})/).slice(1).join('') }
}
const saved = order => db.deliveryCode.findUnique({ where: { orderId: order.id } })
const noted = async order => (await db.adminAuditEvent.findMany({ where: { reference: order.id }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] })).map(row => row.action)
// A code that is surely wrong.
const other = code => String((Number(code) + 1) % 1_000_000).padStart(6, '0')
// The 15 seconds after a send are over.
const later = order => db.deliveryCode.update({ where: { orderId: order.id }, data: { sentAt: ago(1) } })

test('a press emails the customer a code; only the right one confirms the delivery, once, and only then the share is earned', async t => {
  watchLogs(t)
  const { calls, press, type, read, codeIn } = await desk(t)
  await db.coupon.upsert({ where: { code: 'DELIV5' }, update: {}, create: { code: 'DELIV5', percentOff: 10, ownerName: 'Fixture Ravi', ownerPhone: '+919000000299', ownerPercent: 5, updatedBy: 'fixture' } })
  const sums = async () => { const { owner } = (await read('/coupons')).find(row => row.code === 'DELIV5'); return [owner.waitingPaise, owner.earnedPaise, owner.toPayPaise] }
  const before = await sums()
  const order = await place(share)
  const shown = async () => { const { stage, sentAt, deliveredAt, deliveryCode } = await read('/orders/' + order.id); return { stage, sentAt, deliveredAt, deliveryCode } }
  const start = { stage: 'sent', sentAt: order.dispatchedAt.toISOString(), deliveredAt: null, deliveryCode: null }
  assert.deepEqual(await shown(), start)
  // On its way: the share waits.
  assert.deepEqual(await sums(), [before[0] + 4500, before[1], before[2]])

  const [status, times] = await press(order)
  assert.deepEqual([status, Object.keys(times), Date.parse(times.expiresAt) - Date.parse(times.sentAt)], [200, ['sentAt', 'expiresAt'], 3 * 86_400_000])
  const code = codeIn(), [mail] = calls
  // To the address of the account, never the one typed at the checkout.
  assert.deepEqual([calls.length, mail.to, mail.from, mail.reply_to, mail.subject], [1, 'ravi@example.test', 'Sri Kanagadhara Sweets <orders@shop.example.test>', 'srikanagadharasweets@gmail.com',
    'Your delivery code for order ' + order.id.slice(0, 8).toUpperCase()])
  const row = await saved(order)
  assert.match(row.mac, /^[0-9a-f]{64}$/)
  assert.notEqual(row.mac, createHash('sha256').update(code).digest('hex'))
  const audit = JSON.stringify(await db.adminAuditEvent.findMany({ where: { reference: order.id } }))
  assert.ok(audit.includes(mail.key) && !audit.includes(code) && !audit.includes('@'), 'the key is the audit row; no code and no address in it')
  assert.deepEqual(await shown(), { ...start, deliveryCode: times })

  assert.deepEqual(await type(order, other(code)), [422, 'WRONG_CODE'])
  assert.equal((await shown()).stage, 'sent')
  const [done, answer] = await type(order, code)
  assert.deepEqual([done, Object.keys(answer)], [200, ['deliveredAt']])
  assert.deepEqual([await shown(), await saved(order)], [{ ...start, stage: 'delivered', deliveredAt: answer.deliveredAt }, null])
  assert.deepEqual(await sums(), [before[0], before[1] + 4500, before[2] + 4500])
  // Used up: neither the code nor the button does anything more.
  assert.deepEqual([await type(order, code), await press(order), calls.length], [[409, 'ALREADY_DELIVERED'], [409, 'ALREADY_DELIVERED'], 1])
  assert.deepEqual(await noted(order), ['Delivery code sent', 'Wrong delivery code', 'Order delivered'])
  // The admin's list filters by the new stage, and "Sent" no longer has it.
  const listed = async stage => (await read('/orders?stage=' + stage)).some(item => item.reference === order.id)
  assert.deepEqual([await listed('delivered'), await listed('sent')], [true, false])
})

test('at most 3 codes in 24 hours, one for a double press, and only the newest works', async t => {
  watchLogs(t)
  const { calls, press, type, codeIn } = await desk(t, { answers: [200, 503] })
  const order = await place()
  assert.deepEqual((await Promise.all([press(order), press(order), press(order)])).map(([status, code]) => [status, typeof code === 'string' ? code : 'sent']).sort(), [[200, 'sent'], [409, 'JUST_SENT'], [409, 'JUST_SENT']])
  const first = codeIn(0)
  await later(order)
  // One that did not go out counts for nothing, its code is gone, and the next press works at once.
  assert.deepEqual([await press(order), await saved(order), await type(order, codeIn(1))], [[503, 'MAIL_NOT_SENT'], null, [410, 'CODE_EXPIRED']])
  assert.equal((await press(order))[0], 200)
  const second = codeIn(2)
  if (first !== second) assert.deepEqual(await type(order, first), [422, 'WRONG_CODE'])
  await later(order)
  assert.equal((await press(order))[0], 200)
  assert.equal((await saved(order)).wrongTries, 0, 'a new code has fresh tries')
  await later(order)
  assert.deepEqual([await press(order), calls.length, new Set(calls.map(call => call.key)).size], [[409, 'MAIL_LIMIT'], 4, 4])
  // The one that is out still works, and another order has its own count.
  assert.equal((await press(await place()))[0], 200)
  assert.equal((await type(order, codeIn(3)))[0], 200)
  // A day later there are new ones.
  const old = await place()
  await db.adminAuditEvent.createMany({ data: [1, 2, 3].map(() => ({ actor: 'fixture', action: 'Delivery code sent', reference: old.id, requestId: randomUUID(), occurredAt: ago(25) })) })
  assert.equal((await press(old))[0], 200)
})

test('5 wrong tries end a code, also when they come at once; so does the 3rd day', async t => {
  watchLogs(t)
  const { press, type, read, codeIn } = await desk(t)
  const order = await place()
  await press(order)
  const code = codeIn()
  assert.deepEqual((await Promise.all(Array.from({ length: 8 }, () => type(order, other(code))))).map(([, answer]) => answer).sort(), [...Array(4).fill('TOO_MANY_TRIES'), ...Array(4).fill('WRONG_CODE')])
  assert.deepEqual([await type(order, code), (await read('/orders/' + order.id)).deliveryCode, (await saved(order)).wrongTries], [[429, 'TOO_MANY_TRIES'], null, 5])
  await later(order)
  await press(order)
  await db.deliveryCode.update({ where: { orderId: order.id }, data: { expiresAt: new Date() } })
  assert.deepEqual([await type(order, codeIn()), (await read('/orders/' + order.id)).deliveryCode], [[410, 'CODE_EXPIRED'], null])
  // The server got a new mail key: an open code no longer fits, a new one does.
  const rekeyed = await desk(t, { mail: mailOf({ RESEND_API_KEY: 're_fixture_' + 'y'.repeat(24) }) })
  const open = await place()
  await press(open)
  assert.deepEqual(await rekeyed.type(open, codeIn()), [422, 'WRONG_CODE'])
  await later(open)
  await rekeyed.press(open)
  assert.equal((await rekeyed.type(open, rekeyed.codeIn()))[0], 200)
  // Two right ones at once: one delivery.
  const twice = await place()
  await press(twice)
  assert.deepEqual((await Promise.all([type(twice, codeIn()), type(twice, codeIn())])).map(([status]) => status).sort(), [200, 409])
  assert.deepEqual((await noted(twice)).filter(action => action === 'Order delivered').length, 1)
})

test('no code for an order that is not on its way, has no address or is not there, for more than the code, or from an admin who lost the access', async t => {
  const lines = watchLogs(t)
  const { calls, post, press, type } = await desk(t)
  const order = await place()
  for (const [refused, data] of [['NOT_SENT_YET', { dispatchedAt: null }], ['NOT_SENT_YET', { dispatchedAt: null, paymentState: 'UNPAID', paidAt: null }], ['ORDER_CANCELLED', { cancelledAt: new Date(), cancelReason: 'customer', cancelRefundPaise: 80000 }]]) {
    const row = await place(data)
    assert.deepEqual([await press(row), await type(row, '123456')], [[409, refused], [409, refused]])
  }
  for (const data of [{ email: null }, { email: 'a b@example.test' }, { deliveryAddress: { erased: true, state: 'Tamil Nadu', pincode: '600001' } }]) assert.deepEqual(await press(await place(data)), [409, 'NO_EMAIL'])
  assert.deepEqual([await post(randomUUID() + '/delivery-code', {}), await post(randomUUID() + '/delivered', { code: '123456' })], Array(2).fill([404, 'ORDER_NOT_FOUND']))
  for (const [path, body] of [['x/delivery-code', {}], [order.id + '/delivery-code', { to: 'x@example.test' }], [order.id + '/delivery-code', []], ['x/delivered', { code: '123456' }], ...['12345', '1234567', '12345a', ' 123456', 123456, '١٢٣٤٥٦', null].map(code => [order.id + '/delivered', { code }]),
    [order.id + '/delivered', {}], [order.id + '/delivered', { code: '123456', deliveredAt: 'now' }]]) assert.deepEqual(await post(path, body), [400, 'INVALID_INPUT'], path + JSON.stringify(body))
  assert.deepEqual([(await press(order, 'revoked'))[0], (await type(order, '123456', 'revoked'))[0], await type(order, '123456')], [403, 403, [410, 'CODE_EXPIRED']])
  assert.deepEqual([calls, await saved(order), await noted(order)], [[], null, []])
  // Emails off: nothing is made.
  const silent = await desk(t, { mail: null })
  assert.deepEqual([await silent.press(order), await silent.type(order, '123456'), await saved(order)], [[503, 'MAIL_OFF'], [503, 'MAIL_OFF'], null])
  // No answer, or a refused key: said, noted, and no code stays.
  const broken = await desk(t, { answers: ['timeout', 401] })
  assert.deepEqual([await broken.press(order), await broken.press(order), await saved(order)], [[503, 'MAIL_NOT_SENT'], [503, 'MAIL_NOT_SENT'], null])
  assert.deepEqual(await noted(order), ['Delivery code sent', 'Delivery code not sent', 'Delivery code sent', 'Delivery code not sent'])
  assert.deepEqual(lines.filter(line => line.includes('shop_mail')), ['{"event":"shop_mail_auth_failed"}'])
})

test('the test shop sends the code only to the shop’s own inbox', async t => {
  watchLogs(t)
  const { calls, press, type, codeIn } = await desk(t, { mail: mailOf({ CHECKOUT_MODE: 'staging' }) })
  const order = await place()
  assert.equal((await press(order))[0], 200)
  assert.deepEqual([calls[0].to, calls[0].from, calls[0].subject.startsWith('TEST: Your delivery code')], ['srikanagadharasweets@gmail.com', 'onboarding@resend.dev', true])
  assert.ok(!JSON.stringify(calls).includes('ravi@'))
  assert.equal((await type(order, codeIn()))[0], 200)
})

test('the migration keeps a share that the sending had already earned, touches no other order, and the database refuses a delivery before the sending', async () => {
  const update = readFileSync(new URL('./prisma/migrations/20270102000200_delivery_code/migration.sql', import.meta.url), 'utf8').match(/^UPDATE "CommerceOrder"[^;]+;/m)[0]
  const rows = [await place(share), await place(), await place({ ...share, dispatchedAt: null })]
  const undo = new Error('undo')
  await db.$transaction(async tx => {
    await tx.$executeRawUnsafe(update)
    const after = await Promise.all(rows.map(({ id }) => tx.commerceOrder.findUniqueOrThrow({ where: { id } })))
    assert.deepEqual(after.map(row => row.deliveredAt), [rows[0].dispatchedAt, null, null])
    throw undo
  }).catch(error => { if (error !== undo) throw error })
  await assert.rejects(db.commerceOrder.update({ where: { id: rows[2].id }, data: { deliveredAt: new Date() } }), /CommerceOrder_delivered_when_sent/)
})
