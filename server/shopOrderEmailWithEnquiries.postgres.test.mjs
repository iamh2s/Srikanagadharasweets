import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { enquiryEmailSender, receiptSender } from './dist/server/infrastructure/enquiryEmail.js'
import { messageRound, orderEmailSender, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { postgresEnquiries } from './dist/server/infrastructure/postgresEnquiries.js'

// The shop's email for each new form message. Tests never call Resend: the sender's fetch is injected; the key is a fake shape.
const connectionString = process.env.SKS_ORDER_TEST_DATABASE_URL ?? ''
const url = new URL(connectionString || 'postgresql://invalid')
assert.equal(url.hostname, '127.0.0.1')
assert.match(url.pathname, /^\/sks_order_test_[a-z0-9]+$/)
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })
test.after(() => db.$disconnect())

const config = readOrderEmail({ RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' })
const ago = hours => new Date(Date.now() - hours * 60 * 60_000)
const typed = /Meena|9000071234|meena@|Sunday|Typed topic|Chennai/
const write = (data = {}) => db.customerEnquiry.create({ data: { id: randomUUID(), name: 'Meena Kumari', email: 'meena@example.test', phone: '+919000071234',
  subject: 'Message to the shop', message: 'Do you deliver on Sunday?', location: { city: 'Chennai' }, ...data } })
const state = async enquiry => {
  const row = await db.enquiryMail.findUnique({ where: { enquiryId_kind: { enquiryId: enquiry.id, kind: 'shop' } } })
  return row && [row.state, row.lastError]
}
const due = () => db.$executeRaw`UPDATE "EnquiryMail" SET "nextAttemptAt" = now() - interval '1 second' WHERE "state" = 'QUEUED'`
// Earlier enquiries, of this file or another one on the same database, are over and count for no day.
async function settle() {
  await db.enquiryMail.deleteMany({})
  await db.$executeRaw`UPDATE "CustomerEnquiry" SET "createdAt" = now() - interval '2 days'`
}
function resend(...answers) {
  const calls = []
  return { calls, request: async (_target, init) => {
    calls.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) })
    assert.doesNotMatch(init.body, typed, 'no typed text in the request')
    assert.equal(calls.at(-1).to, 'srikanagadharasweets@gmail.com')
    return Response.json({ id: 'mail-' + calls.length }, { status: answers.shift() ?? 200 })
  } }
}
function logsOf(t) {
  const lines = []
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')) })
  t.after(() => { for (const line of lines) assert.doesNotMatch(line, /re_fixture|@|9000071234|Meena|[0-9a-f]{8}-/) })
  return lines
}

test('each new form message gives one email, however often the sender runs; no other row gives any', async t => {
  logsOf(t)
  await settle()
  const first = await write(), second = await write({ subject: 'Typed topic' })
  const none = [await write({ source: 'admin' }), await write({ archivedAt: new Date() }), await write({ createdAt: ago(25) })]
  const { calls, request } = resend()
  const sender = enquiryEmailSender(db, config, request)
  await Promise.all([sender.run(), enquiryEmailSender(db, config, request).run()])
  await sender.run()
  assert.deepEqual(calls.map(call => call.subject).sort(), [`New message: Message to the shop (${first.id.slice(0, 8).toUpperCase()})`, `New message: Other (${second.id.slice(0, 8).toUpperCase()})`].sort())
  for (const enquiry of [first, second]) assert.ok(calls.some(call => call.text.includes(enquiry.id)))
  assert.equal(new Set(calls.map(call => call.key)).size, 2)
  for (const enquiry of [first, second]) assert.deepEqual(await state(enquiry), ['SENT', null])
  for (const enquiry of none) assert.equal(await state(enquiry), null)
})

test('a message archived, erased or grown old while its email waits gives none', async t => {
  logsOf(t)
  for (const [change, expected] of [[{ archivedAt: new Date() }, ['FAILED', 'NOT_ELIGIBLE']], [{ createdAt: ago(25) }, ['FAILED', 'GAVE_UP']], [null, null]]) {
    await settle()
    const enquiry = await write()
    const { calls, request } = resend(503)
    await enquiryEmailSender(db, config, request).run()
    assert.deepEqual(await state(enquiry), ['QUEUED', 'PROVIDER_ERROR'])
    if (change) await db.customerEnquiry.update({ where: { id: enquiry.id }, data: change })
    else await db.customerEnquiry.delete({ where: { id: enquiry.id } })
    await due()
    await enquiryEmailSender(db, config, request).run()
    assert.equal(calls.length, 1)
    assert.deepEqual(await state(enquiry), expected)
  }
})

