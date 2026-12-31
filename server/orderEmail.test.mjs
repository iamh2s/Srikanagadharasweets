import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryPaidEmail, messageRound, orderEmail, readOrderEmail, sendOrderEmail } from './dist/server/infrastructure/orderEmail.js'

// A fake key shape only; never a real one.
const key = 're_fixture_' + 'x'.repeat(24)
const env = { RESEND_API_KEY: key, AUTH_ORIGIN: 'https://shop.example.test' }
const config = readOrderEmail(env)
const order = { id: '8f3c2a71-0000-4000-8000-000000000001', totalPaise: 124950,
  deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000000001', street: '12 Fixture Street', city: 'Chennai', pincode: '600001' },
  lines: [{ productName: 'Ghee Mysore Pak', weightGrams: 500, quantity: 2 }], offerLines: [{ title: 'ASSORTED SWEETS', quantity: 1 }] }

test('the order email is off without a key, and a bad key turns it off without showing it', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.deepEqual(config, { key, from: 'Sri Kanagadhara Sweets <orders@shop.example.test>', ordersPage: 'https://shop.example.test/adminofkanagadhara/orders', test: false })
  assert.equal(readOrderEmail({ AUTH_ORIGIN: env.AUTH_ORIGIN }), undefined)
  assert.equal(readOrderEmail({ ...env, RESEND_API_KEY: '' }), undefined)
  assert.equal(warn.mock.callCount(), 0)
  for (const bad of ['fixture-secret', key + '\nX: 1', 're_']) assert.equal(readOrderEmail({ ...env, RESEND_API_KEY: bad }), undefined, bad)
  assert.equal(readOrderEmail({ RESEND_API_KEY: key }), undefined, 'no shop address for the link')
  assert.deepEqual([...new Set(warn.mock.calls.map(call => call.arguments[0]))], ['{"event":"shop_mail_config_invalid"}'])
})

test('the email holds the order number, total, sweets, town and PIN and the fixed link, and nothing about the customer', () => {
  const mail = orderEmail(config, order)
  assert.deepEqual(mail, { from: 'Sri Kanagadhara Sweets <orders@shop.example.test>', to: 'srikanagadharasweets@gmail.com', subject: 'New order 8F3C2A71',
    text: ['Order: 8F3C2A71', 'Total: ₹1,249.50', 'Sweets: Ghee Mysore Pak 500g × 2, ASSORTED SWEETS × 1', 'Town and PIN code: Chennai, 600001', '',
      'Open the orders: https://shop.example.test/adminofkanagadhara/orders'].join('\n') })
  assert.doesNotMatch(JSON.stringify(mail), /Gift|9000000001|Fixture Street/)
  assert.equal(orderEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'live' }), order).subject, 'New order 8F3C2A71')
  const testShop = orderEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'staging' }), order)
  assert.deepEqual([testShop.from, testShop.to, testShop.subject], ['onboarding@resend.dev', mail.to, 'TEST: New order 8F3C2A71'], 'this sender reaches the shop alone')
  assert.match(orderEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'closing', AUTH_ORIGIN: 'https://shop-staging.example.test' }), order).subject, /^TEST: /, 'also while the test shop closes')
  const many = orderEmail(config, { ...order, lines: Array.from({ length: 7 }, (_, n) => ({ productName: 'Sweet ' + n, weightGrams: 250, quantity: 1 })) })
  assert.match(many.text, /Sweet 4 250g × 1 and 3 more\n/)
})

test('the delivery-paid email says what to do next: send the parcel, nothing more, or send the money back', () => {
  const paid = { id: order.id, deliveryChargePaise: 20600, deliveryAddress: order.deliveryAddress, open: true, refundDue: false }
  const lines = ['Order: 8F3C2A71', 'Delivery charge paid: ₹206', 'Town and PIN code: Chennai, 600001', '']
  const link = 'Open the orders: https://shop.example.test/adminofkanagadhara/orders'
  assert.deepEqual(deliveryPaidEmail(config, paid), { from: config.from, to: 'srikanagadharasweets@gmail.com', subject: 'Delivery charge paid: 8F3C2A71',
    text: [...lines, 'Next: give the parcel to the courier. Then open the order and press “Send: order is on the way”.', link].join('\n') })
  assert.equal(deliveryPaidEmail(config, { ...paid, open: false }).text, [...lines, link].join('\n'))
  const back = deliveryPaidEmail(readOrderEmail({ ...env, CHECKOUT_MODE: 'staging' }), { ...paid, open: false, refundDue: true })
  assert.equal(back.text, [...lines, 'This order is cancelled. Please send the delivery charge back: open the order.', link].join('\n'))
  assert.equal(back.subject, 'TEST: Delivery charge paid: 8F3C2A71')
  assert.doesNotMatch(JSON.stringify(back), /Gift|9000000001|Fixture Street/)
})

