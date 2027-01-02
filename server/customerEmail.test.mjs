import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addressed, cancelledMail, confirmedMail, deliveryChargeMail, dispatchMail, readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { messageRound, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'

// A fake key shape only; never a real one.
const key = 're_fixture_' + 'x'.repeat(24)
const live = { RESEND_API_KEY: key, AUTH_ORIGIN: 'https://shop.example.test', CHECKOUT_MODE: 'live' }
const configOf = env => readCustomerMail(readOrderEmail(env), env)
const id = '3f2a9c1e-0000-4000-8000-000000000001', buyerName = 'Ravi Kumar'
const order = { id, buyerName, totalPaise: 124950, deliveryPaise: 0, dispatchDate: new Date('2027-01-04T00:00:00Z'), deliverySlot: 'dispatch', deliveryMinDays: 2, deliveryMaxDays: 4,
  lines: [{ productName: 'Ghee Mysore Pak', weightGrams: 500, quantity: 2 }], offerLines: [], deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000000001', street: '12 Fixture Street' } }
const has = (mail, ...words) => { for (const word of words) assert.ok(mail.text.includes(word) && mail.html.includes(word), word) }

test('the real shop writes to the customer from its own address; the test shop writes only to the shop; checkout off writes to nobody', () => {
  const mail = { subject: 'Your order', text: 'a', html: 'b' }
  assert.deepEqual(addressed(configOf(live), mail, 'ravi@example.test'), { from: 'Sri Kanagadhara Sweets <orders@shop.example.test>', to: 'ravi@example.test',
    reply_to: 'srikanagadharasweets@gmail.com', ...mail })
  for (const env of [{ ...live, CHECKOUT_MODE: 'staging' }, { ...live, CHECKOUT_MODE: 'closing', AUTH_ORIGIN: 'https://shop-staging.example.test' }]) {
    const sent = addressed(configOf(env), mail, 'ravi@example.test')
    assert.deepEqual([sent.from, sent.to, sent.subject], ['onboarding@resend.dev', 'srikanagadharasweets@gmail.com', 'TEST: Your order'])
    assert.doesNotMatch(JSON.stringify(sent), /ravi@/)
  }
  assert.equal(configOf({ ...live, CHECKOUT_MODE: 'closing' }).test, false)
  for (const env of [{ ...live, CHECKOUT_MODE: 'off' }, { ...live, CHECKOUT_MODE: undefined }, { ...live, RESEND_API_KEY: undefined }]) assert.equal(configOf(env), undefined)
})

test('each email holds its facts in both versions, and never a phone number or a street', () => {
  const confirmed = confirmedMail(order, 'https://shop.example.test/account/orders')
  assert.equal(confirmed.subject, 'Your order 3F2A9C1E is confirmed')
  has(confirmed, 'Hello Ravi,', 'thank you! We have your payment and your order is confirmed.', '3F2A9C1E', '₹1,249.50', 'Ghee Mysore Pak 500g\u00a0×\u00a02', '6–8 January 2027, after dispatch on 4 January 2027', 'The delivery charge is not included.', 'https://shop.example.test/account/orders')
  assert.doesNotMatch(confirmed.text + confirmed.html, /9000000001|Fixture Street|Gift Receiver/)
  assert.doesNotMatch(confirmedMail({ ...order, deliveryPaise: 6000 }, 'https://shop.example.test/account/orders').text, /delivery charge/)

  const cancelled = cancelledMail({ id, buyerName, totalPaise: 124950, refundedPaise: 100050 })
  assert.equal(cancelled.subject, 'Your order 3F2A9C1E is cancelled')
  has(cancelled, '₹1,249.50', 'Cancellation charge', '₹249', '₹1,000.50', 'The money goes back to your original payment method within 10 business days.')
  assert.doesNotMatch(cancelledMail({ id, buyerName, totalPaise: 124950, refundedPaise: 124950 }).text, /Cancellation charge/)

  // A paid delivery charge that goes back is a row of its own and part of the sum.
  const withCharge = cancelledMail({ id, buyerName, totalPaise: 124950, refundedPaise: 100050, deliveryBackPaise: 20600 })
  has(withCharge, 'You paid for delivery', '₹206', 'Cancellation charge', '₹249', '₹1,206.50')
  assert.match(withCharge.text, /Goes back to you: ₹1,206\.50/)
  assert.doesNotMatch(cancelled.text, /for delivery/)

  const charge = deliveryChargeMail({ id, buyerName, deliveryChargePaise: 12400 }, 'https://rzp.io/rzp/fixture')
  assert.equal(charge.subject, 'Delivery charge for your order 3F2A9C1E: ₹124')
  has(charge, '₹120', 'Online payment fee (3%)', '₹4', '₹124', 'https://rzp.io/rzp/fixture', 'The link works for 7 days.')
  assert.match(charge.html, /<a href="https:\/\/rzp\.io\/rzp\/fixture"[^>]*>Pay now<\/a>/)

  const sent = dispatchMail({ id, buyerName, courierName: 'DTDC', trackingNumber: 'X123' })
  assert.equal(sent.subject, 'Your order 3F2A9C1E is on the way')
  has(sent, 'DTDC', 'X123')
  has(dispatchMail({ id, buyerName, courierName: null, trackingNumber: null }), 'not available')
  for (const mail of [confirmed, cancelled, charge, sent]) assert.ok(!/\p{Extended_Pictographic}/u.test(mail.subject + mail.text + mail.html), 'no emojis')
})

test('stored text stays text: no tag, no new line and no way out of the link', () => {
  const evil = '<img src=x>"\'&\r\nBcc: x@example.test'
  const mails = [confirmedMail({ ...order, buyerName: evil, lines: [{ productName: evil, weightGrams: 250, quantity: 1 }], offerLines: [{ title: evil, quantity: 1 }] }, 'https://shop.example.test/account/orders'),
    dispatchMail({ id, buyerName: evil, courierName: evil, trackingNumber: evil }), deliveryChargeMail({ id, buyerName: evil, deliveryChargePaise: 12400 }, 'https://rzp.io/a"onclick=x')]
  for (const mail of mails) {
    assert.doesNotMatch(mail.html, /<img src=x|"onclick/)
    assert.doesNotMatch(mail.text, /\nBcc/)
    assert.match(mail.subject, /^[A-Za-z0-9 :₹]+$/)
  }
})

test('each sender runs last and alone: a fault in one never stops the other', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const asked = []
  const step = name => ({ run: async () => { asked.push(name); throw new Error('fixture-secret') } })
  await messageRound(undefined, step('shop'), step('customers'))
  assert.deepEqual(asked, ['shop', 'customers'])
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), ['{"event":"shop_mail_unavailable"}', '{"event":"customer_mail_unavailable"}'])
})