test('a retry, or a second sender after a lost lease, uses the same key; a refused key logs the one fixed event', async t => {
  const logs = logsOf(t)
  await settle()
  const enquiry = await write()
  const { calls, request } = resend(401, ...Array(10).fill(429))
  for (let n = 0; n < 11; n++) { await enquiryEmailSender(db, config, request).run(); await due() }
  assert.deepEqual(await state(enquiry), ['QUEUED', 'RATE_LIMITED'], 'no limit on tries')
  assert.deepEqual(logs.filter(line => line.includes('auth')), ['{"event":"shop_mail_auth_failed"}'])
  await enquiryEmailSender(db, config, async (target, init) => {
    await db.$executeRaw`UPDATE "EnquiryMail" SET "leaseUntil" = now() - interval '1 second'`
    await enquiryEmailSender(db, config, request).run()
    await request(target, init)
    return Response.json({}, { status: 503 })
  }).run()
  assert.equal(calls.length, 13)
  assert.equal(new Set(calls.map(call => call.key)).size, 1)
  assert.deepEqual(await state(enquiry), ['SENT', null], 'the late answer changes nothing')
})

test('at most 20 a UTC day, also with two senders; the rest go the next day', async t => {
  logsOf(t)
  await settle()
  for (let n = 0; n < 25; n++) await write()
  const { calls, request } = resend()
  const run = () => Promise.all([enquiryEmailSender(db, config, request).run(), enquiryEmailSender(db, config, request).run()])
  for (let n = 0; n < 4; n++) await run()
  assert.equal(calls.length, 20)
  assert.equal(await db.enquiryMail.count({ where: { state: 'QUEUED' } }), 5)
  await db.$executeRaw`UPDATE "EnquiryMail" SET "sentAt" = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 millisecond' WHERE "state" = 'SENT'`
  await run()
  assert.equal(calls.length, 25)
})

test('the last place of the day goes to one of five senders, also while its email is still on its way', async t => {
  logsOf(t)
  await settle()
  for (let n = 0; n < 24; n++) await write(n < 19 ? { mails: { create: { kind: 'shop', state: 'SENT', sentAt: new Date(), nextAttemptAt: new Date() } } } : {})
  const { calls, request } = resend()
  const slow = async (...args) => { await new Promise(done => setTimeout(done, 300)); return request(...args) }
  await Promise.all(Array.from({ length: 5 }, () => enquiryEmailSender(db, config, slow).run()))
  assert.equal(calls.length, 1)
})

test('the order emails never wait for it: they go first, and a stuck message email changes nothing for them', async t => {
  logsOf(t)
  await settle()
  await write()
  const asked = []
  const note = (name, sender) => ({ run: () => { asked.push(name); return sender.run() } })
  const round = () => messageRound(undefined, note('shop', orderEmailSender(db, config, resend().request)), undefined, note('enquiries', enquiryEmailSender(db, config, resend(403).request)))
  await round(); await round()
  assert.deepEqual(asked, ['shop', 'enquiries', 'shop', 'enquiries'])
  await settle()
})

// The customer's own receipt, queued with the form (owner, 31 Dec).
const customerConfig = readCustomerMail(config, { CHECKOUT_MODE: 'live', AUTH_ORIGIN: 'https://shop.example.test' })
const forms = postgresEnquiries(db, false, true)
const account = (data = {}) => { const uid = 'fixture-' + randomUUID(); return db.customer.create({ data: { firebaseUid: uid, name: 'Kavya Devi', email: uid + '@example.test', ...data } }) }
const form = { name: 'Meena Kumari', email: 'meena@example.test', phone: '+919000071234', subject: 'Message to the shop', message: 'Reply to meena@example.test on Sunday', whatsappOptIn: false }
async function send(customer, { fields = form, store = forms, id = randomUUID() } = {}) {
  assert.notEqual(await store.create(id, fields, customer?.firebaseUid), 'conflict')
  return { id, queued: await store.emailQueued(id) }
}
const receipts = (request, settings = customerConfig) => receiptSender(db, settings, request).run()
// Takes any receiver, but no typed text, as resend() above.
function post(...answers) {
  const calls = []
  return { calls, request: async (_target, init) => {
    assert.doesNotMatch(init.body, typed)
    calls.push({ key: init.headers['Idempotency-Key'], ...JSON.parse(init.body) })
    return Response.json({ id: 'mail' }, { status: answers.shift() ?? 200 })
  } }
}
const receipt = id => db.enquiryMail.findUnique({ where: { enquiryId_kind: { enquiryId: id, kind: 'customer' } } })

