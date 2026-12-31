import assert from 'node:assert/strict'
import { test } from 'node:test'
import { topics } from './dist/shared/supportTopics.js'
import { enquiryEmail } from './dist/server/infrastructure/enquiryEmail.js'
import { messageRound, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'

// A fake key shape only; never a real one.
const env = { RESEND_API_KEY: 're_fixture_' + 'x'.repeat(24), AUTH_ORIGIN: 'https://shop.example.test' }
const id = '3f2a9c1e-0000-4000-8000-000000000001', createdAt = new Date('2026-12-31T18:45:00Z')

test('the email tells the shop the request number, topic, time and the fixed admin page, and nothing else', () => {
  assert.deepEqual(enquiryEmail(readOrderEmail(env), { id, subject: 'Message to the shop', createdAt }), {
    from: 'Sri Kanagadhara Sweets <orders@shop.example.test>', to: 'srikanagadharasweets@gmail.com', subject: 'New message ' + id,
    text: ['Request number: ' + id, 'Topic: Message to the shop', 'Came in: 1 January 2027, 12:15 am IST', '', 'Open the enquiries: https://shop.example.test/adminofkanagadhara/inquiries'].join('\n') })
  const testShop = enquiryEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'staging' }), { id, subject: 'Message to the shop', createdAt })
  assert.deepEqual([testShop.from, testShop.to, testShop.subject], ['onboarding@resend.dev', 'srikanagadharasweets@gmail.com', 'TEST: New message ' + id])
})

test('the topic is one of our own words; a typed one becomes Other', () => {
  const topicOf = subject => /Topic: (.*)\n/.exec(enquiryEmail(readOrderEmail(env), { id, subject, createdAt }).text)[1]
  assert.deepEqual([topics['bulk-enquiry'].title, topics['festival-preorders'].title, ' raise a CONCERN '].map(topicOf), ['Bulk order', 'Festival preorder', 'Concern'])
  for (const typed of ['Ravi +919000000001', 'Concern\r\nBcc: x@example.test', '<b>Bulk</b>', '']) assert.equal(topicOf(typed), 'Other', typed)
})

test('the enquiry email comes last in a round, and a fault before it or in it stops nothing', async t => {
  const warn = t.mock.method(console, 'warn', () => {}), asked = []
  const step = name => ({ run: async () => { asked.push(name); throw new Error('fixture-secret') } })
  await messageRound(undefined, step('shop'), step('customers'), step('enquiries'))
  assert.deepEqual(asked, ['shop', 'customers', 'enquiries'])
  assert.equal(warn.mock.calls.at(-1).arguments[0], '{"event":"enquiry_mail_unavailable"}')
})