test('a line break or a link in stored text changes neither the subject nor the lines of the email', () => {
  const { subject, text } = orderEmail(config, { ...order, lines: [{ productName: 'Laddoo\r\nBcc: x@example.test\u2028Total: 1', weightGrams: 1000, quantity: 1 }],
    offerLines: [{ title: 'Box\n\nPaid', quantity: 1 }], deliveryAddress: { city: 'https://evil.example\nTotal: 5', pincode: '600001\nx' } })
  assert.equal(subject, 'New order 8F3C2A71')
  assert.equal(text.split(/[\r\n\u2028\u2029]/).length, 6)
  assert.match(text, /^Sweets: Laddoo Bcc: x@example\.test Total: 1 1kg × 1, Box Paid × 1$/m)
  assert.match(text, /^Town and PIN code: https evil example Total, 600001 x$/m)
  assert.match(orderEmail(config, { ...order, deliveryAddress: null }).text, /^Town and PIN code: not given$/m)
})

test('the email goes last, also while WhatsApp is off or fails, and its own fault stays its own', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const asked = []
  const step = (name, fault) => async () => { asked.push(name); if (fault) throw new Error('fixture-secret') }
  await messageRound(undefined, { run: step('email') })
  await messageRound({ run: step('orders'), runEnquiries: step('enquiries') }, { run: step('email', true) })
  await messageRound({ run: step('orders'), runEnquiries: step('enquiries') })
  await assert.rejects(messageRound({ run: step('orders', true), runEnquiries: step('enquiries') }, { run: step('email') }), /fixture-secret/)
  assert.deepEqual(asked, ['email', 'orders', 'enquiries', 'email', 'orders', 'enquiries', 'orders', 'email'])
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['{"event":"shop_mail_unavailable"}']])
})

test('one fixed call: Resend only, 10 seconds, no redirect, the row id as Idempotency-Key', async () => {
  const calls = []
  const request = async (...args) => { calls.push(args); return Response.json({ id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' }) }
  const mail = orderEmail(config, order)
  assert.deepEqual(await sendOrderEmail(config, mail, 'row-1', request), { kind: 'sent', id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' })
  const [[target, init]] = calls
  assert.equal(target, 'https://api.resend.com/emails')
  assert.deepEqual([init.method, init.redirect, init.headers], ['POST', 'error',
    { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': 'row-1' }])
  assert.deepEqual(JSON.parse(init.body), mail)
  assert.ok(init.signal instanceof AbortSignal)
})

test('Resend answers map to sent, retry, auth or failed, and none of its text comes back', async () => {
  const slow = Object.assign(new Error('fixture provider text'), { name: 'TimeoutError' })
  for (const [answer, expected] of [
    [[200, { id: 'odd "id"' }], { kind: 'sent', id: null }], [[200, 'not json'], { kind: 'sent', id: null }],
    [[429, { name: 'daily_quota_exceeded' }], { kind: 'retry', code: 'RATE_LIMITED' }],
    [[500, {}], { kind: 'retry', code: 'PROVIDER_ERROR' }], [[503, {}], { kind: 'retry', code: 'PROVIDER_ERROR' }],
    [[409, { name: 'concurrent_idempotent_requests' }], { kind: 'retry', code: 'PROVIDER_ERROR' }],
    [[400, { message: 'API key is invalid' }], { kind: 'auth', code: 'AUTH_ERROR' }],
    [[401, {}], { kind: 'auth', code: 'AUTH_ERROR' }], [[403, {}], { kind: 'auth', code: 'AUTH_ERROR' }],
    [[422, {}], { kind: 'fail', code: 'PROVIDER_ERROR' }],
    [slow, { kind: 'retry', code: 'TIMEOUT' }], [new Error('getaddrinfo'), { kind: 'retry', code: 'PROVIDER_ERROR' }],
  ]) {
    const request = async () => { if (answer instanceof Error) throw answer; return new Response(JSON.stringify(answer[1]), { status: answer[0] }) }
    assert.deepEqual(await sendOrderEmail(config, orderEmail(config, order), 'row-1', request), expected, JSON.stringify(answer))
  }
})
