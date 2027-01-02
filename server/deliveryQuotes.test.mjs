import assert from 'node:assert/strict'
import { test } from 'node:test'
import { endedCharge, MAX_QUOTES_PER_ORDER, orderAmounts, quoteInput, quoteIntentHash, sendPlan } from './dist/server/deliveryQuotes.js'
import { ownPayments, paymentLinkClient, trustedShortUrl } from './dist/server/infrastructure/paymentLinks.js'
import { deliveryQuoteService } from './dist/server/infrastructure/deliveryQuoteService.js'
import { closedParameters, dispatchParameters, istTime, newOrderParameters, quoteParameters, readQuoteMessages, shopAlertParameters, whatsAppSender }
  from './dist/server/infrastructure/whatsapp.js'

// docs/delivery-quotes-spec.md §3: send time and link lifetime. 11 Dec 2026 is a Friday; IST is UTC+5:30.
const at = iso => Date.parse(iso)

test('"In 30 minutes" sends in 30 minutes and its link lasts one hour, in whole seconds', () => {
  const now = at('2026-12-11T10:00:00.750Z')
  assert.deepEqual(sendPlan({ kind: 'SOON' }, now), {
    sendAt: new Date('2026-12-11T10:30:00.750Z'), expireBy: new Date('2026-12-11T11:00:00.000Z'), sendText: 'today, within 30 minutes',
  })
})

test('a date sends at 14:00 IST; an evening quote for tomorrow expires at noon tomorrow', () => {
  // 20:00 IST on Friday.
  assert.deepEqual(sendPlan({ kind: 'DATE', date: '2026-12-12' }, at('2026-12-11T14:30:00Z')), {
    sendAt: new Date('2026-12-12T08:30:00Z'), expireBy: new Date('2026-12-12T06:30:00Z'), sendText: 'on 12 December 2026',
  })
})

test('a morning quote for tomorrow, or any later date, gives the buyer 24 hours', () => {
  const morning = at('2026-12-11T03:30:00Z')
  assert.deepEqual(sendPlan({ kind: 'DATE', date: '2026-12-12' }, morning).expireBy, new Date('2026-12-12T03:30:00Z'))
  assert.deepEqual(sendPlan({ kind: 'DATE', date: '2026-12-20' }, morning).expireBy, new Date('2026-12-12T03:30:00Z'))
})

test('dates run from tomorrow to 30 days ahead by the IST calendar, Sundays included', () => {
  const now = at('2026-12-11T19:00:00Z') // 00:30 IST on Saturday 12 Dec
  assert.equal(sendPlan({ kind: 'DATE', date: '2026-12-12' }, now), null)
  assert.equal(sendPlan({ kind: 'DATE', date: '2026-12-13' }, now).sendText, 'on 13 December 2026')
  assert.ok(sendPlan({ kind: 'DATE', date: '2027-01-11' }, now))
  assert.equal(sendPlan({ kind: 'DATE', date: '2027-01-12' }, now), null)
})

test('the quote body is strict: whole paise up to ₹5,000, a known send choice, and no totals', () => {
  const valid = { deliveryPaise: 12000, send: { kind: 'DATE', date: '2026-12-12' }, version: 0 }
  assert.equal(quoteInput.safeParse(valid).success, true)
  for (const body of [
    { ...valid, totalPaise: 1 }, { ...valid, subtotalPaise: 1 }, { ...valid, deliveryPaise: -1 },
    { ...valid, deliveryPaise: 500001 }, { ...valid, deliveryPaise: 1.5 }, { ...valid, send: { kind: 'DATE' } },
    { ...valid, send: { kind: 'LATER' } }, { ...valid, send: { kind: 'SOON', date: '2026-12-12' } },
    { ...valid, version: MAX_QUOTES_PER_ORDER + 1 }, { ...valid, send: { kind: 'DATE', date: '2026-02-30' } },
  ]) assert.equal(quoteInput.safeParse(body).success, false, JSON.stringify(body))
})

test('the request hash changes with every field of the intent', () => {
  const body = { deliveryPaise: 12000, send: { kind: 'DATE', date: '2026-12-12' }, version: 1 }
  const hash = quoteIntentHash(body)
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.equal(quoteIntentHash(structuredClone(body)), hash)
  for (const other of [{ ...body, deliveryPaise: 12001 }, { ...body, version: 2 }, { ...body, send: { kind: 'SOON' } },
    { ...body, send: { kind: 'DATE', date: '2026-12-13' } }]) assert.notEqual(quoteIntentHash(other), hash)
})

