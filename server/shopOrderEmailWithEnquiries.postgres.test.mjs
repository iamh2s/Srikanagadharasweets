import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './dist/server/generated/prisma/client.js'
import { enquiryEmailSender } from './dist/server/infrastructure/enquiryEmail.js'
import { messageRound, orderEmailSender, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'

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
  const row = await db.enquiryMail.findUnique({ where: { enquiryId: enquiry.id } })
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
  assert.deepEqual(calls.map(call => call.subject).sort(), ['New message ' + first.id, 'New message ' + second.id].sort())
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
  for (let n = 0; n < 24; n++) await write(n < 19 ? { mail: { create: { state: 'SENT', sentAt: new Date(), nextAttemptAt: new Date() } } } : {})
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