test('a signed-in sender gets one receipt at the account address, never at a typed one; the same form again gives no second', async t => {
  logsOf(t)
  await settle()
  const customer = await account(), { calls, request } = post()
  const sent = await send(customer)
  assert.equal(sent.queued, true)
  assert.equal((await send(customer, { id: sent.id })).queued, true, 'a repeat tells the same')
  await receipts(request); await receipts(request)
  assert.deepEqual(calls.map(call => [call.to, call.subject]), [[customer.email, `We have received your message (${sent.id.slice(0, 8).toUpperCase()})`]])
  assert.match(calls[0].text, /^Hello Kavya,/)
  assert.equal(calls[0].key, (await receipt(sent.id)).id)
  await send(customer)
  await receipts(request, readCustomerMail(readOrderEmail({ RESEND_API_KEY: config.key, AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'staging' }), { CHECKOUT_MODE: 'staging', AUTH_ORIGIN: 'https://shop.example.test' }))
  assert.equal(calls[1].to, 'srikanagadharasweets@gmail.com')
  assert.match(calls[1].subject, /^TEST: We have received/)
  assert.ok(!JSON.stringify(calls[1]).includes(customer.email))
})

test('no receipt for a guest, a typed customer address, an account that is closed or has no address, or while the mails are off; the form is kept', async t => {
  logsOf(t)
  await settle()
  const customer = await account(), { calls, request } = post()
  const none = [await send(undefined, { fields: { ...form, email: customer.email } }), await send({ firebaseUid: 'unknown-fixture' }), await send(await account({ email: null })),
    await send(await account({ status: 'DISABLED' })), await send(await account({ erasedAt: new Date() })), await send(customer, { store: postgresEnquiries(db) })]
  for (const { id, queued } of none) {
    assert.equal(queued, false)
    assert.equal(await receipt(id), null)
    assert.ok(await db.customerEnquiry.count({ where: { id } }))
  }
  await write({ customerId: customer.id }) // A form this version did not queue: no late mail.
  await receipts(request)
  assert.equal(calls.length, 0)
})

test('an account erased or emptied, or a form archived, erased or grown old, before the send gives none', async t => {
  logsOf(t)
  for (const change of [customer => db.customer.update({ where: { id: customer.id }, data: { erasedAt: new Date(), email: null, name: null } }),
    customer => db.customer.update({ where: { id: customer.id }, data: { email: null } }), customer => db.customer.update({ where: { id: customer.id }, data: { status: 'DISABLED' } }),
    (_customer, id) => db.customerEnquiry.update({ where: { id }, data: { archivedAt: new Date() } }), (_customer, id) => db.customerEnquiry.update({ where: { id }, data: { createdAt: ago(25) } }),
    (_customer, id) => db.customerEnquiry.delete({ where: { id } })]) {
    await settle()
    const customer = await account(), { calls, request } = post()
    const { id } = await send(customer)
    await change(customer, id)
    await receipts(request)
    assert.equal(calls.length, 0)
    assert.notEqual((await receipt(id))?.state, 'QUEUED')
  }
})

test('5 receipts a customer and 20 in all a UTC day, also when forms come at once; a full limit keeps the form', async t => {
  logsOf(t)
  await settle()
  const customer = await account(), { calls, request } = resend()
  await write()
  await enquiryEmailSender(db, config, request).run()
  assert.equal(calls.length, 1)
  const own = await Promise.all(Array.from({ length: 7 }, () => send(customer)))
  assert.equal(own.filter(item => item.queued).length, 5)
  for (let n = 0; n < 12; n++) assert.equal((await send(await account())).queued, true)
  const others = await Promise.all(Array.from({ length: 8 }, () => account()))
  const last = await Promise.all(others.map(item => send(item)))
  assert.equal(last.filter(item => item.queued).length, 3)
  assert.equal(await db.customerEnquiry.count({ where: { id: { in: [...own, ...last].map(item => item.id) } } }), 15)
  // The shop's own mails have a count of their own, in both directions.
  await db.enquiryMail.updateMany({ where: { kind: 'customer' }, data: { state: 'SENT', sentAt: new Date() } })
  await enquiryEmailSender(db, config, request).run()
  assert.equal(calls.length, 11)
  await db.$executeRaw`UPDATE "EnquiryMail" SET "createdAt" = (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 millisecond'`
  assert.equal((await send(customer)).queued, true, 'a new UTC day')
})

test('a busy or refusing Resend keeps the receipt for later, and neither kind stops the other', async t => {
  const logs = logsOf(t)
  await settle()
  const { id } = await send(await account()), { calls, request } = post(429, 403)
  const shop = resend(403)
  const round = () => messageRound(undefined, undefined, undefined, enquiryEmailSender(db, config, shop.request), receiptSender(db, customerConfig, request))
  await round(); await due(); await round()
  assert.deepEqual([shop.calls.length, calls.length], [2, 2])
  assert.equal(await state({ id }).then(row => row[0]), 'SENT', 'the shop got its mail while the receipt was refused')
  assert.deepEqual([(await receipt(id)).state, (await receipt(id)).lastError], ['QUEUED', 'AUTH_ERROR'])
  await due(); await round()
  assert.equal((await receipt(id)).state, 'SENT')
  assert.equal(new Set(calls.map(call => call.key)).size, 1)
  assert.deepEqual(new Set(logs.filter(line => line.includes('auth'))), new Set(['{"event":"shop_mail_auth_failed"}']))
  await settle()
})