test('a link\'s short_url is trusted only on https at rzp.io or razorpay.com exactly (§3)', () => {
  for (const url of ['https://rzp.io/i/AbC123', 'https://razorpay.com/payment-links/x', 'https://rzp.io:443/i/x']) {
    assert.equal(trustedShortUrl(url), true, url)
  }
  for (const url of ['http://rzp.io/i/x', 'https://rzp.io.example.test/i/x', 'https://example.test/rzp.io', 'https://pay.rzp.io/i/x',
    'https://rzp.io:8443/i/x', 'https://buyer@rzp.io/i/x', 'rzp.io/i/x', '']) assert.equal(trustedShortUrl(url), false, url)
})

test('a paid link is read as Razorpay really answers it: its payment names no link; one that names another link never counts', async t => {
  // The paid example of https://razorpay.com/docs/api/payments/payment-links/fetch-id-standard.md, with an expiry as ours have.
  const answer = { id: 'plink_KBnb7I424Rc1R9', amount: 10000, amount_paid: 10000, currency: 'INR', customer: [], expire_by: 1662457339,
    order_id: 'order_KBneAVhT2zbzsU', reference_id: '111', short_url: 'https://rzp.io/i/alaBxs0i', status: 'paid',
    payments: [{ amount: 10000, created_at: 1661852741, method: 'card', payment_id: 'pay_KBnebtRrhTEatJ', status: 'captured' }] }
  const client = body => paymentLinkClient(async () => Response.json(body), 'rzp_test_fixture', 'fixture')
  const link = await client(answer).fetch(answer.id)
  assert.deepEqual([link.status, ownPayments(link).map(item => item.payment_id)], ['paid', ['pay_KBnebtRrhTEatJ']])
  const named = plink_id => client({ ...answer, payments: [{ ...answer.payments[0], plink_id }] }).fetch(answer.id)
  assert.equal(ownPayments(await named(answer.id)).length, 1)
  assert.equal(ownPayments(await named('plink_another')).length, 0)
  // "Is it paid?" never hangs on that list, and an answer we can't read shows in the log: field names, never content.
  const warn = t.mock.method(console, 'warn', () => {})
  const odd = { ...answer, payments: [{ note: 'private detail' }] }
  assert.equal((await client(odd).state(answer.id)).status, 'paid')
  await assert.rejects(client(odd).fetch(answer.id))
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(call.arguments[0])),
    [{ event: 'razorpay_answer_unreadable', fields: ['payments.0.payment_id', 'payments.0.status'] }])
})

test('order amounts: a coupon comes off the sweets only, rounded as special offers are, then delivery is added', () => {
  assert.deepEqual(orderAmounts(20000, null, 6000), { discountPaise: 0, totalPaise: 26000 })
  assert.deepEqual(orderAmounts(20000, null, null), { discountPaise: 0, totalPaise: 20000 })
  // Odd subtotals at 1%, 10% and 90%: Math.round of the sweets after the discount, as mapOffer does for offers.
  assert.deepEqual(orderAmounts(12345, 1, 0), { discountPaise: 123, totalPaise: 12222 })
  assert.deepEqual(orderAmounts(12345, 10, 5000), { discountPaise: 1234, totalPaise: 16111 })
  assert.deepEqual(orderAmounts(12345, 90, 5000), { discountPaise: 11110, totalPaise: 6235 })
  // R19: offer boxes are part of the subtotal but never of the coupon's base.
  assert.deepEqual(orderAmounts(120000, 10, 5000, 90000), { discountPaise: 3000, totalPaise: 122000 })
  assert.deepEqual(orderAmounts(150000, null, 5000, 150000), { discountPaise: 0, totalPaise: 155000 })
  assert.deepEqual(orderAmounts(150000, 10, 0, 150000), { discountPaise: 0, totalPaise: 150000 })
  assert.deepEqual(orderAmounts(12345, 10, 5000, 0), orderAmounts(12345, 10, 5000))
  for (const [subtotal, percent] of [[999, 10], [12345, 33], [3333, 15], [101, 50], [5, 10]]) {
    const sweets = Math.round(subtotal * (100 - percent) / 100)
    assert.equal(orderAmounts(subtotal, percent, null).discountPaise, subtotal - sweets, subtotal + ' at ' + percent)
  }
  // Delivery is never discounted: the same discount with any charge.
  assert.equal(orderAmounts(20000, 25, 0).discountPaise, orderAmounts(20000, 25, 99900).discountPaise)
  assert.equal(orderAmounts(20000, 25, 99900).totalPaise, 15000 + 99900)
  // A quote order before its charge: sweets after the discount only.
  assert.deepEqual(orderAmounts(20000, 25, null), { discountPaise: 5000, totalPaise: 15000 })
})

