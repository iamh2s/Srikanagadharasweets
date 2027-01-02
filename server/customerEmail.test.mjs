import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addressed, cancelledMail, confirmedMail, deliveryChargeMail, deliveryCodeMail, dispatchMail, paymentFailedMail, readCustomerMail } from './dist/server/infrastructure/customerEmail.js'
import { codeMail, moneyMail } from './dist/shared/codeMail.js'
import { messageRound, readOrderEmail } from './dist/server/infrastructure/orderEmail.js'
import { mailChannels, orderMails } from './dist/server/infrastructure/orderMails.js'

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
  // The code is never in the subject: a locked phone shows that.
  const arrived = deliveryCodeMail({ id, buyerName }, '012345')
  assert.equal(arrived.subject, 'Your delivery code for order 3F2A9C1E')
  has(arrived, 'Hello Ravi,', '012 345', '3F2A9C1E', '+91 76039 45699', 'Then keep the code and call us.', 'The code works for 3 days. Only the newest code works.')
  for (const mail of [confirmed, cancelled, charge, sent, arrived]) assert.ok(!/\p{Extended_Pictographic}/u.test(mail.subject + mail.text + mail.html), 'no emojis')
})

test('stored text stays text: no tag, no new line and no way out of the link', () => {
  const evil = '<img src=x>"\'&\r\nBcc: x@example.test'
  const mails = [confirmedMail({ ...order, buyerName: evil, lines: [{ productName: evil, weightGrams: 250, quantity: 1 }], offerLines: [{ title: evil, quantity: 1 }] }, 'https://shop.example.test/account/orders'),
    dispatchMail({ id, buyerName: evil, courierName: evil, trackingNumber: evil }), deliveryChargeMail({ id, buyerName: evil, deliveryChargePaise: 12400 }, 'https://rzp.io/a"onclick=x'), deliveryCodeMail({ id, buyerName: evil }, '012345')]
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

// The admin's checks of an order: [email, state, reason, may be sent now].
const at = Date.parse('2027-01-02T06:00:00Z'), ago = hours => new Date(at - hours * 3_600_000)
const open = { paymentState: 'PAID', quoteState: null, captures: [], payment: null, paidAt: ago(30), cancelledAt: null, dispatchedAt: null, totalPaise: 16000, cancelRefundPaise: null, refunds: [], deliveryPaise: 0,
  deliveryChargeStatus: 'NONE', deliveryChargePaise: null, deliveryPaidAt: null, deliveryRefundedAt: null, deliveryLinkId: null, deliveryLinkUrl: null,
  deliveryAddress: {}, adminArchivedAt: null, customer: { email: 'ravi@example.test' }, notifications: [] }
const sentLink = { deliveryChargeStatus: 'SENT', deliveryChargePaise: 20600, deliveryLinkId: 'plink_checks', deliveryLinkUrl: 'https://rzp.io/rzp/checks' }
test('the messages to a code’s person: a name is text, the subject is one short line, and the link is the shop’s own', () => {
  const origin = 'https://store.example.invalid'
  for (const name of ['<script>alert("1")</script>\r\nBcc: x@example.test', '"><img src=x onerror=\'1\'>', '\u0000Ra\u001bvi\u0007', 'R'.repeat(300)]) {
    for (const mail of [codeMail({ name, email: 'fixture@gmail.com', origin, code: 'RAVI5', percentOff: 10, percent: 5 }), moneyMail({ name, email: 'fixture@gmail.com', origin, code: '<b>"5', amountPaise: 4000, paidAt: '2026-12-29T06:00:00.000Z' })]) {
      assert.ok(!/<script|onerror='|<img src=x|<b>"5/.test(mail.html), name)
      assert.ok(!/\p{Cc}/u.test(mail.subject) && !mail.subject.includes('Bcc') && mail.subject.length <= 150, mail.subject)
      assert.deepEqual([...new Set([...mail.html.matchAll(/href="([^"]*)"/g)].map(match => match[1]))], [origin + '/my-code'])
    }
  }
})

const checks = (change = {}, linkMadeAt, paidAnother) => orderMails({ ...open, ...change }, { linkMadeAt, paidAnother }, at).map(({ mail, state, reason, canSend }) => [mail, state, reason, canSend])
const check = (mail, change, linkMade) => checks(change, linkMade).find(([name]) => name === mail)?.slice(1)
const row = (channel, state, lastError = null, sentAt = null) => ({ notifications: [{ channel, state, lastError, sentAt }] })

test('the checks list the emails that belong to the order now, in one order, to the customer and to the shop', () => {
  assert.deepEqual(checks(), [['order_confirmed', 'not_yet', null, true], ['delivery_charge', 'not_yet', null, false], ['order_on_its_way', 'not_yet', null, false],
    ['shop_new_order', 'not_yet', null, true], ['shop_charge_paid', 'not_yet', null, false]])
  // Delivery was part of the price; nothing paid; paid back in full without a cancel.
  assert.deepEqual(checks({ deliveryPaise: 5000 }).map(([mail]) => mail), ['order_confirmed', 'order_on_its_way', 'shop_new_order'])
  assert.deepEqual(checks({ paymentState: 'UNPAID', paidAt: null }), [])
  assert.deepEqual(checks({ refunds: [{ amountPaise: 16000, state: 'PROCESSED' }] }), [])
  // Cancelled: what has a row, plus the cancel email when money goes back.
  const gone = { cancelledAt: ago(1), cancelRefundPaise: 12800, ...row('MAIL_CONFIRMED', 'SENT', null, ago(29)) }
  assert.deepEqual(checks(gone), [['order_confirmed', 'sent', null, false], ['order_cancelled', 'waiting', null, false]])
  assert.deepEqual(checks({ ...gone, cancelRefundPaise: 0 }).map(([mail]) => mail), ['order_confirmed'])
  assert.deepEqual(orderMails({ ...open, ...gone }, undefined, at)[0], { mail: 'order_confirmed', to: 'customer', state: 'sent', at: ago(29).toISOString(), reason: null, canSend: false })
  assert.deepEqual(orderMails(open, undefined, at).map(({ to }) => to), ['customer', 'customer', 'customer', 'shop', 'shop'])
})

test('a failed payment has its own check, only while the order waits for money', () => {
  const unpaid = { paymentState: 'UNPAID', paidAt: null, payment: { failedAt: ago(30), reportedAt: null } }
  assert.deepEqual(checks(unpaid), [['payment_failed', 'not_yet', null, true]])
  assert.deepEqual(checks({ ...unpaid, payment: { failedAt: ago(1), reportedAt: null } }), [['payment_failed', 'waiting', null, false]])
  assert.deepEqual(checks(unpaid, undefined, true), [])
  // The first 15 minutes belong to the customer, also when an earlier failure had its email.
  const minutes = n => ({ ...unpaid, payment: { failedAt: new Date(at - n * 60_000), reportedAt: null } }), had = row('MAIL_PAY_FAILED', 'SENT')
  assert.deepEqual([checks(minutes(14)), checks(minutes(15))], [[['payment_failed', 'waiting', 'ANOTHER_TRY', false]], [['payment_failed', 'waiting', null, false]]])
  assert.deepEqual([checks({ ...minutes(14), ...had }), checks({ ...minutes(15), ...had })], [[['payment_failed', 'sent', null, false]], [['payment_failed', 'sent', null, true]]])
  for (const other of [{ payment: { failedAt: null, reportedAt: null } }, { payment: { failedAt: ago(1), reportedAt: ago(1) } }, { quoteState: 'QUOTED' }, { cancelledAt: ago(1) }, { captures: [{}] }, { paymentState: 'PAYMENT_REVIEW' }]) {
    assert.deepEqual(checks({ ...unpaid, ...other }), [])
    assert.deepEqual(checks({ ...unpaid, ...other, ...row('MAIL_PAY_FAILED', 'SENT') }), [['payment_failed', 'sent', null, false]])
  }
})

test('each check: sent, waiting, failed with its reason, and when it may be sent by hand', () => {
  const confirmed = (...args) => check('order_confirmed', row('MAIL_CONFIRMED', ...args))
  assert.deepEqual(confirmed('SENT'), ['sent', null, true])
  for (const state of ['QUEUED', 'SENDING']) assert.deepEqual(confirmed(state), ['waiting', null, false])
  assert.deepEqual([confirmed('QUEUED', 'TIMEOUT'), confirmed('SENDING', 'TIMEOUT')], [['waiting', 'NO_ANSWER', true], ['waiting', 'NO_ANSWER', false]])
  for (const [code, reason] of [['PROVIDER_ERROR', 'NO_ANSWER'], ['RATE_LIMITED', 'DAY_LIMIT'], ['AUTH_ERROR', 'KEY_REFUSED'], ['GAVE_UP', 'GAVE_UP'], ['NOT_ELIGIBLE', 'NOT_FITTING'], ['anything new', 'NOT_FITTING']]) {
    assert.deepEqual(confirmed('FAILED', code), ['failed', reason, true])
  }
  // Within 24 hours the sender does it by itself.
  assert.deepEqual(check('order_confirmed', { paidAt: ago(23) }), ['waiting', null, false])
  // No address: the customer's email can't go, the shop's can.
  const nobody = { customer: { email: null } }
  assert.deepEqual([check('order_confirmed', nobody), check('shop_new_order', nobody)], [['failed', 'NO_EMAIL', false], ['not_yet', null, true]])
  assert.deepEqual(check('order_confirmed', { ...nobody, ...row('MAIL_CONFIRMED', 'FAILED', 'NOT_ELIGIBLE') }), ['failed', 'NO_EMAIL', false])
  // Erased or archived: shown, never sent.
  for (const closed of [{ deliveryAddress: { erased: true }, ...nobody }, { adminArchivedAt: ago(1) }]) {
    assert.ok(checks({ ...closed, ...row('MAIL_CONFIRMED', 'SENT') }).every(([, , , canSend]) => !canSend))
    assert.deepEqual(check('order_confirmed', closed), ['not_yet', null, false])
  }
  assert.deepEqual(check('order_on_its_way', { dispatchedAt: ago(40) }), ['not_yet', null, true])
  // The courier link: its own row, 7 days, and a trusted address.
  const charge = { ...sentLink, ...row(mailChannels(sentLink).delivery_charge, 'SENT') }
  assert.deepEqual([check('delivery_charge', charge, ago(6 * 24)), check('delivery_charge', charge, ago(7 * 24)), check('delivery_charge', charge)],
    [['sent', null, true], ['sent', null, false], ['sent', null, false]])
  assert.deepEqual(check('delivery_charge', { ...charge, deliveryLinkUrl: 'https://rzp.io.example.test/x' }, ago(1)), ['sent', null, false])
  const paid = { ...sentLink, deliveryChargeStatus: 'PAID', deliveryPaidAt: ago(30) }
  assert.deepEqual([check('shop_charge_paid', paid), check('shop_charge_paid', { ...paid, deliveryRefundedAt: ago(1) })], [['not_yet', null, true], ['not_yet', null, false]])
})

test('the failed payment email says that the order is not confirmed, and how to try again', () => {
  const mail = paymentFailedMail({ ...order, buyerName: '<b>Ravi</b>', lines: [{ productName: 'Ghee <Mysore> Pak', weightGrams: 250, quantity: 1 }] }, 'https://shop.example.test')
  has(mail, 'your payment did not go through, so your order is not confirmed.', '₹1,249.50', '3F2A9C1E', '250g', 'https://shop.example.test/checkout', 'Try again', 'within 5 to 7 working days.', 'Not back after 7 working days?', 'https://shop.example.test/contact')
  assert.equal(mail.subject, 'Payment failed for your order 3F2A9C1E')
  assert.doesNotMatch(mail.html, /<b>Ravi|<Mysore>|Chennai|9000000001|Gift Receiver/)
})
