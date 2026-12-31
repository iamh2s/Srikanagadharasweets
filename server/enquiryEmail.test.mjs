import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'
import { inquiryRoutes } from './dist/server/inquiries.js'
import { receiptMail } from './dist/server/infrastructure/customerEmail.js'
import { GRIEVANCE_PROMISE } from './dist/shared/supportTopics.js'
import { topics } from './dist/shared/supportTopics.js'
import { enquiryEmail } from './dist/server/infrastructure/enquiryEmail.js'
import { messageRound, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'

// A fake key shape only; never a real one.
const env = { RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test' }
const id = '3f2a9c1e-0000-4000-8000-000000000001', createdAt = new Date('2026-12-31T18:45:00Z')

test('the email tells the shop the request number, topic, time and the fixed admin page, and nothing else', () => {
  assert.deepEqual(enquiryEmail(readOrderEmail(env), { id, subject: 'Message to the shop', createdAt }), {
    from: 'Sri Kanagadhara Sweets <orders@shop.example.test>', to: 'srikanagadharasweets@gmail.com', subject: 'New message: Message to the shop (3F2A9C1E)',
    text: ['Request number: ' + id, 'Topic: Message to the shop', 'Came in: 1 January 2027, 12:15 am IST', '', 'Open the enquiries: https://shop.example.test/adminofkanagadhara/inquiries'].join('\n') })
  const testShop = enquiryEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'staging' }), { id, subject: 'Message to the shop', createdAt })
  assert.deepEqual([testShop.from, testShop.to, testShop.subject], ['onboarding@resend.dev', 'srikanagadharasweets@gmail.com', 'TEST: New message: Message to the shop (3F2A9C1E)'])
})

test('the topic is one of our own words; a typed one becomes Other', () => {
  const topicOf = subject => /Topic: (.*)\n/.exec(enquiryEmail(readOrderEmail(env), { id, subject, createdAt }).text)[1]
  assert.deepEqual([topics['bulk-enquiry'].title, topics['festival-preorders'].title, ' raise a CONCERN '].map(topicOf), ['Bulk order', 'Festival preorder', 'Concern'])
  for (const typed of ['Ravi +919000000001', 'Concern\r\nBcc: x@example.test', '<b>Bulk</b>', '']) {
    assert.equal(topicOf(typed), 'Other', typed)
    assert.equal(enquiryEmail(readOrderEmail(env), { id, subject: typed, createdAt }).subject, 'New message: Other (3F2A9C1E)')
  }
})

test('the enquiry email comes last in a round, and a fault before it or in it stops nothing', async t => {
  const warn = t.mock.method(console, 'warn', () => {}), asked = []
  const step = name => ({ run: async () => { asked.push(name); throw new Error('fixture-secret') } })
  await messageRound(undefined, step('shop'), step('customers'), step('enquiries'), step('receipts'))
  assert.deepEqual(asked, ['shop', 'customers', 'enquiries', 'receipts'])
  assert.deepEqual(warn.mock.calls.slice(-2).map(call => call.arguments[0]), ['{"event":"enquiry_mail_unavailable"}', '{"event":"enquiry_receipt_unavailable"}'])
})

test('the customer receipt holds the same facts in both versions, with the words of each form', () => {
  const has = (mail, ...words) => { for (const word of words) assert.ok(mail.text.includes(word) && mail.html.includes(word), word) }
  const mail = receiptMail({ id, createdAt }, 'Message to the shop', 'Ravi Kumar')
  assert.equal(mail.subject, 'We have received your message (3F2A9C1E)')
  has(mail, 'Hello Ravi,', 'thank you for writing to us. Your message is with our shop.', id, 'Message to the shop', '1 January 2027, 12:15 am IST', 'We read it and call you or write back to you.',
    'Need it sooner? Call 7603-945699, every day, 8 AM to 10 PM.', 'You get this email because this form was sent while you were signed in on our website.')
  assert.ok(mail.html.includes('Message<br>received') && mail.html.includes('YOUR REQUEST') && mail.html.includes('>3F2A9C1E<'))
  for (const [topic, what] of [['Bulk order', 'bulk order request'], ['Festival preorder', 'festival order request'], ['Concern', 'concern'], ['Other', 'message']]) {
    const other = receiptMail({ id, createdAt }, topic, 'Ravi')
    assert.equal(other.subject, 'We have received your ' + what + ' (3F2A9C1E)')
    has(other, topic, topic === 'Concern' ? GRIEVANCE_PROMISE : 'We read it and call you')
    assert.equal(other.text.includes(GRIEVANCE_PROMISE), topic === 'Concern')
  }
})

test('an account name can bring no markup, address or second line into the receipt; without a usable name it says Hello,', () => {
  for (const name of [null, '', '<img src=x>', 'https://evil', 'x@evil', '&&']) {
    const { text, html, subject } = receiptMail({ id, createdAt }, 'Concern', name)
    assert.ok(text.startsWith('Hello,\n') && html.includes('>Hello,</h1>'), String(name))
    assert.doesNotMatch(text + html + subject, /evil|<img src=x|&&/)
  }
  const { text, html } = receiptMail({ id, createdAt }, 'Concern', 'Ravi\r\nBcc: x@evil.example <b>')
  assert.ok(text.startsWith('Hello Ravi,\n\nthank you') && html.includes('>Hello Ravi,</h1>'))
  assert.doesNotMatch(text + html, /evil|Bcc/)
})

test('only a checked form asks who is signed in; a fault there means a guest; the body can never say who', async t => {
  const saved = []
  let who = async () => 'uid-1', reads = 0
  const store = { emails: true, async create(key, fields, uid) { saved.push([fields, uid]); return 'created' }, async emailQueued() { return saved.at(-1)[1] !== undefined } }
  const captcha = { siteKey: 'fixture', async verify(token) { return token === 'fixture' } }
  const fail = (res, status, code) => res.status(status).json({ error: { code } })
  const server = express().use(inquiryRoutes(store, fail, captcha, undefined, 'https://shop.example.test', undefined, req => { reads++; return who(req) })).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const form = { type: 'contact', name: 'Meena', phone: '+919000071234', message: 'Hello' }
  const send = (body, headers = {}) => fetch(base, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.test',
    'X-Inquiry-Request': '1', 'X-Captcha-Token': 'fixture', 'Idempotency-Key': crypto.randomUUID(), ...headers } })
  const read = await fetch(base + '/captcha')
  assert.equal(read.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await read.json(), { data: { siteKey: 'fixture', whatsapp: false, email: true } })

  assert.equal((await send(form, { Origin: 'https://evil.example' })).status, 403)
  assert.ok((await send(form, { 'X-Captcha-Token': 'wrong' })).status >= 400)
  for (const more of [{ customerId: id }, { customerUid: 'uid-2' }]) assert.equal((await send({ ...form, ...more })).status, 400)
  assert.deepEqual([reads, saved.length], [0, 0])

  const signed = await send(form)
  assert.deepEqual([signed.status, (await signed.json()).data.emailQueued, saved.at(-1)[1]], [201, true, 'uid-1'])
  for (const guest of [async () => undefined, async () => { throw new Error('fixture-secret') }]) {
    who = guest
    const answer = await send({ ...form, email: 'someone@example.test' })
    assert.deepEqual([answer.status, (await answer.json()).data.emailQueued, saved.at(-1)[1]], [201, false, undefined])
  }
})