test('quote-order messages: default names, a bad name turns only them off, the shop alert needs both settings (§7)', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.deepEqual(readQuoteMessages({}), { quote: 'delivery_quote', dispatch: 'sks_order_on_the_way', closed: 'order_not_completed',
    cancelled: 'sks_order_cancelled', deliveryCharge: 'sks_delivery_charge', request: 'sks_request_received', newOrder: 'sks_new_order' })
  assert.equal(readQuoteMessages({ WHATSAPP_NEW_ORDER_TEMPLATE: 'sks_new_order_v2' }).newOrder, 'sks_new_order_v2')
  assert.equal(warn.mock.callCount(), 0, 'no shop alert is not a warning')
  const shop = { SHOP_ALERT_WHATSAPP_TO: '+919000070001', WHATSAPP_SHOP_ALERT_TEMPLATE: 'shop_new_quote_order' }
  assert.deepEqual(readQuoteMessages({ ...shop, WHATSAPP_QUOTE_TEMPLATE: 'delivery_quote_v2' }), { quote: 'delivery_quote_v2',
    dispatch: 'sks_order_on_the_way', closed: 'order_not_completed', cancelled: 'sks_order_cancelled', deliveryCharge: 'sks_delivery_charge', request: 'sks_request_received', newOrder: 'sks_new_order',
    shopAlert: { to: '+919000070001', template: 'shop_new_quote_order' } })
  assert.equal(readQuoteMessages({ ...shop, WHATSAPP_CLOSED_TEMPLATE: 'Order Not Completed' }), undefined)
  const halves = [{ SHOP_ALERT_WHATSAPP_TO: shop.SHOP_ALERT_WHATSAPP_TO }, { WHATSAPP_SHOP_ALERT_TEMPLATE: shop.WHATSAPP_SHOP_ALERT_TEMPLATE },
    { ...shop, SHOP_ALERT_WHATSAPP_TO: '9000070001' }, { ...shop, SHOP_ALERT_WHATSAPP_TO: '+91900007000' },
    { ...shop, WHATSAPP_SHOP_ALERT_TEMPLATE: 'Shop alert' }]
  for (const half of halves) assert.equal(readQuoteMessages(half).shopAlert, undefined, JSON.stringify(Object.keys(half)))
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(call.arguments[0]).code),
    ['WHATSAPP_CONFIG_INVALID', ...halves.map(() => 'WHATSAPP_SHOP_ALERT_INVALID')])
  for (const call of warn.mock.calls) assert.ok(!/9000070001|shop_new_quote_order|Shop alert/.test(call.arguments[0]), call.arguments[0])
})

test('the new order message: short number, sweets and offer boxes, rupees, city and PIN; never the customer', () => {
  const line = (productName, weightGrams, quantity) => ({ productName, weightGrams, quantity })
  const order = { id: '8f3c2a71-d9cb-469f-a165-70867728950e', totalPaise: 125000,
    deliveryAddress: { recipient: 'Priya Devi', contact: '+919000070002', street: '12 Car Street', city: 'Vellore', pincode: '632001' },
    lines: [line('Ghee Mysore Pak', 500, 2), line('Kaju Katli', 1000, 1)], offerLines: [{ title: 'ASSORTED SWEETS', quantity: 1 }] }
  const sent = newOrderParameters(order)
  assert.deepEqual(sent, ['8F3C2A71', 'Ghee Mysore Pak 500g × 2, Kaju Katli 1kg × 1, ASSORTED SWEETS × 1', '1,250', 'Vellore, 632001'])
  assert.doesNotMatch(sent.join(' '), /Priya|90000|Car Street/)
  // Text that could break the template, or a link or number typed as the city, does not go out.
  const odd = newOrderParameters({ ...order, lines: [line('Milk\n  Cake', 250, 1)], offerLines: [],
    deliveryAddress: { ...order.deliveryAddress, city: 'https://evil.example/9000070002 Vellore\nTown' } })
  assert.deepEqual([odd[1], odd[3]], ['Milk Cake 250g × 1', 'https evil example Vellore Town, 632001'])
  assert.equal(newOrderParameters({ ...order, deliveryAddress: { city: '12345' } })[3], 'not given', 'Meta refuses an empty value')
  // At most five items, offer boxes included, then the count of the rest.
  const names = count => newOrderParameters({ ...order, lines: Array.from({ length: count }, (_, n) => line('Sweet ' + n, 250, 1)) })[1]
  assert.equal(names(4), 'Sweet 0 250g × 1, Sweet 1 250g × 1, Sweet 2 250g × 1, Sweet 3 250g × 1, ASSORTED SWEETS × 1')
  assert.equal(names(7), 'Sweet 0 250g × 1, Sweet 1 250g × 1, Sweet 2 250g × 1, Sweet 3 250g × 1, Sweet 4 250g × 1 and 3 more')
  // Long names keep whole items inside the length limit too.
  const long = newOrderParameters({ ...order, lines: Array.from({ length: 40 }, (_, n) => line('Special Laddoo '.repeat(7) + n, 250, 1)), offerLines: [] })[1]
  assert.ok([...long].length <= 420, String(long.length))
  const [, shown, more] = /^(.*) and (\d+) more$/.exec(long)
  assert.equal(shown.split(', ').length + Number(more), 40)
  assert.match(shown, / 250g × 1$/)
})

test('a fault in the shop’s own order message never holds up the customers’ messages', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const asked = []
  const db = { $executeRaw: async sql => {
    asked.push(/'(WHATSAPP|WA_SHOP_ORDER)'/.exec(sql.join(''))[1])
    if (asked.at(-1) === 'WA_SHOP_ORDER') throw new Error('relation "OrderAlert" does not exist')
    return 2
  } }
  assert.equal(await whatsAppSender(db, {}, undefined, readQuoteMessages({})).enqueue(), 2)
  assert.deepEqual(asked, ['WHATSAPP', 'WA_SHOP_ORDER'])
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['{"event":"whatsapp_shop_order_unavailable"}']])
})

test('quote-order message texts: at most 60 characters each, the link whole, times in IST across midnight (§7)', () => {
  assert.equal(istTime(new Date('2026-12-12T10:10:00Z')), '12 December 2026, 3:40 pm IST')
  assert.equal(istTime(new Date('2026-12-12T18:29:59Z')), '12 December 2026, 11:59 pm IST')
  assert.equal(istTime(new Date('2026-12-12T18:30:00Z')), '13 December 2026, 12:00 am IST')
  assert.equal(istTime(new Date('2026-12-13T06:35:00Z')), '13 December 2026, 12:05 pm IST')
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e'
  const link = 'https://rzp.io/i/' + 'A'.repeat(70)
  const sent = quoteParameters({ id, subtotalPaise: 123450, discountPaise: 0, buyerName: 'Dr. Priya Devi' }, { deliveryPaise: 6000, totalPaise: 129450,
    shortUrl: link, sendKind: 'DATE', sendAt: new Date('2026-12-13T08:30:00Z'), expireBy: new Date('2026-12-13T06:30:00Z') })
  assert.deepEqual(sent, ['Priya', id, '1,234.50', '60', '1,294.50', link, 'on 13 December 2026', '13 December 2026, 12:00 pm IST'])
  assert.equal(quoteParameters({ id, subtotalPaise: 100, discountPaise: 0, buyerName: null }, { deliveryPaise: 0, totalPaise: 100, shortUrl: link,
    sendKind: 'SOON', sendAt: new Date(), expireBy: new Date('2026-12-13T06:30:00Z') })[6], 'today, within 30 minutes')
  // With a coupon, {{3}} is the sweets after the discount, so {{3}} + {{4}} = {{5}} (docs/coupon-codes-spec.md).
  const discounted = quoteParameters({ id, subtotalPaise: 123450, discountPaise: 12345, buyerName: 'Ravi' }, { deliveryPaise: 6000,
    totalPaise: 117105, shortUrl: link, sendKind: 'SOON', sendAt: new Date(), expireBy: new Date('2026-12-13T06:30:00Z') })
  assert.deepEqual(discounted.slice(2, 5), ['1,111.05', '60', '1,171.05'])
  assert.deepEqual(dispatchParameters({ id, buyerName: 'Ravi', courierName: '  ', trackingNumber: null }),
    ['Ravi', id, "the shop's delivery", 'not available'])
  assert.deepEqual(dispatchParameters({ id, buyerName: 'Ravi', courierName: 'Speed\nPost', trackingNumber: 'X'.repeat(80) }),
    ['Ravi', id, 'Speed Post', 'X'.repeat(60)])
  assert.deepEqual(['LINK_EXPIRED', 'NOT_CONFIRMED', 'NOT_DELIVERABLE', 'CUSTOMER_CANCELLED']
    .map(quoteEndReason => closedParameters({ id, buyerName: 'Ravi', quoteEndReason })[2]), ['the payment link expired',
    'the shop could not confirm delivery in time', 'the shop cannot deliver to this address', 'you asked us to cancel it'])
  const alert = shopAlertParameters({ id, subtotalPaise: 20000, discountPaise: 0, heldUntil: new Date('2026-12-13T10:10:00Z'),
    deliveryAddress: { recipient: 'Gift Receiver', contact: '+919000079999', pincode: '110001' } })
  assert.deepEqual(alert, [id, '200', '110001', '13 December 2026, 3:40 pm IST'])
  // With a coupon the shop's {{2}} is the sweets after the discount: never more than the customer pays for them (R17).
  assert.equal(shopAlertParameters({ id, subtotalPaise: 20000, discountPaise: 3000, heldUntil: new Date('2026-12-13T10:10:00Z'),
    deliveryAddress: { pincode: '110001' } })[1], '170')
  for (const text of [...sent.filter(text => text !== link), ...alert]) assert.ok(text.length <= 60, text)
})

// §5 (U-2): an ended order says "Nothing was charged" only when no capture was recorded for it.
test('endedCharge: null with no capture or once paid; else every capture, refunded only when processed refunds cover it', () => {
  const refund = (amountPaise, state = 'PROCESSED') => ({ amountPaise, state })
  assert.equal(endedCharge('UNPAID', []), null)
  assert.equal(endedCharge('PAID', [{ amountPaise: 24000, refunds: [] }]), null)
  assert.equal(endedCharge('PAYMENT_REVIEW', [{ amountPaise: 24000, refunds: [] }]), null)
  assert.deepEqual(endedCharge('UNPAID', [{ amountPaise: 24000, refunds: [] }]), { amountPaise: 24000, refunded: false })
  // Two captures (an old link and a new one) add up; refunds that failed or are still pending don't count as refunded.
  const two = [{ amountPaise: 24000, refunds: [refund(24000)] }, { amountPaise: 26000, refunds: [refund(26000, 'FAILED'), refund(26000, 'PENDING')] }]
  assert.deepEqual(endedCharge('UNPAID', two), { amountPaise: 50000, refunded: false })
  assert.deepEqual(endedCharge('UNPAID', [two[0], { amountPaise: 26000, refunds: [refund(20000), refund(6000)] }]), { amountPaise: 50000, refunded: true })
})

// I-5: "Check payment" answers 503 PAYMENT_UNCONFIRMED only for Razorpay; a database outage reaches the app's 503.
test('"Check payment" lets a database outage through to the usual 503 and names Razorpay for anything else (I-5)', async () => {
  const actor = { uid: 'fixture-admin', requestId: 'fixture-request' }
  const failingWith = error => deliveryQuoteService({ commerceOrder: { count: async () => 1 },
    deliveryQuote: { findMany: async () => { throw error } } }, {}, async () => 'unknown')
  const outage = Object.assign(new Error('Can\'t reach database server'), { code: 'P1001' })
  await assert.rejects(failingWith(outage).check('00000000-0000-4000-8000-000000000001', actor), outage)
  assert.deepEqual(await failingWith(new Error('Razorpay answered 500')).check('00000000-0000-4000-8000-000000000001', actor),
    { status: 503, code: 'PAYMENT_UNCONFIRMED' })
})
