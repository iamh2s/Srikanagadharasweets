import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { createServer } from 'vite'

let vite
let zones
let checkout
let payment
let admin
let text

before(async () => {
  vite = await createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { resolve: { externalConditions: ['node', 'module-sync'] } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
  })
  zones = await vite.ssrLoadModule('/src/pages/AdminDeliveryZones.tsx')
  // CustomerCommerce reads the page's host name when it loads.
  globalThis.window ??= { location: { hostname: 'shop.example.test' } }
  checkout = await vite.ssrLoadModule('/src/pages/CustomerCommerce.tsx')
  payment = await vite.ssrLoadModule('/src/pages/PostgresCheckoutPayment.tsx')
  admin = await vite.ssrLoadModule('/src/pages/AdminPage.tsx')
  text = await vite.ssrLoadModule('/src/data/deliveryText.ts')
})

after(async () => { await vite?.close() })

// React's server render separates adjacent text with comments; the shopper sees one sentence.
const plain = html => html.replaceAll('<!-- -->', '')
const zone = (id, fields = {}) => ({ id, name: 'Zone ' + id, mode: fields.chargePaise == null ? 'CLOSED' : 'FIXED', chargePaise: null, minDays: null, maxDays: null, open: false, version: 3, updatedAt: null, ...fields })

test('a charge typed in rupees is sent in paise; an empty box closes the zone', () => {
  assert.equal(zones.rupeesToPaise('60'), 6000)
  assert.equal(zones.rupeesToPaise(' 60.5 '), 6050)
  assert.equal(zones.rupeesToPaise('60.05'), 6005)
  assert.equal(zones.rupeesToPaise('0'), 0, 'free delivery is the admin’s choice')
  assert.equal(zones.rupeesToPaise('5000'), 500000)
  assert.equal(zones.rupeesToPaise(''), null)
  for (const bad of ['5000.01', '-1', '1e3', '60.555', '₹60', '60,00', '.5']) assert.equal(zones.rupeesToPaise(bad), undefined, bad)
})

test('the form sends only what the server accepts: days for every zone but local, both or neither, and days before opening', () => {
  const fixed = fields => ({ mode: 'FIXED', ...fields })
  assert.deepEqual(zones.zoneInput('local', fixed({ charge: '40', minDays: '3', maxDays: '5' })), { input: { mode: 'FIXED', chargePaise: 4000, minDays: null, maxDays: null } })
  assert.deepEqual(zones.zoneInput('south', fixed({ charge: '120', minDays: '3', maxDays: '5' })), { input: { mode: 'FIXED', chargePaise: 12000, minDays: 3, maxDays: 5 } })
  assert.equal(zones.zoneInput('south', fixed({ charge: '', minDays: '3', maxDays: '5' })).field, 'charge', 'a fixed zone needs its charge')
  assert.equal(zones.zoneInput('south', fixed({ charge: '120', minDays: '', maxDays: '' })).field, 'minDays', 'a non-local zone needs its days to open')
  assert.equal(zones.zoneInput('south', fixed({ charge: '', minDays: '3', maxDays: '' })).field, 'charge')
  assert.equal(zones.zoneInput('south', fixed({ charge: '120', minDays: '6', maxDays: '5' })).field, 'maxDays')
  assert.equal(zones.zoneInput('south', fixed({ charge: '120', minDays: '3', maxDays: '31' })).field, 'maxDays')
  assert.equal(zones.zoneInput('south', fixed({ charge: '12.345', minDays: '3', maxDays: '5' })).field, 'charge')
})

test('"Shop confirms" and "Closed" send no charge, whatever the charge box holds, and keep the days rules', () => {
  assert.deepEqual(zones.zoneInput('south', { mode: 'QUOTE', charge: '120', minDays: '', maxDays: '' }), { input: { mode: 'QUOTE', chargePaise: null, minDays: null, maxDays: null } })
  assert.deepEqual(zones.zoneInput('local', { mode: 'QUOTE', charge: '', minDays: '', maxDays: '' }), { input: { mode: 'QUOTE', chargePaise: null, minDays: null, maxDays: null } }, 'local may be QUOTE')
  assert.deepEqual(zones.zoneInput('south', { mode: 'CLOSED', charge: '120', minDays: '3', maxDays: '5' }), { input: { mode: 'CLOSED', chargePaise: null, minDays: 3, maxDays: 5 } })
  assert.equal(zones.zoneInput('south', { mode: 'CLOSED', charge: '', minDays: '3', maxDays: '' }).field, 'maxDays')
})

async function withFetch(reply, run) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(reply.body), { status: reply.status }) }
  try { return { result: await run(), calls } } catch (error) { return { error, calls } } finally { globalThis.fetch = real }
}

test('saving a zone sends paise and the loaded version with the CSRF token; a stale version is a conflict, not an error', async () => {
  const saved = zone('south', { chargePaise: 12000, minDays: 3, maxDays: 5, open: true, version: 4 })
  const ok = await withFetch({ status: 200, body: { data: saved } },
    () => zones.saveDeliveryZone('south', { mode: 'FIXED', chargePaise: 12000, minDays: 3, maxDays: 5 }, 3, 'csrf-fixture'))
  assert.deepEqual(ok.result, saved)
  assert.equal(ok.calls[0].url, '/api/v1/admin/delivery-zones/south')
  assert.equal(ok.calls[0].init.method, 'PATCH')
  assert.equal(ok.calls[0].init.headers['X-CSRF-Token'], 'csrf-fixture')
  assert.deepEqual(JSON.parse(ok.calls[0].init.body), { mode: 'FIXED', chargePaise: 12000, minDays: 3, maxDays: 5, version: 3 })

  const stale = await withFetch({ status: 409, body: { error: { code: 'VERSION_CONFLICT', message: 'Someone else changed this zone.' } } },
    () => zones.saveDeliveryZone('south', { chargePaise: 12000, minDays: 3, maxDays: 5 }, 3, 'csrf-fixture'))
  assert.equal(stale.result, 'changed')

  const incomplete = await withFetch({ status: 409, body: { error: { code: 'ZONE_INCOMPLETE', message: 'Set the delivery days before opening this zone.' } } },
    () => zones.saveDeliveryZone('south', { chargePaise: 12000, minDays: null, maxDays: null }, 3, 'csrf-fixture'))
  assert.equal(incomplete.error?.message, 'Set the delivery days before opening this zone.', 'the server’s reason is shown')
})

test('each zone row shows its name, state and values; local has no day fields; a conflict says why over the newest values', () => {
  const row = (z, conflict = false) => plain(renderToString(createElement(zones.ZoneForm, { zone: z, csrfToken: 't', conflict, changed: () => {} })))
  const local = row(zone('local', { chargePaise: 4050, open: true }))
  assert.match(local, /<h3 id="zone-local-title">Zone local<\/h3>/)
  assert.match(local, />Open</)
  assert.match(local, /name="zone-local-charge"[^>]*value="40.50"/)
  assert.doesNotMatch(local, /zone-local-minDays|zone-local-maxDays/, 'local is delivered on the chosen day')
  const south = row(zone('south', { chargePaise: 12000, minDays: 3, maxDays: 5, open: true }))
  assert.match(south, /name="zone-south-charge"[^>]*value="120"/)
  assert.match(south, /name="zone-south-minDays"[^>]*value="3"/)
  assert.match(south, /name="zone-south-maxDays"[^>]*value="5"/)
  assert.match(south, /Save<span class="sr-only">: Zone south<\/span>/, 'each Save names its zone')
  // The mode is a labelled radio group; the charge box shows only for a fixed charge.
  assert.match(south, /<legend>[^<]*<\/legend>/)
  for (const label of ['Fixed charge', 'Shop confirms', 'Closed']) assert.match(south, new RegExp('type="radio"[^>]*name="zone-south-mode"[^<]*/?>' + '(<span>)?' + label))
  assert.match(south, /checked="" value="FIXED"/)
  const closed = row(zone('far'))
  assert.match(closed, /ks-admin-pill">Closed</)
  assert.match(closed, /checked="" value="CLOSED"/)
  assert.doesNotMatch(closed, /name="zone-far-charge"/, 'no charge box unless the charge is fixed')
  const quote = row(zone('far', { mode: 'QUOTE', open: true }))
  assert.match(quote, /ks-admin-pill">Shop confirms</)
  assert.doesNotMatch(quote, /name="zone-far-charge"/)
  assert.doesNotMatch(closed, /role="alert"/)
  assert.match(row(zone('far'), true), /role="alert" tabindex="-1">Someone else changed this zone after you opened it, so nothing was saved\. These are the newest values\./)
})

const choice = delivery => plain(renderToString(createElement(checkout.DeliveryChoice, { delivery, slotId: delivery.slots[0].id, reserved: false, choose: () => {} })))

test('checkout shows the server’s charge, and for a courier zone the dispatch date and when it arrives', () => {
  const html = choice({ date: '2026-12-12', chargePaise: 9000, slots: [{ id: 'dispatch', date: '2026-12-12', expectedFrom: '2026-12-15', expectedTo: '2026-12-18' }] })
  assert.match(html, /<h3>Delivery charge<\/h3><p>₹90<\/p>/)
  assert.match(html, /Dispatched on 12 December 2026\. Arrives between 15 December 2026 and 18 December 2026\./)
  assert.doesNotMatch(html, /<select/, 'a courier zone has no time slot to choose')
  const sameDay = choice({ date: '2026-12-12', chargePaise: 0, slots: [{ id: 'dispatch', expectedFrom: '2026-12-14', expectedTo: '2026-12-14' }] })
  assert.doesNotMatch(sameDay, /₹0|Free/i, 'a ₹0 charge is never shown as a price: the courier is paid on arrival')
  assert.match(sameDay, /Arrives on 14 December 2026\./)
})

test('local delivery keeps its date and the morning or afternoon slot', () => {
  const html = choice({ date: '2026-12-12', chargePaise: 4050, slots: [
    { id: 'morning', startsAt: '2026-12-12T09:00:00+05:30', endsAt: '2026-12-12T12:00:00+05:30' },
    { id: 'afternoon', startsAt: '2026-12-12T14:00:00+05:30', endsAt: '2026-12-12T18:00:00+05:30' }] })
  assert.match(html, /<p>₹40\.50<\/p>/)
  assert.match(html, /Delivery slot on 12 December 2026/)
  assert.match(html, /<option value="morning"[^>]*>09:00–12:00 IST<\/option><option value="afternoon"[^>]*>14:00–18:00 IST<\/option>/)
  assert.doesNotMatch(html, /Arrives/)
})

test('a PIN code the shop does not deliver to yet asks the shopper to call the shop', () => {
  const html = renderToString(createElement(MemoryRouter, null, createElement(payment.DeliveryClosed)))
  assert.match(html, /Delivery to this PIN code isn’t open yet\. Please call the shop on <a href="tel:\+91\d{10}">[^<]+<\/a> to order\./)
})

test('a shopper’s courier order shows its dispatch date in words, never the slot id', () => {
  const details = slot => plain(renderToString(createElement(checkout.AccountOrderDetails, { order: {
    id: 'O1', status: 'PAID', totalPaise: 9000, createdAt: '2026-12-11T10:00:00Z', dispatchDate: '2026-12-12', deliverySlot: slot, items: [] } })))
  const courier = details('dispatch')
  assert.match(courier, /<p>Dispatch date 12 December 2026<\/p>/)
  assert.doesNotMatch(courier, /dispatch</, 'no raw slot id')
  assert.match(details('morning'), /<p>Delivery slot morning<\/p>/, 'local orders keep their slot line')
})

test('admin orders show a courier order’s dispatch date without hours, and its expected window', () => {
  assert.equal(admin.deliverySlotText({ startsAt: '2026-12-12', endsAt: '2026-12-12' }), '2026-12-12')
  assert.equal(admin.deliverySlotText({ startsAt: '2026-12-12T09:00', endsAt: '2026-12-12T12:00' }), '2026-12-12 · 09:00–12:00 IST')
  assert.equal(text.arrivalWindow('2026-12-15', '2026-12-18'), 'between 15 December 2026 and 18 December 2026')
  assert.equal(text.arrivalWindow('2026-12-15', '2026-12-15'), 'on 15 December 2026')
})

// R16 §9: Payment review lists extra captures to refund, and captures not verified yet.
test('Payment review lists captures to refund in plain words, each with one Refund button, and unverified ones without', async () => {
  const review = await vite.ssrLoadModule('/src/pages/PaymentReview.tsx')
  const toRefund = [
    { providerPaymentId: 'pay_A1', orderId: '11111111-1111-4111-8111-111111111111', reason: 'DUPLICATE_CAPTURE', amountPaise: 45000, refundablePaise: 45000, recordedAt: '2026-12-12T05:00:00.000Z' },
    { providerPaymentId: 'pay_B2', orderId: '22222222-2222-4222-8222-222222222222', reason: 'QUOTE_SUPERSEDED', amountPaise: 30000, refundablePaise: 10000, recordedAt: '2026-12-12T06:00:00.000Z' },
    { providerPaymentId: 'pay_C3', orderId: '33333333-3333-4333-8333-333333333333', reason: 'MULTIPLE_CAPTURES', amountPaise: 5000, refundablePaise: 5000, recordedAt: '2026-12-12T07:00:00.000Z' },
  ]
  const notVerified = [{ providerPaymentId: 'pay_D4', orderId: '44444444-4444-4444-8444-444444444444', amountPaise: 12000, recordedAt: '2026-12-12T04:00:00.000Z' }]
  const html = plain(renderToString(createElement(review.CaptureGroups, { toRefund, notVerified, counts: { toRefund: 3, notVerified: 1 }, busy: null, refund: () => {} })))
  assert.match(html, /<h4[^>]*>To refund \(3\)<\/h4>/)
  for (const words of ['Paid twice', 'Paid on a replaced or closed link', 'Several payments on one link', 'pay_A1', '11111111']) assert.ok(html.includes(words), words)
  assert.match(html, /<button type="button"[^>]*>Refund ₹100(\.00)?<span class="sr-only">[^<]*pay_B2/, 'the button names the remaining amount and the payment')
  assert.equal((html.match(/>Refund ₹/g) ?? []).length, 3)
  assert.match(html, /<h4[^>]*>Not verified yet \(1\)<\/h4>/)
  assert.ok(html.includes('pay_D4'))
  assert.ok(html.indexOf('pay_A1') < html.indexOf('pay_B2'), 'oldest first, as the server sends them')
  const empty = plain(renderToString(createElement(review.CaptureGroups, { toRefund: [], notVerified: [], counts: { toRefund: 0, notVerified: 0 }, busy: null, refund: () => {} })))
  assert.ok(empty.includes('Nothing to refund.'))
  assert.doesNotMatch(empty, /Not verified yet/, 'the group shows only when it has captures')
})

test('one Refund press refunds the remaining amount of that capture, with one key reused on a retry', async () => {
  const review = await vite.ssrLoadModule('/src/pages/PaymentReview.tsx')
  const item = { providerPaymentId: 'pay_B2', orderId: '22222222-2222-4222-8222-222222222222', reason: 'QUOTE_SUPERSEDED', amountPaise: 30000, refundablePaise: 10000, recordedAt: '2026-12-12T06:00:00.000Z' }
  const ok = await withFetch({ status: 201, body: { data: { id: 'r1', state: 'PENDING' } } }, () => review.refundCapture(item, 'key-1', 'csrf-fixture'))
  assert.equal(ok.calls[0].url, '/api/v1/admin/refunds')
  assert.equal(ok.calls[0].init.headers['Idempotency-Key'], 'key-1')
  assert.equal(ok.calls[0].init.headers['X-CSRF-Token'], 'csrf-fixture')
  assert.deepEqual(JSON.parse(ok.calls[0].init.body), { orderId: item.orderId, providerPaymentId: 'pay_B2', amountPaise: 10000, reason: 'DUPLICATE_CHARGE' })
  const refused = await withFetch({ status: 409, body: { error: { code: 'PAYMENT_UNAVAILABLE', message: 'This payment cannot be refunded.' } } }, () => review.refundCapture(item, 'key-1', 'c'))
  assert.equal(refused.error?.message, 'This payment cannot be refunded.')
})

// R16 §9: checkout in a "Shop confirms" zone, and the buyer's order page.
const quoteModule = () => vite.ssrLoadModule('/src/pages/QuoteOrders.tsx')

test('a shop-confirmed checkout shows the sweets and "confirmed by the shop", never a total, and places the order with no payment', async () => {
  const quotes = await quoteModule()
  const render = props => plain(renderToString(createElement(MemoryRouter, null, createElement(quotes.QuoteCheckout,
    { subtotalPaise: 45000, email: 'a@example.com', whatsApp: false, whatsAppBox: null, place: async () => {}, ...props }))))
  const html = render({})
  assert.ok(html.includes('Sweets'), 'the sweets line')
  assert.ok(html.includes('₹450'))
  assert.ok(html.includes('Delivery: confirmed by the shop'))
  assert.doesNotMatch(html, /Total/, 'no total before the shop confirms the charge')
  assert.match(html, /<button[^>]*type="button"[^>]*>Place order \(no payment now\)<\/button>/)
  assert.ok(html.includes('The shop will send you the delivery charge and the total by SMS, by email. You pay once, by a Razorpay link. Nothing is charged now. You can also pay from My orders.'))
  assert.equal(quotes.quoteCopy({ email: false, whatsApp: true }),
    'The shop will send you the delivery charge and the total by SMS and on WhatsApp. You pay once, by a Razorpay link. Nothing is charged now. You can also pay from My orders.')
  assert.equal(quotes.QUOTE_WHATSAPP_LABEL, 'Send me the delivery charge, payment link and order updates on WhatsApp.')
})

test('after a quote order the page names the order and its deadline in a focusable heading', async () => {
  const quotes = await quoteModule()
  const html = plain(renderToString(createElement(MemoryRouter, null, createElement(quotes.QuotePlaced,
    { order: { id: 'abcdef12-3456-4789-8abc-def012345678', quoteDeadline: '2026-12-13T10:10:00.000Z' } }))))
  assert.match(html, /<h2[^>]*tabindex="-1"[^>]*>Order ABCDEF12 placed\. Waiting for the shop’s delivery charge \(by 13 Dec, 3:40 pm\)<\/h2>/i)
  assert.match(html, /href="\/account\/orders\/abcdef12-3456-4789-8abc-def012345678"/)
})

test('the buyer’s quote order shows waiting, the pay link only when it is https, the end reason, or that it is on its way', async () => {
  const quotes = await quoteModule()
  const show = order => plain(renderToString(createElement(MemoryRouter, null, createElement(quotes.QuoteOrderStatus, { order, cancel: async () => {} }))))
  const base = { id: 'abcdef12-3456-4789-8abc-def012345678', subtotalPaise: 45000, quoteState: 'AWAITING_QUOTE', quote: null, quoteEndReason: null, dispatch: null }
  const waiting = show({ ...base, status: 'AWAITING_QUOTE', quoteDeadline: '2026-12-13T10:10:00.000Z' })
  assert.ok(waiting.includes('Waiting for the shop’s delivery charge, by 13 Dec, 3:40 pm'))
  assert.doesNotMatch(waiting, /Pay ₹/, 'never a dead Pay link')
  const quote = { deliveryPaise: 6000, totalPaise: 51000, payUrl: 'https://rzp.io/l/abc', expireBy: '2026-12-13T06:30:00.000Z', send: { kind: 'SOON' }, sendAt: '2026-12-12T10:40:00.000Z', sendText: 'today, within 30 minutes' }
  const quoted = show({ ...base, status: 'AWAITING_PAYMENT', quoteState: 'QUOTED', quoteDeadline: null, quote })
  for (const words of ['Sweets', '₹450', 'Delivery', '₹60', 'Total', '₹510', 'We will send it today, within 30 minutes', 'Valid until 13 Dec, 12:00 pm']) assert.ok(quoted.includes(words), words)
  assert.match(quoted, /<a[^>]*href="https:\/\/rzp\.io\/l\/abc"[^>]*>Pay ₹510<\/a>/)
  assert.doesNotMatch(quoted.match(/<a[^>]*href="https:[^>]*>/)[0], /target=/, 'the pay link opens in the same tab')
  assert.match(quoted, /<button[^>]*>Remove this unpaid order<\/button>/)
  const unsafe = show({ ...base, status: 'AWAITING_PAYMENT', quoteState: 'QUOTED', quoteDeadline: null, quote: { ...quote, payUrl: 'javascript:alert(1)' } })
  assert.doesNotMatch(unsafe, /javascript:|Pay ₹/, 'a link that is not https is never rendered')
  const lines = {
    LINK_EXPIRED: 'The payment link expired. Nothing was charged.',
    NOT_CONFIRMED: 'The shop couldn’t confirm the delivery charge in time. Nothing was charged.',
    NOT_DELIVERABLE: 'The shop can’t deliver to this address. Nothing was charged.',
    CUSTOMER_CANCELLED: 'You cancelled this order. Nothing was charged.',
  }
  for (const [reason, line] of Object.entries(lines)) {
    const html = show({ ...base, status: reason === 'LINK_EXPIRED' || reason === 'NOT_CONFIRMED' ? 'EXPIRED' : 'CANCELLED', quoteState: 'EXPIRED', quoteEndReason: reason, endedCharge: null })
    assert.ok(html.includes(line), reason)
    assert.doesNotMatch(html, /Remove this|Pay ₹/)
  }
  const sent = show({ ...base, status: 'PAID', quoteState: 'QUOTED', dispatch: { at: '2026-12-14T05:00:00.000Z', courier: 'DTDC', tracking: 'X123' } })
  assert.ok(sent.includes('On its way'))
  assert.ok(sent.includes('DTDC') && sent.includes('X123'))
})

// R17 (docs/coupon-codes-spec.md): the admin Coupons section. Fixture codes only, never the owner's.
const couponsModule = () => vite.ssrLoadModule('/src/pages/AdminCoupons.tsx')
const coupon = (fields = {}) => ({ code: 'TEST10', percentOff: 10, active: true, version: 0, updatedAt: '2026-12-12T04:00:00.000Z', ...fields })

test('a new coupon is a code of 3 to 20 letters or digits in capitals and a whole percent from 1 to 90; anything else names its box', async () => {
  const { couponInput } = await couponsModule()
  assert.deepEqual(couponInput({ code: 'test10', percent: '10' }), { input: { code: 'TEST10', percentOff: 10 } })
  assert.deepEqual(couponInput({ code: ' Diwali7KQ2 ', percent: ' 90 ' }), { input: { code: 'DIWALI7KQ2', percentOff: 90 } })
  for (const code of ['AB', 'A'.repeat(21), 'DIWALI 10', 'DIWALI-10', '']) assert.equal(couponInput({ code, percent: '10' }).field, 'code', code)
  for (const percent of ['0', '91', '1.5', '', 'ten', '-5']) assert.equal(couponInput({ code: 'TEST10', percent }).field, 'percent', percent)
  assert.equal(couponInput({ code: 'TEST10', percent: '0' }).problem, 'Enter a whole percent from 1 to 90.')
})

test('the Coupons section has the two labelled boxes, the guessing hint, and each code with Change %, Turn off and Delete named for it', async () => {
  const { AddCoupon, CouponRow } = await couponsModule()
  const form = plain(renderToString(createElement(AddCoupon, { csrfToken: 't', added: () => {} })))
  assert.match(form, /<label[^>]*>[\s\S]*Coupon code[\s\S]*<input[^>]*name="coupon-code"[^>]*maxLength="20"/)
  assert.match(form, /Discount %[\s\S]*<input[^>]*name="coupon-percent"[^>]*inputMode="numeric"/)
  assert.match(form, /<button type="submit"[^>]*>Add coupon<\/button>/)
  assert.ok(form.includes('Codes can be guessed. Turn a code off when its offer ends. For a code meant for a few customers, add random letters, like DIWALI7KQ2.'))
  const row = plain(renderToString(createElement(CouponRow, { coupon: coupon(), csrfToken: 't', changed: () => {} })))
  for (const words of ['TEST10', '10% off', 'On']) assert.ok(row.includes(words), words)
  assert.match(row, /<input[^>]*name="coupon-TEST10-percent"[^>]*value="10"/)
  assert.match(row, />Save<span class="sr-only"> the percent for TEST10<\/span><\/button>/)
  assert.match(row, />Turn off<span class="sr-only"> TEST10<\/span><\/button>/)
  assert.match(row, />Delete<span class="sr-only"> TEST10<\/span><\/button>/)
  const off = plain(renderToString(createElement(CouponRow, { coupon: coupon({ active: false }), csrfToken: 't', changed: () => {} })))
  assert.match(off, />Turn on<span class="sr-only"> TEST10<\/span><\/button>/)
  assert.ok(off.includes('Off'))
})

test('coupon writes send the admin headers and the version; a delete answers 204; a refusal keeps the server’s code and text', async () => {
  const { couponRequest } = await couponsModule()
  const added = await withFetch({ status: 201, body: { data: coupon() } }, () => couponRequest('POST', '', { code: 'TEST10', percentOff: 10 }, 'csrf-fixture'))
  assert.equal(added.calls[0].url, '/api/v1/admin/coupons')
  assert.equal(added.calls[0].init.method, 'POST')
  assert.equal(added.calls[0].init.headers['X-CSRF-Token'], 'csrf-fixture')
  assert.equal(added.calls[0].init.headers['X-SKS-Auth'], '1')
  assert.deepEqual(added.result, coupon())
  const changed = await withFetch({ status: 200, body: { data: coupon({ percentOff: 15, version: 1 }) } },
    () => couponRequest('PATCH', '/TEST10', { percentOff: 15, version: 0 }, 'c'))
  assert.equal(changed.calls[0].url, '/api/v1/admin/coupons/TEST10')
  assert.deepEqual(JSON.parse(changed.calls[0].init.body), { percentOff: 15, version: 0 })
  const deleted = await withFetch({ status: 204 }, () => couponRequest('DELETE', '/TEST10', undefined, 'c'))
  assert.equal(deleted.error, undefined)
  assert.equal(deleted.calls[0].init.method, 'DELETE')
  assert.equal(deleted.calls[0].init.body, undefined)
  const taken = await withFetch({ status: 409, body: { error: { code: 'COUPON_EXISTS', message: 'That coupon code already exists.' } } },
    () => couponRequest('POST', '', { code: 'TEST10', percentOff: 10 }, 'c'))
  assert.equal(taken.error?.code, 'COUPON_EXISTS')
  assert.equal(taken.error?.message, 'That coupon code already exists.')
})

// R17 checkout: the browser sends only the code; the server's order says the discount.
const couponCheckout = () => vite.ssrLoadModule('/src/pages/CouponCheckout.tsx')

test('the order carries a typed coupon code in capitals, and no code key when the box is empty', () => {
  const customer = { recipient: 'Asha', contact: '+919000000000', street: '1 Main Road', country: 'India', city: 'Chennai', state: 'Tamil Nadu' }
  const delivery = { date: '2026-12-12', slotId: 'slot-1' }
  const line = { product: { id: 'kaju-katli' }, weight: '500g', quantity: 1 }
  assert.equal(checkout.orderInput(customer, '600001', delivery, [line], false, ' test10 ').couponCode, 'TEST10')
  assert.equal('couponCode' in checkout.orderInput(customer, '600001', delivery, [line], false, ''), false)
  assert.equal('couponCode' in checkout.orderInput(customer, '600001', delivery, [line], false), false)
  for (const field of ['discountPaise', 'couponPercent', 'totalPaise', 'subtotalPaise']) {
    assert.equal(field in checkout.orderInput(customer, '600001', delivery, [line], false, 'TEST10'), false, 'never an amount: ' + field)
  }
})

test('the coupon box is optional, says the code is checked on continuing, and shows a refusal under it', async () => {
  const { CouponBox, couponProblem } = await couponCheckout()
  const box = (props = {}) => plain(renderToString(createElement(CouponBox, { value: '', change: () => {}, error: '', locked: false, ...props })))
  const html = box()
  assert.match(html, /<label[^>]*>Coupon code \(optional\)<\/label>/)
  assert.match(html, /<input[^>]*name="coupon-code"[^>]*maxLength="20"/)
  assert.ok(html.includes('Coupon checked when you continue.'))
  assert.doesNotMatch(html, /role="alert"/)
  const refused = box({ value: 'TEST10', error: 'This coupon code doesn’t work for this order.' })
  assert.match(refused, /<p[^>]*role="alert"[^>]*>This coupon code doesn’t work for this order\.<\/p>/)
  assert.match(refused, /aria-invalid="true"/)
  assert.match(box({ locked: true }), /<input[^>]*disabled=""/)
  assert.equal(couponProblem(''), '')
  assert.equal(couponProblem('test10'), '')
  assert.equal(couponProblem('AB'), 'Enter 3 to 20 letters or numbers, with no spaces.')
  assert.equal(couponProblem('DIWALI 10'), 'Enter 3 to 20 letters or numbers, with no spaces.')
})

test('a reserved order and My orders show the server’s coupon line; a quote order adds up Sweets − Coupon + Delivery', async () => {
  const { CouponLine } = await couponCheckout()
  const line = plain(renderToString(createElement(CouponLine, { coupon: { code: 'TEST10', percentOff: 10 }, discountPaise: 3100 })))
  assert.match(line, /Coupon TEST10 \(10% off sweets\)[\s\S]*−₹31/)
  assert.equal(plain(renderToString(createElement(CouponLine, { coupon: null, discountPaise: 0 }))), '')
  const account = plain(renderToString(createElement(MemoryRouter, null, createElement(checkout.AccountOrderDetails, { order: {
    id: 'O1', status: 'PAID', subtotalPaise: 31000, deliveryPaise: 6000, discountPaise: 3100, totalPaise: 33900, coupon: { code: 'TEST10', percentOff: 10 },
    createdAt: '2026-12-11T10:00:00Z', items: [] } }))))
  assert.ok(account.indexOf('Items subtotal') < account.indexOf('Coupon TEST10') && account.indexOf('Coupon TEST10') < account.indexOf('Delivery charge'))
  const quoted = plain(renderToString(createElement(MemoryRouter, null, createElement((await quoteModule()).QuoteOrderStatus, { order: {
    id: 'abcdef12-3456-4789-8abc-def012345678', status: 'AWAITING_PAYMENT', quoteState: 'QUOTED', subtotalPaise: 31000, discountPaise: 3100,
    coupon: { code: 'TEST10', percentOff: 10 }, quote: { deliveryPaise: 6000, totalPaise: 33900, payUrl: 'https://rzp.io/l/abc', expireBy: '2026-12-13T06:30:00.000Z', sendText: 'on 14 December 2026' } },
  cancel: async () => {} }))))
  for (const words of ['Sweets', '₹310', 'Coupon TEST10 (10% off sweets)', '−₹31', 'Delivery', '₹60', 'Total', '₹339']) assert.ok(quoted.includes(words), words)
  assert.ok(quoted.indexOf('Coupon TEST10') < quoted.indexOf('Delivery'))
})

test('My orders asks before cancelling: one question, "Remove this order" and "Keep the order" (auditor U-1)', async () => {
  const quotes = await quoteModule()
  const order = { id: 'abcdef12-3456-4789-8abc-def012345678', status: 'AWAITING_QUOTE', subtotalPaise: 45000, quoteState: 'AWAITING_QUOTE',
    quoteDeadline: '2026-12-13T10:10:00.000Z', quote: null, quoteEndReason: null, dispatch: null }
  const first = plain(renderToString(createElement(MemoryRouter, null, createElement(quotes.QuoteOrderStatus, { order, cancel: async () => {} }))))
  assert.match(first, /<button type="button"[^>]*>Remove this unpaid order<\/button>/)
  assert.doesNotMatch(first, />Remove this order</, 'one tap never ends the order')
  const ask = plain(renderToString(createElement(quotes.CancelConfirm, { id: order.id, busy: false, confirm: () => {}, keep: () => {} })))
  assert.match(ask, /role="group"/)
  assert.match(ask, /<p[^>]*tabindex="-1"[^>]*>Remove order ABCDEF12\? No money was paid\.<\/p>/i)
  assert.match(ask, /<button type="button"[^>]*>Remove this order<\/button>/)
  assert.match(ask, /<button type="button"[^>]*>Keep the order<\/button>/)
})

test('an ended order says what happened to any late payment (auditor U-2)', async () => {
  const quotes = await quoteModule()
  assert.equal(quotes.chargeLine(null), 'Nothing was charged.')
  assert.equal(quotes.chargeLine({ amountPaise: 51000, refunded: false }), 'Your payment of ₹510 will be refunded.')
  assert.equal(quotes.chargeLine({ amountPaise: 51000, refunded: true }), 'Your payment of ₹510 has been refunded.')
  assert.equal(quotes.chargeLine(undefined), '', 'an older answer makes no claim')
  const show = endedCharge => plain(renderToString(createElement(MemoryRouter, null, createElement(quotes.QuoteOrderStatus, { order: {
    id: 'abcdef12-3456-4789-8abc-def012345678', status: 'CANCELLED', quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', quote: null, dispatch: null, endedCharge },
  cancel: async () => {} }))))
  assert.match(show({ amountPaise: 51000, refunded: false }), /<p>You cancelled this order\. Your payment of ₹510 will be refunded\.<\/p>/)
  assert.doesNotMatch(show({ amountPaise: 51000, refunded: true }), /Nothing was charged/)
  assert.match(show(undefined), /<p>You cancelled this order\.<\/p>/)
})

// R17 contract check (docs/api-contracts.md at 5a010f3, Coupon codes).
test('an order keeps its Idempotency-Key for the same request and gets a new one when anything changes, such as the code (ORDER_CHANGED otherwise)', async () => {
  const { intentKey } = await couponCheckout()
  const slot = { current: null }
  const first = intentKey(slot, { couponCode: 'TEST10', items: [1] })
  assert.match(first, /^[0-9a-f-]{36}$/)
  assert.equal(intentKey(slot, { couponCode: 'TEST10', items: [1] }), first, 'a lost answer retries with the same key')
  const changed = intentKey(slot, { couponCode: 'TEST20', items: [1] })
  assert.notEqual(changed, first, 'the same key with another code would be 409 ORDER_CHANGED')
  assert.equal(intentKey(slot, { items: [1] }) === changed, false, 'removing the code is a new request too')
})

test('the admin order’s coupon is read from the top level of the order, as the final contract has it', async () => {
  const { orderCoupon } = await couponCheckout()
  const coupon = { code: 'TEST10', percentOff: 10 }
  assert.deepEqual(orderCoupon({ coupon, discountPaise: 3100, quote: { subtotalPaise: 1 } }), { coupon, discountPaise: 3100 })
  assert.deepEqual(orderCoupon({ quote: { coupon, discountPaise: 3100 } }), { coupon: null, discountPaise: 0 }, 'the first draft’s place inside the quote is not read any more')
  assert.deepEqual(orderCoupon({ coupon: null, discountPaise: 0, quote: null }), { coupon: null, discountPaise: 0 })
  assert.deepEqual(orderCoupon({}), { coupon: null, discountPaise: 0 })
})

// R19 offer checkout (docs/offer-checkout-spec.md §10): an offer box is ordered as OFFER-<id>, and the server prices it.
const offerCheckout = () => vite.ssrLoadModule('/src/pages/OfferCheckout.tsx')
const OFFER_NOTE = 'Coupons don\'t apply to offer boxes.'

test('an offer line is ordered as OFFER-<id> with only a quantity; sweets keep KS-<id>-<weight>; no price or title is sent', async () => {
  const { orderSku, hasOffer } = await offerCheckout()
  const customer = { recipient: 'Asha', contact: '+919000000000', street: '1 Main Road', country: 'India', city: 'Chennai', state: 'Tamil Nadu' }
  const delivery = { date: '2026-12-16', slotId: 'slot-1' }
  const cart = [{ product: { id: 3, name: 'Kaju Katli', prices: { '500g': 310 } }, weight: '500g', quantity: 1 },
    { product: { id: -7, name: 'ASSORTED SWEETS', prices: { '1kg': 750 } }, weight: '1kg', quantity: 2 }]
  assert.equal(orderSku(cart[0].product, '500g'), 'KS-3-500g')
  assert.equal(orderSku(cart[1].product, '1kg'), 'OFFER-7')
  assert.equal(hasOffer(cart), true)
  assert.equal(hasOffer([cart[0]]), false)
  const input = checkout.orderInput(customer, '600001', delivery, cart, false)
  assert.deepEqual(input.items, [{ sku: 'KS-3-500g', quantity: 1 }, { sku: 'OFFER-7', quantity: 2 }])
  assert.equal(JSON.stringify(input).includes('750'), false, 'the browser never sends the offer price')
  assert.equal(JSON.stringify(input).includes('ASSORTED'), false, 'nor its title')
})

test('more than 10 boxes of one offer is stopped with a clear message before the server is asked', async () => {
  const { offerQuantityProblem } = await offerCheckout()
  const offer = quantity => ({ product: { id: -7, name: 'ASSORTED SWEETS' }, weight: '1kg', quantity })
  assert.equal(offerQuantityProblem([offer(10)]), '')
  assert.match(offerQuantityProblem([offer(11)]), /up to 10 of ASSORTED SWEETS/)
  assert.equal(offerQuantityProblem([{ product: { id: 3, name: 'Kaju Katli' }, weight: '500g', quantity: 40 }]), '', 'sweets keep their own limit')
})

test('the coupon box says coupons do not apply to offer boxes only when the bag holds one', async () => {
  const { CouponBox } = await couponCheckout()
  // React's server render writes the apostrophe as &#x27;; the shopper sees one.
  const box = props => plain(renderToString(createElement(CouponBox, { value: '', change: () => {}, error: '', locked: false, ...props })).replaceAll('&#x27;', "'"))
  assert.ok(box({ offerBox: true }).includes(OFFER_NOTE))
  assert.match(box({ offerBox: true }), /aria-describedby="[^"]*-hint/, 'the note is tied to the box for screen readers')
  assert.ok(!box({}).includes('offer boxes'))
  assert.ok(box({ offerBox: true }).includes('Coupon checked when you continue.'))
})

test('amounts in the bag are labelled estimates until the order is reserved; after that the server’s amounts are the only ones shown', () => {
  const items = [{ name: 'ASSORTED SWEETS', weight: 'Offer', quantity: 2, total: 1500 }]
  const before = plain(renderToString(createElement(checkout.Items, { items, subtotal: 1500, estimate: true })))
  assert.ok(before.includes('Estimated item subtotal') && before.includes('₹1,500'))
  assert.match(before, /estimates/i)
  const after = plain(renderToString(createElement(checkout.Items, { items, subtotal: 1500, estimate: false })))
  assert.ok(after.includes('ASSORTED SWEETS') && after.includes('Qty 2'))
  assert.ok(!after.includes('₹') && !after.includes('Estimated'), 'no browser-made amount once the server has priced the order')
})

test('an offer that is gone shows the server’s message and a link back to the bag to remove it', async () => {
  const { OfferUnavailable } = await offerCheckout()
  const html = plain(renderToString(createElement(MemoryRouter, null, createElement(OfferUnavailable, { message: 'This offer is no longer available. Please remove it from your bag.' }))))
  assert.match(html, /This offer is no longer available\. Please remove it from your bag\./)
  assert.match(html, /<a[^>]*href="\/cart"[^>]*>[^<]*remove[^<]*<\/a>/i)
  assert.match(html, /class="cc-link cc-tap"/, 'and a 44 px target')
})

test('an order with an offer box tells the shopper to call or WhatsApp their choice of sweets, once; a sweets-only order does not', () => {
  const order = items => ({ id: 'O1', status: 'PAID', subtotalPaise: 150000, deliveryPaise: 6000, totalPaise: 156000, createdAt: '2026-12-15T10:00:00Z', items })
  const offerLine = { sku: 'OFFER-7', productName: 'ASSORTED SWEETS', weightGrams: null, quantity: 2, unitPricePaise: 75000, lineTotalPaise: 150000 }
  const sweet = { sku: 'KS-3-500g', productName: 'Kaju Katli', weightGrams: 500, quantity: 1, lineTotalPaise: 31000 }
  const html = plain(renderToString(createElement(MemoryRouter, null, createElement(checkout.AccountOrderDetails, { order: order([sweet, offerLine, { ...offerLine, sku: 'OFFER-8' }]) }))))
  assert.match(html, /ASSORTED SWEETS · Offer box × 2 · ₹1,500/)
  assert.doesNotMatch(html, /ASSORTED SWEETS · Quantity/)
  assert.equal(html.split('Call or WhatsApp us with your choice of sweets.').length, 2, 'one line, not one per box')
  assert.match(html, /<a class="cc-link cc-tap" href="tel:\+91\d{10}">/, 'the phone link is a 44 px target')
  const plainOrder = plain(renderToString(createElement(MemoryRouter, null, createElement(checkout.AccountOrderDetails, { order: order([sweet]) }))))
  assert.ok(!plainOrder.includes('Call or WhatsApp'))
  const paid = plain(renderToString(createElement(MemoryRouter, null, createElement(checkout.PaymentSuccessful, { reference: 'R1', amount: 156000, whatsApp: false, offerBox: true }))))
  assert.ok(paid.includes('Call or WhatsApp us with your choice of sweets.'))
})

// ---- Order stages: the customer's landing page (docs/order-status-spec.md §3, contract C) ----
test('the page treats an order as confirmed ONLY when the server stage says so, whatever the browser hints', async () => {
  const { landingOf, keepChecking, POLL_EVERY_MS, POLL_FOR_MS, clearsBag } = await vite.ssrLoadModule('/src/data/orderStage.ts')
  assert.equal(landingOf('confirmed'), 'confirmed')
  assert.equal(landingOf('sent'), 'confirmed')
  assert.equal(landingOf('delivered'), 'confirmed')
  assert.equal(landingOf('processing'), 'checking')
  assert.equal(landingOf('review'), 'checking')
  assert.equal(landingOf('pending'), 'pending')
  assert.equal(landingOf('timed_out'), 'timed_out')
  assert.equal(landingOf('cancelled'), 'cancelled')
  assert.equal(landingOf('awaiting_quote'), 'waiting')
  // A client "success", the old status text or anything unknown is never confirmed.
  for (const hint of [undefined, null, '', 'success', 'paid', 'PAID', 'captured', 'CONFIRMED', 'Order confirmed', 42, {}]) {
    assert.equal(landingOf(hint), 'unknown', String(hint))
    assert.equal(clearsBag(hint), false)
  }
  assert.equal(clearsBag('confirmed'), true)
  assert.equal(clearsBag('pending'), false)
  // Polling: at most one request every 3 s, for 60 s, only while the server is checking.
  assert.ok(POLL_EVERY_MS >= 3000)
  assert.equal(POLL_FOR_MS, 60000)
  assert.equal(keepChecking('processing', 0), true)
  assert.equal(keepChecking('review', POLL_FOR_MS - 1), true)
  assert.equal(keepChecking('review', POLL_FOR_MS), false)
  for (const stage of ['pending', 'confirmed', 'sent', 'delivered', 'cancelled', 'timed_out', 'awaiting_quote', undefined]) assert.equal(keepChecking(stage, 0), false, String(stage))
})

test('time left, the bag clears once per order, and account labels come from the stage', async () => {
  const { timeLeft, bagClearedOnce, orderLabel } = await vite.ssrLoadModule('/src/data/orderStage.ts')
  const now = Date.parse('2026-12-20T10:00:00Z')
  assert.equal(timeLeft('2026-12-20T10:12:30Z', now), '12 min 30 s')
  assert.equal(timeLeft('2026-12-20T10:00:45Z', now), '45 s')
  assert.equal(timeLeft('2026-12-20T09:59:59Z', now), null, 'passed')
  assert.equal(timeLeft(undefined, now), null)
  assert.equal(timeLeft('not a time', now), null)
  const store = new Map()
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value) } }
  assert.equal(bagClearedOnce(storage, 'order-1'), true, 'the first time clears')
  assert.equal(bagClearedOnce(storage, 'order-1'), false, 'a later visit to the same page does not')
  assert.equal(bagClearedOnce(storage, 'order-2'), true)
  assert.equal(bagClearedOnce({ getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }, 'order-3'), false, 'storage that cannot be used never clears a bag a second time')
  assert.equal(orderLabel({ stage: 'confirmed', status: 'PAID' }), 'Order confirmed')
  assert.equal(orderLabel({ stage: 'timed_out', status: 'HOLD_EXPIRED' }), 'Order not confirmed: time ran out')
  assert.equal(orderLabel({ stage: 'review', status: 'PAYMENT_REVIEW' }), 'Processing: checking your payment')
  assert.equal(orderLabel({ stage: 'cancelled', status: 'CANCELLED' }), 'Order cancelled', 'a cancelled quote order is no longer "awaiting payment"')
  assert.equal(orderLabel({ status: 'AWAITING_PAYMENT' }), 'awaiting payment', 'an older server without a stage keeps its text')
})

const landingOrder = (fields = {}) => ({ id: '3f2b8c1e-aaaa-bbbb-cccc-1234567890ab', stage: 'pending', lastPayment: null, afterClose: false, totalPaise: 25200,
  heldUntil: '2026-12-20T10:12:30Z', items: [], ...fields })
async function landing(fields, props = {}) {
  const { OrderLandingView } = await vite.ssrLoadModule('/src/pages/OrderLanding.tsx')
  const html = renderToString(createElement(MemoryRouter, null, createElement(OrderLandingView, { order: landingOrder(fields), now: Date.parse('2026-12-20T10:00:00Z'),
    stalled: false, busy: false, error: '', pay() {}, cancel() {}, refresh() {}, ...props })))
  return plain(html)
}

test('Order confirmed shows for a confirmed, sent or delivered order only, with the reference, the amount and a link to the order', async () => {
  for (const stage of ['confirmed', 'sent', 'delivered']) {
    const html = await landing({ stage })
    assert.match(html, /<h2[^>]*>Order confirmed<\/h2>/, stage)
    assert.match(html, /3F2B8C1E/, 'the order number')
    assert.match(html, /₹252/)
    assert.match(html, /href="\/account\/orders\/3f2b8c1e-aaaa-bbbb-cccc-1234567890ab"/)
    assert.doesNotMatch(html, /Pay now|Remove this/)
  }
  // The server says pending while the browser reported a success: the page is not "confirmed".
  const notYet = await landing({ stage: 'pending' })
  assert.doesNotMatch(notYet, /Order confirmed/)
})

test('a pending order says payment was not completed with Pay now and Remove this unpaid order, and adds the fixed line after a failed payment', async () => {
  const html = await landing({ stage: 'pending' })
  assert.match(html, /<h2[^>]*>Payment not completed<\/h2>/)
  assert.match(html, /12 min 30 s/)
  assert.match(html, />Pay now<\/button>/)
  assert.match(html, />Remove this unpaid order<\/button>/)
  assert.doesNotMatch(html, /did not go through/)
  const failed = await landing({ stage: 'pending', lastPayment: 'failed' })
  assert.ok(failed.includes('Your payment did not go through. If your bank shows a debit, contact the shop with this reference.'))
  const busy = await landing({ stage: 'pending' }, { busy: true })
  assert.match(busy, /<button[^>]*disabled[^>]*>Pay now/)
  assert.match((await landing({ stage: 'pending' }, { error: 'Please try again later.' })), /<p role="alert"[^>]*>Please try again later\.<\/p>/)
})

test('timed out, cancelled and waiting orders each have their own view with a way on', async () => {
  const timedOut = await landing({ stage: 'timed_out' })
  assert.match(timedOut, /Time ran out and your sweets were released/)
  assert.match(timedOut, />Shop again<\/a>/)
  assert.doesNotMatch(timedOut, /Pay now|Order confirmed/)
  const cancelled = await landing({ stage: 'cancelled' })
  assert.match(cancelled, /<h2[^>]*>Order cancelled<\/h2>/)
  assert.match(cancelled, />Shop again<\/a>/)
  const waiting = await landing({ stage: 'awaiting_quote' })
  assert.match(waiting, /Waiting for the delivery charge/)
  const unknown = await landing({ stage: undefined })
  assert.doesNotMatch(unknown, /Order confirmed/)
  assert.match(unknown, /Refresh/)
})

test('processing and review say "We are checking your payment", never failed, and a late payment gets the refund line', async () => {
  for (const stage of ['processing', 'review']) {
    const html = await landing({ stage })
    assert.match(html, /<h2[^>]*>We are checking your payment<\/h2>/, stage)
    assert.match(html, /role="status"/)
    assert.doesNotMatch(html, /not completed|did not go through|Pay now|Remove this|not confirmed/i, stage)
    assert.doesNotMatch(html, /after the order closed/)
    assert.doesNotMatch(html, />Refresh/, 'no refresh button while it is still checking')
  }
  const late = await landing({ stage: 'review', afterClose: true })
  assert.ok(late.includes('This payment arrived after the order closed. The shop will refund it.'))
  const stalled = await landing({ stage: 'processing' }, { stalled: true })
  assert.match(stalled, />Refresh<\/button>/)
})

test('checkout opens only when the build has the flag and the server says it is open; the old order pages redirect', async () => {
  const { checkoutIsOpen, oldOrderPageTarget } = await vite.ssrLoadModule('/src/data/orderStage.ts')
  assert.equal(checkoutIsOpen({ data: { open: true, closing: false } }), true)
  for (const body of [null, undefined, {}, { data: {} }, { data: { open: false } }, { data: { open: 'true' } }, { open: true }, 'open']) assert.equal(checkoutIsOpen(body), false, JSON.stringify(body))
  const id = '3f2b8c1e-aaaa-bbbb-cccc-1234567890ab'
  assert.equal(oldOrderPageTarget('/orders/' + id + '/confirmation'), '/payment/status?order=' + id)
  assert.equal(oldOrderPageTarget('/order-status'), '/account/orders')
  assert.equal(oldOrderPageTarget('/track-order'), '/account/orders')
  assert.equal(oldOrderPageTarget('/order-status/'), '/account/orders')
  assert.equal(oldOrderPageTarget('/account/orders/' + id), null, 'an account order page stays')
  assert.equal(oldOrderPageTarget('/orders/KS-1A2B3C4D5E6F7A8B/confirmation'), '/account/orders', 'a demo reference has no order to open')
  assert.equal(oldOrderPageTarget('/payment/status'), null)
})

test('a failed pay or cancel shows the server\'s own words, never the browser\'s "Failed to fetch"', async () => {
  const { actionMessage, ACTION_FAILED } = await vite.ssrLoadModule('/src/pages/OrderLanding.tsx')
  const { ServerMessage } = await vite.ssrLoadModule('/src/data/serverMessage.ts')
  const { readCheckout } = await vite.ssrLoadModule('/src/pages/TestPayment.tsx')
  assert.equal(actionMessage(new TypeError('Failed to fetch')), ACTION_FAILED)
  assert.equal(actionMessage(new Error('NetworkError when attempting to fetch resource.')), ACTION_FAILED)
  assert.equal(actionMessage('boom'), ACTION_FAILED)
  assert.equal(actionMessage(new ServerMessage('Please try again later.')), 'Please try again later.')
  // readCheckout turns the server's error text into a ServerMessage, and a network failure stays the browser's own error.
  const limited = await withFetch(tooMany, () => readCheckout('/orders/x/cancel', { method: 'POST' }))
  assert.ok(limited.error instanceof ServerMessage)
  assert.equal(actionMessage(limited.error), 'Please try again later.')
  const real = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  try { await readCheckout('/orders/x/cancel', { method: 'POST' }).then(() => assert.fail('should reject'), error => assert.equal(actionMessage(error), ACTION_FAILED)) } finally { globalThis.fetch = real }
  const noText = await withFetch({ status: 502, body: '<html>Bad gateway</html>' }, () => readCheckout('/orders/x/cancel', { method: 'POST' }))
  assert.equal(actionMessage(noText.error), ACTION_FAILED, 'a proxy page is not shown')
})

test('no customer or admin screen says "test payment", "test total", "test checkout", "test order" or "test revenue"', () => {
  // The old stack (TestPayment.tsx) is untouched and local-only; every other screen is checked.
  for (const file of ['CustomerCommerce', 'PostgresCheckoutPayment', 'OrderLanding', 'PaymentReview', 'AdminPage', 'AdminReporting', 'AdminDeliveryZones', 'AdminInventory']) {
    let source = ''
    try { source = readFileSync(new URL('../src/pages/' + file + '.tsx', import.meta.url), 'utf8') } catch { assert.fail(file + ' is missing') }
    const lines = source.split(/\r?\n/).filter(line => /test payment|test total|test checkout|test orders?\b|test revenue|razorpay test payment|verified razorpay test/i.test(line))
    assert.deepEqual(lines, [], file)
  }
})

// ---- Order stages: the admin orders list (S4) ----
const adminOrder = (fields = {}) => ({ reference: '3f2b8c1e-aaaa-bbbb-cccc-1234567890ab', stage: 'confirmed', createdAt: '2026-12-20T04:30:00Z', amountPaise: 25200,
  account: { uid: 'uid-123', name: 'Meena S', email: 'meena@example.com' }, paidAt: '2026-12-20T04:35:00Z', sentAt: null, cancel: null,
  providerOrderId: 'order_ABC', providerPaymentId: 'pay_XYZ', ...fields })
async function adminMeta(fields) {
  const { AdminOrderMeta } = await vite.ssrLoadModule('/src/pages/AdminOrderStage.tsx')
  return plain(renderToString(createElement(AdminOrderMeta, { order: adminOrder(fields) })))
}

test('the admin order row shows the short reference with the full id, the customer account, the stage and the times in IST', async () => {
  const html = await adminMeta()
  assert.match(html, /3F2B8C1E/)
  assert.ok(html.includes('3f2b8c1e-aaaa-bbbb-cccc-1234567890ab'))
  assert.ok(html.includes('Meena S') && html.includes('meena@example.com') && html.includes('uid-123'))
  assert.match(html, /<span[^>]*ks-admin-pill[^>]*>Confirmed<\/span>/)
  assert.match(html, /Paid<\/dt><dd>20 Dec 2026, 10:05 am IST/)
  assert.match(html, /Sent<\/dt><dd>Not sent yet/)
  const sent = await adminMeta({ stage: 'sent', sentAt: '2026-12-21T05:00:00Z' })
  assert.match(sent, />Sent<\/span>/)
  assert.match(sent, /Sent<\/dt><dd>21 Dec 2026, 10:30 am IST/)
  assert.doesNotMatch(sent, /Delivered/)
  const delivered = await adminMeta({ stage: 'delivered', sentAt: '2026-12-21T05:00:00Z', deliveredAt: '2026-12-23T05:00:00Z' })
  assert.match(delivered, /Delivered<\/dt><dd>23 Dec 2026, 10:30 am IST/)
})

test('every stage has its admin label, a cancelled order shows who and when, and an older server without a stage still renders', async () => {
  const { adminStageLabels } = await vite.ssrLoadModule('/shared/orderStages.ts')
  for (const [stage, label] of Object.entries(adminStageLabels)) assert.match(await adminMeta({ stage }), new RegExp('ks-admin-pill[^>]*>' + label + '<'), stage)
  const cancelled = await adminMeta({ stage: 'cancelled', paidAt: null, cancel: { at: '2026-12-20T05:00:00Z', reason: 'customer' } })
  assert.match(cancelled, /Cancelled<\/dt><dd>20 Dec 2026, 10:30 am IST \(by the customer\)/)
  assert.match(await adminMeta({ stage: 'cancelled', paidAt: null, cancel: { at: null, reason: 'not_deliverable' } }), /Cancelled<\/dt><dd>time not recorded \(by the shop\)/)
  assert.match(await adminMeta({ stage: 'cancelled', paidAt: null, cancel: { at: null, reason: 'customer_asked' } }), /customer asked/)
  assert.match(await adminMeta({ paidAt: null }), /Paid<\/dt><dd>Not paid/)
  const old = await adminMeta({ stage: undefined, account: undefined, paidAt: undefined, sentAt: undefined, orderStatus: 'Paid' })
  assert.match(old, /ks-admin-pill[^>]*>Paid</)
  assert.doesNotMatch(old, /undefined|null/)
})

test('the stage filter offers the eight stages, sends stage to the server and never filters in the browser', async () => {
  const { adminStageOptions, stageFilterParam } = await vite.ssrLoadModule('/src/pages/AdminOrderStage.tsx')
  const { orderStages } = await vite.ssrLoadModule('/shared/orderStages.ts')
  assert.deepEqual(adminStageOptions.map(option => option.value), ['', ...orderStages])
  assert.equal(adminStageOptions[0].label, 'All stages')
  assert.equal(stageFilterParam('review'), 'review')
  assert.equal(stageFilterParam(''), null)
  assert.equal(stageFilterParam('paid'), null, 'a value that is not a stage is never sent')
  assert.equal(stageFilterParam('timed_out'), 'timed_out')
  const page = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /params\.set\('stage', /)
  assert.doesNotMatch(page, /orders\.filter\([^)]*stage/)
})

const tooMany = { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Please try again later.' } } }

test('a 429 shows the server\'s own text: the customer profile save and sign-out say it, and so do the admin write helpers', async () => {
  const { serverMessage, ServerMessage, profileSaveMessage, signOutMessage } = await vite.ssrLoadModule('/src/data/serverMessage.ts')
  assert.equal(serverMessage(tooMany.body), 'Please try again later.')
  for (const body of [null, undefined, {}, { error: {} }, { error: { message: '' } }, { error: { message: 42 } }, { error: { message: 'x'.repeat(201) } }, '<html>429</html>'])
    assert.equal(serverMessage(body), undefined, JSON.stringify(body)?.slice(0, 30))
  assert.equal(profileSaveMessage(429, tooMany.body), 'Please try again later.')
  assert.equal(profileSaveMessage(401, tooMany.body), 'Sign in again to continue.', 'a 401 keeps its own words')
  assert.equal(profileSaveMessage(500, null), 'Your details could not be saved. Retry or continue without saving.', 'no server text, so the fixed words')
  assert.equal(signOutMessage(new ServerMessage('Please try again later.')), 'Please try again later.')
  assert.equal(signOutMessage(new TypeError('Failed to fetch')), 'Sign-out could not be confirmed. Please try again.', 'a network error keeps the fixed words, never the browser\'s text')

  const { couponRequest } = await couponsModule()
  const coupon = await withFetch(tooMany, () => couponRequest('POST', '', { code: 'TEST10', percentOff: 10 }, 'c'))
  assert.equal(coupon.error?.message, 'Please try again later.')
  assert.equal(coupon.error?.code, 'RATE_LIMITED')
})

// ---- Delivery is paid to the courier, not on the site (owner, 21 Dec) ----
const COURIER_NOTE = 'Delivery charge is not included. After you order, we send it to you by email with a secure payment link (it adds a 3% online payment fee). If you do not want to pay the delivery charge, tell us before you pay it. We cancel the order and give all your money back.'
const COURIER_TICK = 'I understand the delivery charge is paid separately, by a link sent to my email.'

test('a ₹0 delivery charge shows the courier line, never ₹0 or Free; a real charge shows its price', () => {
  const slots = [{ id: 'dispatch', expectedFrom: '2026-12-14', expectedTo: '2026-12-14' }]
  const zero = choice({ date: '2026-12-12', chargePaise: 0, slots })
  assert.ok(zero.includes(COURIER_NOTE), zero)
  assert.doesNotMatch(zero, /₹0|Free/i)
  const priced = choice({ date: '2026-12-12', chargePaise: 6000, slots })
  assert.match(priced, /<p>₹60<\/p>/)
  assert.ok(!priced.includes('tell you the delivery charge later'), 'a charged zone keeps its price')
})

test('the courier tick: Reserve (and so Pay) stays disabled with a message until it is ticked; without courier delivery there is no tick', () => {
  const render = courier => plain(renderToString(createElement(MemoryRouter, null, createElement(payment.PostgresCheckoutPayment,
    { csrfToken: 't', reserve() {}, courier, input: { address: {}, date: '2026-12-12', slotId: 'dispatch', items: [{ sku: 'KS-7-250g', quantity: 1 }], whatsappOptIn: false } }))))
  const html = render(true)
  const box = html.match(/<input[^>]*name="courier-delivery"[^>]*>/)?.[0]
  assert.ok(box, 'the tick is there')
  assert.match(box, /type="checkbox"/)
  assert.match(box, /required/)
  assert.doesNotMatch(box, /checked/, 'never ticked for the customer')
  assert.ok(html.includes(COURIER_TICK))
  assert.match(html.match(/<button[^>]*>Reserve stock and calculate total<\/button>/)[0], /disabled/)
  assert.match(html, /Tick the box above to continue\./)
  const none = render(false)
  assert.doesNotMatch(none, /courier-delivery/)
  assert.doesNotMatch(none.match(/<button[^>]*>Reserve stock and calculate total<\/button>/)[0], /disabled/)
})

test('the reserved order and the confirmed page say the delivery is paid to the courier when its charge is 0, and that it comes by email', async () => {
  const { paidToCourier } = await vite.ssrLoadModule('/src/data/courier.ts')
  assert.equal(paidToCourier(0), true)
  assert.deepEqual([6000, null, undefined].map(paidToCourier), [false, false, false])
  const confirmed = await landing({ stage: 'confirmed', status: 'PAID', deliveryPaise: 0 })
  assert.ok(confirmed.includes(COURIER_NOTE))
  assert.equal(confirmed.split('we send it to you by email').length, 2, 'said once')
  const charged = await landing({ stage: 'confirmed', status: 'PAID', deliveryPaise: 6000 })
  assert.ok(!charged.includes('we send it to you by email'))
})

test('the order page tells the delivery note until the order is sent; then it can’t be cancelled any more', async () => {
  const show = stage => plain(renderToString(createElement(MemoryRouter, null, createElement(checkout.AccountOrderDetails, { order: {
    id: '0b4c1f7e-0000-4000-8000-000000000001', status: 'PAID', stage, items: [], deliveryPaise: 0, totalPaise: 100000, createdAt: '2026-12-29T05:00:00.000Z',
  } }))))
  assert.ok(show('confirmed').includes(COURIER_NOTE))
  for (const stage of ['sent', 'delivered']) assert.ok(!show(stage).includes('we send it to you by email'), stage)
})

test('the policy pages say delivery is by courier only, not in the price, sent later by email with no amount named (owner, 30 December), paid by a link that adds a 3% online payment fee, and a cancelled order is refunded in full; privacy names the courier', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  const copy = topic => JSON.stringify(topics[topic].entries)
  for (const topic of ['terms', 'shipping', 'returns']) {
    const text = copy(topic)
    assert.match(text, /by courier only/, topic)
    assert.match(text, /not in the price/, topic)
    assert.match(text, /(courier|delivery) charge/, topic)
    assert.equal(text.split('If you do not want to pay the delivery charge, tell us before you pay it. We cancel the order and give all your money back.').length, 2, topic + ' says once that a customer who refuses the charge gets everything back')
  }
  for (const topic of ['terms', 'shipping']) {
    const text = copy(topic)
    assert.doesNotMatch(text, /₹ ?\d/, topic)
    assert.match(text, /adds a 3% online payment fee/, topic)
    assert.doesNotMatch(text, /about 3%|small payment fee/, topic)
    assert.match(text, /by email/, topic)
    assert.doesNotMatch(text, /(on|we) WhatsApp/, topic + ': the shop sends nothing on WhatsApp')
    assert.match(text, /after you pay it/, topic)
  }
  assert.match(copy('returns'), /If we cancel your order, we refund everything you paid, including the delivery charge/)
  assert.doesNotMatch(copy('returns'), /A refund from us covers what you paid on this site/)
  // The owner's cancel rule (29 Dec 2026): 20% kept, 80% back in 10 business days, no free first hour.
  for (const topic of ['faq', 'returns', 'terms']) {
    assert.match(copy(topic), /we keep a cancellation fee of 20% of the amount you paid for the sweets and send 80% back to you/, topic)
    assert.doesNotMatch(copy(topic), /10%|1 hour|5 to 10/, topic)
  }
  assert.match(copy('returns'), /within 10 business days/)
  assert.match(copy('returns'), /cancelled before we send it, you get the whole delivery charge back/)
  assert.doesNotMatch(copy('terms'), /including delivery/)
  assert.match(copy('privacy'), /share your name, phone number and delivery address with the courier only to deliver your order/)
})

// ---- The admin sends the courier charge on WhatsApp (owner, 21 Dec) ----
test('the amount preview: courier ₹100 gives ₹103; a charge must be a whole rupee amount from 1 to 5000', async () => {
  const { chargePreview, previewText } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  assert.deepEqual(chargePreview('100'), { courierPaise: 10000, amountPaise: 10300 })
  assert.deepEqual(chargePreview(' 5000 '), { courierPaise: 500000, amountPaise: 515000 })
  assert.equal(previewText(chargePreview('100')), 'Customer pays ₹103 (courier ₹100 + 3% payment fee)')
  assert.equal(previewText(chargePreview('50')), 'Customer pays ₹52 (courier ₹50 + 3% payment fee)', 'the fee is rounded up to the whole rupee, as the server does')
  assert.equal(chargePreview('85').amountPaise, 8800)
  assert.equal(chargePreview('1').amountPaise, 200, '₹1.03 rounds up to ₹2')
  for (const bad of ['', '0', '5001', '1.5', '-5', 'abc', '10 0']) assert.equal(chargePreview(bad), null, JSON.stringify(bad))
  assert.equal(previewText(null), 'Enter a whole rupee amount from ₹1 to ₹5,000.')
})

test('after a send the list keeps the buyer\'s amount, not the courier\'s, and shows it as what the customer pays', async () => {
  const { chargeUpdate, AdminCourierCharge } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const update = chargeUpdate({ courierPaise: 10000, amountPaise: 10300, status: 'SENT', shortUrl: 'https://rzp.io/l/x' })
  assert.deepEqual(update, { deliveryChargePaise: 10300, deliveryChargeStatus: 'SENT', deliveryLinkUrl: 'https://rzp.io/l/x' })
  const html = plain(renderToString(createElement(AdminCourierCharge, { csrfToken: 't', changed() {}, order: { reference: 'abc', ...update } })))
  assert.match(html, /customer pays ₹103/)
  assert.doesNotMatch(html, /courier ₹100/)
})

test('the courier panel shows only on paid orders that carry the charge fields', async () => {
  const { courierPanelShows } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  assert.equal(courierPanelShows({ orderStatus: 'Paid', deliveryChargeStatus: 'NONE' }), true)
  for (const order of [{ orderStatus: 'Unpaid', deliveryChargeStatus: 'NONE' }, { orderStatus: 'Payment review', deliveryChargeStatus: 'NONE' }, { deliveryChargeStatus: 'NONE' }, { orderStatus: 'Paid' }]) {
    assert.equal(courierPanelShows(order), false, JSON.stringify(order))
  }
  // A cancelled order takes no new courier charge; one already paid still shows.
  for (const status of ['NONE', 'SENT']) assert.equal(courierPanelShows({ orderStatus: 'Paid', stage: 'cancelled', deliveryChargeStatus: status }), false, status)
  assert.equal(courierPanelShows({ orderStatus: 'Paid', stage: 'cancelled', deliveryChargeStatus: 'PAID' }), true)
  // Delivery paid with the sweets: no courier link to send, unless one already was.
  assert.equal(courierPanelShows({ orderStatus: 'Paid', deliveryChargeStatus: 'NONE', quote: { deliveryPaise: 7000 } }), false)
  for (const status of ['SENT', 'PAID']) assert.equal(courierPanelShows({ orderStatus: 'Paid', deliveryChargeStatus: status, quote: { deliveryPaise: 7000 } }), true, status)
  assert.equal(courierPanelShows({ orderStatus: 'Paid', deliveryChargeStatus: 'NONE', quote: { deliveryPaise: 0 } }), true)
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(admin, /courierPanelShows\(order\) && <AdminCourierCharge /)
})

test('a fully refunded order with a paid courier charge shows the reminder to refund it in Razorpay', async () => {
  assert.match(readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8'), /<CourierRefund order=\{order\}/)
})

test('the WhatsApp link goes to the buyer’s digits with the message encoded, using the server’s amount and link', async () => {
  const { whatsappLink } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const sent = { recipient: 'Asha Devi', contact: '+91 98765-43210', id: '3f2b8c1e-aaaa-bbbb-cccc-1234567890ab', amountPaise: 10300, shortUrl: 'https://rzp.io/l/x?a=1&b=2' }
  const url = whatsappLink(sent)
  assert.ok(url.startsWith('https://wa.me/919876543210?text='), url)
  const text = new URL(url).searchParams.get('text')
  assert.equal(text, 'Hello Asha, the courier charge for your Sri Kanagadhara Sweets order 3F2B8C1E is ₹103 (includes the 3% online payment fee). Please pay here: https://rzp.io/l/x?a=1&b=2. We will send your sweets once it is paid. Thank you!')
  assert.ok(!url.slice(url.indexOf('?text=')).includes(' '), 'spaces are encoded')
  assert.ok(url.includes('%26b%3D2'), 'the payment link’s own & and = are encoded')
  assert.equal(whatsappLink({ ...sent, contact: 'n/a' }), null, 'no phone number, no link')
})

test('the admin courier panel shows its input, the live line, the button, and the status; Paid hides the form', async () => {
  const { AdminCourierCharge } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const view = order => plain(renderToString(createElement(AdminCourierCharge, { csrfToken: 't', changed() {},
    order: { reference: '3f2b8c1e-aaaa', recipient: 'Asha', contact: '+919876543210', ...order } })))
  const none = view({ deliveryChargeStatus: 'NONE' })
  assert.match(none, /Courier charge \(₹\)/)
  assert.match(none.match(/<input[^>]*name="courier-rupees"[^>]*>/)[0], /inputMode="numeric"/)
  assert.match(none, /Enter a whole rupee amount from ₹1 to ₹5,000\./)
  assert.match(none.match(/<button[^>]*>Delivery charge on WhatsApp<\/button>/)[0], /disabled/, 'nothing typed yet')
  assert.match(none, /Not sent/)
  const sent = view({ deliveryChargeStatus: 'SENT', deliveryChargePaise: 10000, deliveryLinkUrl: 'https://rzp.io/l/x' })
  assert.match(sent, />Not paid yet</, 'the word "Sent" was taken for the parcel')
  assert.match(sent, /When the customer pays, it shows here by itself\./)
  assert.doesNotMatch(sent, /has paid/)
  assert.match(sent, /<a href="https:\/\/rzp\.io\/l\/x"[^>]*>Payment link<\/a>/)
  const paid = view({ deliveryChargeStatus: 'PAID', deliveryChargePaise: 10000 })
  assert.match(paid, /Paid ✓/)
  assert.doesNotMatch(paid, /<input|<button/)
})

test('the admin menu has no Delivery charges (areas) or Delivery quotes entry, and the order rows carry the courier panel', () => {
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(admin, /name: 'Delivery charges'|name: 'Delivery quotes'|<DeliveryZonesAdmin|<DeliveryQuotesAdmin/)
  assert.match(admin, /<AdminCourierCharge /)
})

// ---- The paid delivery charge (owner, 31 Dec) ----
test('a paid delivery charge is a success message with the amount and the India time, read out when it arrives', async () => {
  const { AdminCourierCharge } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const view = (order, children) => plain(renderToString(createElement(AdminCourierCharge, { csrfToken: 't', changed() {},
    order: { reference: '3f2a9c1e-aaaa', recipient: 'Ravi', contact: '+919876543210', ...order } }, children)))
  const paid = view({ deliveryChargeStatus: 'PAID', deliveryChargePaise: 20600, deliveryPaidAt: '2026-12-31T18:01:00.000Z' }, createElement('b', null, 'next step'))
  assert.match(paid, /<div class="ks-courier-news" role="status"><p class="ks-courier-success"><strong>✓ The customer has paid the delivery charge: ₹206<\/strong>/)
  assert.match(paid, /31 Dec 2026, 11:31 pm IST/)
  assert.ok(paid.indexOf('has paid') < paid.indexOf('<b>next step</b>'), 'the next step is under the message, in the same box')
  assert.match(paid, /<b>next step<\/b><\/section>$/)
  assert.doesNotMatch(paid, /<input|<button|customer pays|shows here by itself/)
  // The region is there before the news, or a screen reader may not read the change.
  assert.match(view({ deliveryChargeStatus: 'SENT', deliveryChargePaise: 20600 }), /<div class="ks-courier-news" role="status"><\/div>/)
  assert.match(view({ deliveryChargeStatus: 'PAID', deliveryChargePaise: 20600 }), /has paid the delivery charge: ₹206<\/strong><\/p>/, 'no time kept, none shown')
})

test('"Send: order is on the way" is there in every charge state, the same big green button, and a small one once it is sent', async () => {
  const { MarkSent } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const view = (extra, props) => plain(renderToString(createElement(MarkSent, { csrfToken: 't', changed() {}, ...props,
    order: { reference: '3f2a9c1e-aaaa', recipient: 'Ravi', contact: '+919876543210', amountPaise: 100000, sentAt: null, cancel: null, ...extra } })))
  const button = label => new RegExp('<button[^>]*class="ks-admin-primary ks-courier-next"[^>]*>' + label + '</button>')
  const small = label => new RegExp('<button[^>]*class="ks-admin-edit ks-courier-link"[^>]*>' + label + '</button>')
  for (const deliveryChargeStatus of ['NONE', 'SENT', 'PAID', undefined]) {
    const html = view({ deliveryChargeStatus })
    assert.match(html, button('Send: order is on the way'))
    assert.doesNotMatch(html, /Mark as sent|Paid another way/)
  }
  // Not paid yet: the question says so first. The others ask as before.
  const ask = extra => view(extra, { startOpen: true })
  assert.match(ask({ deliveryChargeStatus: 'SENT' }), /<strong>The delivery charge is not paid yet\. Is the parcel with the courier\? You can’t undo this\.<\/strong>/)
  for (const deliveryChargeStatus of ['NONE', 'PAID', undefined]) assert.match(ask({ deliveryChargeStatus }), /<strong>Is the parcel with the courier\? You can’t undo this\.<\/strong>/)
  // In the delivery charge box with no charge sent, it says that. An order that paid delivery with the sweets has no box.
  const box = deliveryPaise => ask({ deliveryChargeStatus: 'NONE', orderStatus: 'Paid', quote: { deliveryPaise } })
  assert.match(box(0), /<strong>The delivery charge is not sent yet\. Is the parcel with the courier\? You can’t undo this\.<\/strong>/)
  assert.match(box(5000), /<strong>Is the parcel with the courier\? You can’t undo this\.<\/strong>/)
  assert.match(ask({}), />Yes, send it<\/button>/)
  // Already sent and e-mail possible: the button stays. "again" only when such a mail went out or is waiting.
  const gone = { sentAt: '2026-12-31T05:00:00.000Z', deliveryChargeStatus: 'SENT', dispatch: { at: 'then', courier: 'DTDC', tracking: 'X123' } }
  for (const emails of [{}, { order_on_its_way: 'failed' }]) {
    assert.match(view({ ...gone, emails }), small('Send: order is on the way'))
    assert.match(ask({ ...gone, emails }), /<strong>Send the “on the way” email\?<\/strong>/)
  }
  for (const order_on_its_way of ['queued', 'sent']) {
    const emails = { order_on_its_way }
    assert.match(view({ ...gone, emails }), small('Send again: order is on the way'))
    const open = ask({ ...gone, emails })
    assert.match(open, /<strong>Send the “on the way” email again\?<\/strong>/)
    assert.match(open, /value="DTDC"/)
    assert.match(open, /value="X123"/)
    assert.doesNotMatch(open, /not paid yet|wa\.me/)
  }
  assert.equal(view(gone), '', 'no e-mail, already sent: nothing, as before')
  // Cancelled, or all the money sent back: no button. A part, or a refund that failed, changes nothing.
  const refunds = (amountPaise, state) => [{ id: 'r', amountPaise, state, createdAt: 'then' }]
  for (const extra of [{}, { ...gone, emails: {} }]) {
    assert.equal(view({ ...extra, cancel: { at: null, reason: 'customer_asked' } }), '')
    assert.equal(view({ ...extra, refunds: refunds(100000, 'PROCESSED') }), '')
    assert.equal(view({ ...extra, refunds: refunds(100000, 'PENDING') }), '')
    for (const left of [refunds(40000, 'PROCESSED'), refunds(100000, 'FAILED'), []]) assert.match(view({ ...extra, refunds: left }), (extra.sentAt ? small : button)('Send: order is on the way'))
    assert.equal(view({ ...gone, ...extra, emails: {}, deliveredAt: '2027-01-02T11:00:00.000Z' }), '', 'delivered: nothing more to send')
  }
  // One place in the box whatever the status, so an open question and what was typed stay when the payment arrives.
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(admin, /\{markSent\}\s*<\/AdminCourierCharge>/)
  assert.match(admin, /\{!courierPanelShows\(order\) && markSent\}/)
  assert.match(admin, /stage: item\.sentAt \? item\.stage : 'sent'/, 'sending again moves no stage')
  assert.match(admin, /deliveryPaidAt: order\.deliveryPaidAt/)
})

test('sending again posts again: true, keeps the server’s words, and the card shows the mail as waiting', async () => {
  const { markSent, sentUpdate } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const order = { reference: '3f2a9c1e-aaaa', whatsappMessages: { enabled: true, status: { order_on_its_way: 'sent' } } }
  const dispatch = { at: 'first', courier: 'DTDC', tracking: null }
  const realFetch = globalThis.fetch, asked = []
  try {
    globalThis.fetch = async (url, options) => { asked.push([url, JSON.parse(options.body ?? 'null')]); return Response.json({ data: { dispatch } }) }
    // Nothing else is read for a second send: it is the e-mail that goes again.
    assert.deepEqual(await markSent(order, ' DTDC ', '', 't', true), { dispatch })
    assert.deepEqual(asked, [['/api/v1/admin/orders/3f2a9c1e-aaaa/dispatch', { courier: 'DTDC', tracking: '', again: true }]])
    asked.length = 0
    await markSent({ reference: 'x' }, '', '', 't')
    assert.deepEqual(asked[0][1], { courier: '', tracking: '' }, 'both fields always go (blank is "not given"), and no "again": false')
    for (const words of ['The email is just going out. Try again in a minute.', 'This order is cancelled.']) {
      globalThis.fetch = async () => Response.json({ error: { message: words } }, { status: 409 })
      await assert.rejects(markSent(order, '', '', 't', true), { message: words })
    }
  } finally { globalThis.fetch = realFetch }
  assert.deepEqual(sentUpdate({ delivery_charge: 'sent', order_on_its_way: 'failed' }, { dispatch }),
    { dispatch, sentAt: 'first', emails: { delivery_charge: 'sent', order_on_its_way: 'queued' } })
  assert.deepEqual(sentUpdate(undefined, { dispatch }), { dispatch, sentAt: 'first' }, 'no e-mail for this order: none made up')
})

test('privacy says the shop inbox also hears of a paid delivery charge', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  assert.match(JSON.stringify(topics.privacy), /When a delivery charge is paid, it gets one more with the order number, the amount, town and PIN code\. These never have your name, your phone number or your street address\./)
})

test('the quiet refresh merges only the charge and the emails, only into cards that were waiting', async () => {
  const { mergeCharges, waitingForCharge } = await vite.ssrLoadModule('/src/data/chargeWatch.ts')
  const card = (reference, extra) => ({ reference, amountPaise: 1, adminNote: 'mine', deliveryChargeStatus: 'SENT', ...extra })
  const items = [card('a'), card('b', { stage: 'confirmed' }), card('c', { deliveryChargeStatus: 'NONE' }), card('d', { stage: 'cancelled' }), card('gone')]
  assert.deepEqual([...waitingForCharge(items).keys()], ['a', 'b', 'gone'])
  const fresh = [
    { reference: 'b', amountPaise: 999, adminNote: 'theirs', stage: 'sent', deliveryChargeStatus: 'PAID', deliveryPaidAt: 'then', deliveryLinkUrl: 'u', deliveryChargePaise: 20600, emails: { delivery_charge: 'sent' } },
    { reference: 'a', deliveryChargeStatus: 'SENT' }, { reference: 'c', deliveryChargeStatus: 'PAID' }, { reference: 'new', deliveryChargeStatus: 'PAID' },
  ]
  const merged = mergeCharges(items, fresh, waitingForCharge(items))
  assert.deepEqual(merged.map(item => item.reference), ['a', 'b', 'c', 'd', 'gone'], 'no card appears, vanishes or moves')
  assert.deepEqual(merged[1], { ...items[1], deliveryChargeStatus: 'PAID', deliveryPaidAt: 'then', deliveryLinkUrl: 'u', deliveryChargePaise: 20600, emails: { delivery_charge: 'sent' } })
  assert.equal(merged[2], items[2], 'a card that was not waiting is left alone: the answer may be older than what was just done')
  assert.equal(merged[4], items[4], 'not in the answer (a filter): untouched')
  // Sent while the read was on its way: not in the waiting set, so the older answer can't undo it.
  assert.equal(mergeCharges([card('c')], [{ reference: 'c', deliveryChargeStatus: 'NONE' }], new Map())[0].deliveryChargeStatus, 'SENT')
  // A read starts, the admin sends a new charge, then the old answer arrives: the new link and amount stay.
  const before = [card('e', { deliveryLinkUrl: 'https://rzp.io/old', deliveryChargePaise: 10300 })]
  const started = waitingForCharge(before)
  const resent = [{ ...before[0], deliveryLinkUrl: 'https://rzp.io/new', deliveryChargePaise: 20600 }]
  const old = [{ reference: 'e', deliveryChargeStatus: 'SENT', deliveryLinkUrl: 'https://rzp.io/old', deliveryChargePaise: 10300 }]
  assert.equal(mergeCharges(resent, old, started)[0], resent[0])
  // The link is still the one the read began with: a newer one from the server comes in.
  assert.equal(mergeCharges(before, [{ ...old[0], deliveryLinkUrl: 'https://rzp.io/other' }], started)[0].deliveryLinkUrl, 'https://rzp.io/other')
})

test('the quiet refresh reads at once, then every 20 seconds on a visible page, again when the tab is back, and ends at a refusal', async t => {
  const { watchCharges } = await vite.ssrLoadModule('/src/data/chargeWatch.ts')
  t.mock.timers.enable({ apis: ['setInterval'] })
  const listeners = new Map()
  const page = { visibilityState: 'visible',
    addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: (name, listener) => { if (listeners.get(name) === listener) listeners.delete(name) } }
  const settled = () => new Promise(done => setImmediate(done))
  let reads = 0, answer = async () => 200
  const read = () => { reads++; return answer() }
  const stop = watchCharges(read, page)
  assert.equal(reads, 1, 'at once: after a reload the payment shows without the wait')
  t.mock.timers.tick(20_000); t.mock.timers.tick(20_000)
  assert.equal(reads, 3)
  page.visibilityState = 'hidden'; listeners.get('visibilitychange')(); t.mock.timers.tick(20_000)
  assert.equal(reads, 3, 'no request while hidden')
  page.visibilityState = 'visible'; listeners.get('visibilitychange')()
  assert.equal(reads, 4, 'at once when the tab comes back')
  for (const trouble of [async () => 503, async () => { throw new Error('offline') }]) {
    answer = trouble; t.mock.timers.tick(20_000); await settled()
  }
  t.mock.timers.tick(20_000)
  assert.equal(reads, 7, 'a failed read is silent and the next one tries again')
  stop(); t.mock.timers.tick(60_000)
  assert.equal(reads, 7)
  assert.equal(listeners.size, 0)
  // Started in a hidden tab: nothing is read until it is looked at.
  page.visibilityState = 'hidden'; reads = 0; answer = async () => 200
  const hidden = watchCharges(read, page)
  t.mock.timers.tick(20_000)
  assert.equal(reads, 0)
  page.visibilityState = 'visible'; listeners.get('visibilitychange')()
  assert.equal(reads, 1)
  hidden()
  // Signed out (401) or no longer allowed (403): the first such answer ends it.
  for (const status of [401, 403]) {
    reads = 0; answer = async () => status
    watchCharges(read, page)
    await settled()
    t.mock.timers.tick(60_000)
    assert.equal(reads, 1, String(status))
    assert.equal(listeners.size, 0)
  }
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(admin, /'X-SKS-Quiet': '1'/)
  assert.match(admin, /return response\.status/)
})

// ---- The admin "WhatsApp messages" panel (owner, 21 Dec) ----
const waOrder = (whatsappMessages) => ({ reference: '3f2b8c1e-aaaa', whatsappMessages })
const waOn = (extra = {}) => ({ enabled: true, optedIn: true, allowed: { order_confirmed: true, order_cancelled: false, delivery_charge: true }, status: {}, ...extra })

test('the WhatsApp messages panel: three rows, each button on only when allowed and not already queued or sent, with the status word', async () => {
  const { AdminWhatsAppPanel } = await vite.ssrLoadModule('/src/pages/AdminWhatsAppPanel.tsx')
  const view = whatsapp => plain(renderToString(createElement(AdminWhatsAppPanel, { order: waOrder(whatsapp), csrfToken: 't', refresh() {} })))
  const button = (html, label) => html.match(new RegExp('<button[^>]*>' + label + '</button>'))[0]
  const html = view(waOn({ status: { delivery_charge: 'sent', order_confirmed: undefined } }))
  assert.match(html, /<h3[^>]*>WhatsApp messages<\/h3>/)
  assert.doesNotMatch(button(html, 'Send order confirmed'), /disabled/)
  assert.match(button(html, 'Send order cancelled'), /disabled/, 'not allowed now')
  assert.match(button(html, 'Send delivery charge'), /disabled/, 'already sent')
  for (const word of ['Not sent', 'Sent ✓']) assert.ok(html.includes(word), word)
  const mixed = view(waOn({ allowed: { order_confirmed: true, order_cancelled: true, delivery_charge: true }, status: { order_confirmed: 'queued', order_cancelled: 'failed' } }))
  assert.match(button(mixed, 'Send order confirmed'), /disabled/, 'queued')
  assert.ok(mixed.includes('Sending…') && mixed.includes('Failed'))
  assert.doesNotMatch(button(mixed, 'Send order cancelled'), /disabled/, 'a failed one can be sent again')
  assert.match(html, /aria-live="polite"/)
})

test('switched off: no send buttons at all; not opted in: one line says why and all three are disabled', async () => {
  const { AdminWhatsAppPanel } = await vite.ssrLoadModule('/src/pages/AdminWhatsAppPanel.tsx')
  const view = whatsapp => plain(renderToString(createElement(AdminWhatsAppPanel, { order: waOrder(whatsapp), csrfToken: 't', refresh() {} })))
  const off = view(waOn({ enabled: false }))
  assert.equal(off, '')
  const noOptIn = view(waOn({ optedIn: false }))
  assert.ok(noOptIn.includes('The customer did not tick the WhatsApp box at checkout. Use the WhatsApp button above.'))
  assert.equal(noOptIn.match(/<button[^>]*disabled/g).length, 3)
})

test('sending asks once, posts the message name, and shows the server refusals in plain words; 202 refreshes the order', async () => {
  const { sendWhatsApp, refusalText } = await vite.ssrLoadModule('/src/pages/AdminWhatsAppPanel.tsx')
  assert.equal(refusalText('WHATSAPP_OFF'), 'WhatsApp messages are switched off.')
  assert.equal(refusalText('NO_WHATSAPP_OPT_IN'), 'The customer did not tick the WhatsApp box at checkout. Use the WhatsApp button above.')
  assert.equal(refusalText('NOT_ALLOWED_NOW'), 'This message can\'t be sent for this order now.')
  assert.equal(refusalText('ALREADY_SENT'), 'Already sent.')
  const realFetch = globalThis.fetch
  const seen = []
  let reply = { status: 202, body: { data: {} } }
  globalThis.fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } }) }
  try {
    await sendWhatsApp('3f2b8c1e-aaaa', 'order_confirmed', 'csrf-1')
    assert.equal(seen[0].url, '/api/v1/admin/orders/3f2b8c1e-aaaa/whatsapp')
    assert.equal(seen[0].init.method, 'POST')
    assert.equal(seen[0].init.body, '{"message":"order_confirmed"}')
    assert.equal(seen[0].init.headers['X-CSRF-Token'], 'csrf-1')
    assert.equal(seen[0].init.headers['X-SKS-Auth'], '1')
    reply = { status: 409, body: { error: { code: 'ALREADY_SENT', message: 'raw' } } }
    await assert.rejects(sendWhatsApp('3f2b8c1e-aaaa', 'order_confirmed', 'csrf-1'), { message: 'Already sent.' })
    reply = { status: 403, body: { error: { code: 'CSRF_DENIED', message: 'Request unavailable.' } } }
    await assert.rejects(sendWhatsApp('3f2b8c1e-aaaa', 'order_confirmed', 'csrf-1'), { message: 'Request unavailable.' })
  } finally { globalThis.fetch = realFetch }
  const source = readFileSync(new URL('../src/pages/AdminWhatsAppPanel.tsx', import.meta.url), 'utf8')
  assert.match(source, /window\.confirm\('Send this message to the customer on WhatsApp\?'\)/)
  assert.match(readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8'), /<AdminWhatsAppPanel /)
})

test('the privacy page names every WhatsApp message the opt-in covers', () => {
  const topics = readFileSync(new URL('../shared/supportTopics.ts', import.meta.url), 'utf8')
  assert.ok(topics.includes('the shop sends your order confirmation, delivery charge link, order updates and updates on your requests through WhatsApp'))
})

test('closed checkout offers the phone and a message, and does not read like an error', async () => {
  const html = renderToString(createElement(MemoryRouter, null, createElement(checkout.CheckoutUnavailable))).replaceAll('<!-- -->', '')
  assert.match(html, /<h2[^>]*>Order by phone for now<\/h2>/)
  assert.match(html, /Online payment opens here soon\. Your bag stays saved\./)
  assert.match(html, /<a class="button button-primary" href="tel:\+917603945699">Call 7603-945699<\/a>.*href="\/contact"[^>]*>Send a message<\/a>.*href="\/cart"[^>]*>Return to your bag<\/a>/)
  assert.doesNotMatch(html, /unavailable|unable/i)
})

test('the checkout form offers no sample details: a buyer types their own address', () => {
  const html = renderToString(createElement(MemoryRouter, null, createElement(checkout.CustomerCheckout, { cart: [], cartTotal: 0, profile: { details: {}, csrfToken: 'fixture' } })))
  assert.match(html, /name="pincode"/)
  assert.doesNotMatch(html, /sample|Example Street|9000000000/i)
})

// Cancel and refund (docs/cancel-and-code-owners-spec.md). The percent and the days come from shared/cancelRule.ts.
const cancelModule = () => vite.ssrLoadModule('/src/pages/AdminCancelRefund.tsx')
const ruleModule = () => vite.ssrLoadModule('/shared/cancelRule.ts')
const paidOrder = extra => ({ reference: 'abcdef12-3456-4789-8abc-def012345678', totalPaise: 100000, 
  recipient: 'Priya Kumar', contact: '+91 98765 43210', cancel: null, refunds: [], ...extra })
const refund = (amountPaise, state) => ({ id: 'r' + amountPaise + state, amountPaise, state, createdAt: '2026-12-02T10:00:00.000Z' })

test('the refund box is filled by the shared rule, and the second step names the order and the amount', async () => {
  const panel = await cancelModule()
  const { CANCEL_FEE_PERCENT } = await ruleModule()
  const fee = base => Math.floor(base * CANCEL_FEE_PERCENT / 10000) * 100
  assert.equal(panel.suggestedPaise('customer', paidOrder()), 100000 - fee(100000))
  // Delivery paid in the same payment goes back in full: the fee is on the sweets only.
  assert.equal(panel.suggestedPaise('customer', paidOrder({ totalPaise: 57000, quote: { deliveryPaise: 7000 } })), 57000 - fee(50000))
  assert.equal(panel.suggestedPaise('shop', paidOrder()), 100000)
  assert.equal(panel.suggestedPaise('money', paidOrder()), null)
  // Money already sent back comes off; a failed refund sent nothing.
  assert.equal(panel.suggestedPaise('shop', paidOrder({ refunds: [refund(10000, 'PROCESSED'), refund(5000, 'FAILED')] })), 90000)
  assert.equal(panel.parseRupees('800'), 80000)
  assert.equal(panel.parseRupees('99.5'), 9950)
  for (const bad of ['', '.', '1.234', 'abc']) assert.equal(panel.parseRupees(bad), null, bad)
  assert.equal(panel.amountProblem('customer', 0, 100000), '')
  assert.ok(panel.amountProblem('money', 0, 100000))
  assert.ok(panel.amountProblem('shop', 100001, 100000))
  assert.equal(panel.confirmText('customer', paidOrder().reference, 80000), 'Cancel order ABCDEF12 and send ₹800 back to the customer? You can’t undo this.')
  assert.match(panel.confirmText('shop', paidOrder().reference, 0), /send no money back/)
  assert.deepEqual(panel.refundRequest('id', 'shop', 0), { orderId: 'id', amountPaise: 0, reason: 'ORDER_ISSUE', cancel: 'shop' })
  assert.deepEqual(panel.refundRequest('id', 'money', 500), { orderId: 'id', amountPaise: 500, reason: 'ORDER_ISSUE' })
})

test('the panel: closed, open with three choices, cancelled, and money that did not go back', async () => {
  const panel = await cancelModule()
  const show = (order, extra) => plain(renderToString(createElement(panel.AdminCancelRefund, { order, csrfToken: 't', changed() {}, ...extra })))
  const closed = show(paidOrder())
  assert.match(closed, />Cancel or send money back<\/button>/)
  assert.doesNotMatch(closed, /type="radio"/, 'one tap never cancels')
  const open = show(paidOrder(), { startOpen: true })
  assert.equal(open.match(/type="radio"/g).length, 3)
  for (const words of ['Customer paid ₹1,000. Already sent back ₹0.', 'You keep ₹', 'First check that the request came from the phone number on the order.', 'Did the customer say no to the delivery charge? Then choose “Our shop cancels”: all the money goes back.']) assert.ok(open.includes(words), words)
  const cancel = { at: '2026-12-29T05:00:00.000Z', reason: 'customer_asked', refundPaise: 80000, keptPaise: 20000, missingPaise: 0 }
  const done = show(paidOrder({ cancel, refunds: [refund(80000, 'PENDING')] }))
  assert.ok(done.includes('Cancelled on 29 December 2026. ₹800 is on its way back. You keep ₹200.'))
  assert.match(done, />Check again<\/button>/)
  assert.match(done, /href="https:\/\/wa\.me\/919876543210\?text=[^"]*"[^>]*>Tell the customer on WhatsApp/)
  assert.doesNotMatch(done, /type="radio"|Try again/)
  // The automatic messages send it from the WhatsApp panel, so no second button here.
  assert.doesNotMatch(show(paidOrder({ cancel, whatsappMessages: { allowed: { order_cancelled: true }, status: {} } })), /wa\.me/)
  const failed = show(paidOrder({ cancel: { ...cancel, missingPaise: 80000 }, refunds: [refund(80000, 'FAILED')] }))
  assert.match(failed, /role="alert"[^>]*><strong>The money did not go back\.<\/strong> ₹800 is still owed/)
  assert.match(failed, />Try again<\/button>/)
  assert.doesNotMatch(failed, /on its way back/)
  const chat = decodeURIComponent(panel.cancelledChat(paidOrder(), 20000, 80000).split('text=')[1])
  assert.equal(chat, 'Hello Priya, your Sri Kanagadhara Sweets order ABCDEF12 is cancelled. You paid ₹1,000. Cancellation fee ₹200. We send ₹800 back to the account or card you paid with, within 10 business days.')
})

test('the buyer reads how to cancel a paid order, and what happened to the money of a cancelled one', async () => {
  const { OrderCancelInfo } = await vite.ssrLoadModule('/src/pages/OrderCancelInfo.tsx')
  const { CANCEL_FEE_PERCENT } = await ruleModule()
  const show = order => plain(renderToString(createElement(MemoryRouter, null, createElement(OrderCancelInfo, { order: { id: paidOrder().reference, ...order } }))))
  const notSent = show({ stage: 'confirmed', money: null })
  assert.ok(notSent.includes(`we keep ${CANCEL_FEE_PERCENT}% of the price of the sweets as a fee and send the rest back`))
  assert.match(notSent, /href="tel:[^"]+"[^>]*>Call the shop/)
  assert.match(notSent, /href="\/returns"[^>]*>Send a message/)
  assert.ok(show({ stage: 'sent' }).includes('This order is on its way, so it can’t be cancelled.'))
  assert.ok(show({ stage: 'delivered' }).includes('This order was delivered, so it can’t be cancelled.'))
  const money = { paidPaise: 100000, refundPaise: 80000, keptPaise: 20000, refundState: 'on_its_way' }
  const cancelled = show({ stage: 'cancelled', money, cancelledAt: '2026-12-29T05:00:00.000Z' })
  for (const words of ['Cancelled on 29 December 2026.', 'You paid ₹1,000.', 'Cancellation fee ₹200.', 'We send ₹800 back within 10 business days']) assert.ok(cancelled.includes(words), words)
  assert.doesNotMatch(cancelled, /Need to cancel/)
  assert.ok(show({ stage: 'cancelled', money: { ...money, refundState: 'done' } }).includes('We have sent ₹800 back to you.'))
  // A delivery charge that goes back is named too, after a cancel and after a full refund; without one nothing is said.
  assert.doesNotMatch(cancelled, /delivery charge/)
  for (const kept of [{}, { keptPaise: null }]) {
    const back = extra => show({ stage: 'cancelled', money: { ...money, ...kept, deliveryBackPaise: 20600, ...extra } })
    assert.ok(back({ deliveryBackAt: null }).includes('The delivery charge of ₹206 goes back to you too, all of it.'))
    assert.ok(back({ deliveryBackAt: '2027-01-02T10:00:00.000Z' }).includes('We have sent the delivery charge of ₹206 back to you.'))
    assert.doesNotMatch(back({ deliveryBackAt: '2027-01-02T10:00:00.000Z' }), /goes back to you too/)
  }
  for (const stage of ['pending', 'timed_out', undefined]) assert.doesNotMatch(show({ stage }), /cancel/i, String(stage))
  const view = await landing({ stage: 'cancelled', money })
  assert.match(view, /Cancellation fee ₹200\./)
  assert.doesNotMatch(view, /Order not confirmed/)
})

test('the fee is said next to every Pay button, so nobody learns it after paying', async () => {
  const { CancelFeeLine } = await vite.ssrLoadModule('/src/pages/OrderCancelInfo.tsx')
  const { CANCEL_FEE_PERCENT } = await ruleModule()
  const line = plain(renderToString(createElement(MemoryRouter, null, createElement(CancelFeeLine))))
  assert.ok(line.includes('If you cancel after paying, we keep ' + CANCEL_FEE_PERCENT + '% of the price of the sweets.'), line)
  assert.match(line, /href="\/returns"/)
  assert.ok((await landing({ stage: 'pending' })).includes('If you cancel after paying'))
  for (const file of ['PostgresCheckoutPayment', 'QuoteOrders']) assert.match(readFileSync(new URL('../src/pages/' + file + '.tsx', import.meta.url), 'utf8'), /<CancelFeeLine \/>/, file)
})

test('the report names the money kept from cancelled orders, and only when there is some', () => {
  const source = readFileSync(new URL('../src/pages/AdminReporting.tsx', import.meta.url), 'utf8')
  assert.match(source, /\(sales\?\.keptPaise \?\? 0\) > 0 && <p>Kept from cancelled orders \{money\(sales!\.keptPaise!\)\}<\/p>/)
})

test('a delivery charge still to go back has its own button, and says when it was sent back', async () => {
  const { CourierRefund } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const draw = order => plain(renderToString(createElement(CourierRefund, { order: { reference: 'r1', deliveryChargePaise: 20600, ...order }, csrfToken: 't', done() {} })))
  const due = draw({ courierRefundDue: true })
  assert.match(due, /<button type="button"[^>]*>Send the delivery charge back: ₹206<\/button>/)
  assert.doesNotMatch(due, /courier charge|Razorpay|did not go back/i)
  assert.equal(draw({ courierRefundDue: false }), '')
  assert.equal(draw({ courierRefundDue: true, deliveryChargePaise: null }), '')
  const done = draw({ courierRefundDue: false, courierRefundedAt: '2027-01-02T10:00:00.000Z' })
  assert.match(done, /The delivery charge of ₹206 was sent back on 2 January 2027\./)
  assert.doesNotMatch(done, /<button|refund id/)
  // The end of Razorpay's refund id, when the shop's server sent the money itself.
  assert.match(draw({ courierRefundedAt: '2027-01-02T10:00:00.000Z', courierRefundId: 'rfnd_Q1w2E3r4T5y6U7' }), /was sent back on 2 January 2027 \(refund id ending T5y6U7\)\./)
  // Razorpay took the refund and it failed later: said above the button.
  const failed = draw({ courierRefundDue: true, courierRefundFailed: true, courierRefundId: 'rfnd_Q1w2E3r4T5y6U7' })
  assert.match(failed, /role="alert"[^>]*><strong>The money did not go back\.<\/strong><\/p><button[^>]*>Send the delivery charge back: ₹206</)
  const admin = readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8')
  assert.match(admin, /courierRefundDue: false, courierRefundFailed: false, courierRefundedAt, courierRefundId: courierRefundId \?\? item\.courierRefundId/)
  const source = readFileSync(new URL('../src/pages/AdminCourierCharge.tsx', import.meta.url), 'utf8')
  assert.match(source, /Send \{amount\} back to the customer\?/)
  assert.match(source, /'Yes, send it back'/)
  assert.match(source, /courier-refunded/)
})

test('cancelling says whether the paid delivery charge goes back, before the click', async () => {
  const { chargeBack, chargeLine, AdminCancelRefund } = await cancelModule()
  const order = extra => paidOrder({ deliveryChargeStatus: 'PAID', deliveryChargePaise: 20600, sentAt: null, ...extra })
  const sent = { sentAt: '2027-01-02T05:00:00.000Z' }
  const goes = 'The delivery charge of ₹206 goes back too, all of it.'
  const stays = 'The parcel is already sent: the delivery charge of ₹206 stays with you.'
  const say = (choice, extra, paise) => { const back = chargeBack(choice, order(extra), paise); return back && chargeLine(back) }
  assert.equal(say('customer', {}, 80000), goes, 'not sent yet')
  assert.equal(say('customer', sent, 80000), stays)
  assert.equal(say('customer', sent, 100000), goes, 'the full amount')
  assert.equal(say('customer', { ...sent, refunds: [refund(40000, 'PROCESSED')] }, 60000), goes, 'the rest of it')
  assert.equal(say('shop', sent, 100000), goes)
  assert.equal(say('shop', sent, 50000), stays, 'less than the full amount for a sent parcel: the server keeps the charge, whoever cancels')
  assert.equal(say('shop', {}, 50000), goes, 'not sent yet')
  // Only money back, the order goes on: the charge goes with the full amount only.
  assert.equal(say('money', {}, 80000), null)
  assert.equal(say('money', {}, null), null)
  assert.equal(say('money', sent, 100000), goes)
  assert.equal(say('money', { refunds: [refund(100000, 'PROCESSED')] }, 0), null)
  for (const extra of [{ deliveryChargeStatus: 'SENT' }, { deliveryChargeStatus: 'NONE' }, { deliveryChargeStatus: undefined }, { courierRefundedAt: '2027-01-01T00:00:00.000Z' }, { deliveryChargePaise: null }])
    assert.equal(say('shop', extra, 100000), null, JSON.stringify(extra))
  const open = extra => plain(renderToString(createElement(AdminCancelRefund, { order: order(extra), csrfToken: 't', changed() {}, startOpen: true })))
  assert.ok(open({}).includes(goes))
  assert.ok(open(sent).includes(stays))
  assert.doesNotMatch(open({ deliveryChargeStatus: 'SENT' }), /goes back too|stays with you/)
  const { refundWords } = await cancelModule()
  const back = { paise: 20600, goes: true }
  assert.equal(refundWords('customer', refund(12800, 'PENDING'), back), 'Order cancelled. ₹128 and the delivery charge of ₹206 are on their way back.')
  assert.equal(refundWords('shop', null, back), 'Order cancelled. The delivery charge of ₹206 is on its way back.')
  assert.equal(refundWords('customer', refund(12800, 'PENDING'), { ...back, goes: false }), 'Order cancelled. ₹128 is on its way back.')
  assert.equal(refundWords('money', refund(12800, 'PROCESSED'), null), '₹128 is on its way back.')
  assert.equal(refundWords('customer', refund(12800, 'FAILED'), back), 'Order cancelled. The money did not go back.')
  assert.equal(refundWords('customer', null, null), 'Order cancelled.')
  // The second step names it too.
  const source = readFileSync(new URL('../src/pages/AdminCancelRefund.tsx', import.meta.url), 'utf8')
  assert.match(source, /confirmText\(choice, order\.reference, asking\)\}[^\n]*chargeLine/)
})

// Codes for people (docs/cancel-and-code-owners-spec.md, part 2).
const giftCodeModule = () => vite.ssrLoadModule('/src/data/giftCode.ts')
const codeOwnerModule = () => vite.ssrLoadModule('/src/pages/AdminCodeOwner.tsx')

test('a shared link gives its code and leaves the rest of the address', async () => {
  const { codeInAddress } = await giftCodeModule()
  assert.deepEqual(codeInAddress('?code=ravi10'), { code: 'RAVI10', search: '' })
  assert.deepEqual(codeInAddress('?a=1&code=RAVI10'), { code: 'RAVI10', search: '?a=1' })
  for (const search of ['', '?code=ab', '?code=a%20b', '?code=' + 'A'.repeat(21)]) assert.equal(codeInAddress(search), null, search)
})

test('the shop asks what a code takes off, and asks again only when there was no answer', async () => {
  const { giftPercent, giftLine } = await giftCodeModule()
  const real = globalThis.fetch
  let calls = 0, reply
  globalThis.fetch = async () => { calls++; return reply }
  const answer = (status, data) => ({ status, ok: status === 200, json: async () => ({ data }) })
  try {
    reply = answer(429)
    assert.equal(await giftPercent('BUSY10'), null)
    reply = answer(200, { percentOff: 10 })
    assert.equal(await giftPercent('BUSY10'), 10)
    assert.equal(await giftPercent('BUSY10'), 10)
    assert.equal(calls, 2)
    reply = answer(404)
    assert.equal(await giftPercent('DIWALI10'), null)
    assert.equal(await giftPercent('DIWALI10'), null)
    assert.equal(calls, 3)
  } finally { globalThis.fetch = real }
  assert.equal(giftLine('RAVI10', 10), 'Code RAVI10: 10% off your sweets.')
})

test('a person’s code is checked before it is sent; bank details come whole or not at all', async () => {
  const { ownerInput, blankOwner } = await codeOwnerModule()
  const fields = { ...blankOwner, name: ' Ravi ', phone: '9000000000' }
  assert.equal(ownerInput(fields).field, 'owner-email', 'a new code needs an e-mail address')
  assert.deepEqual(ownerInput(fields, false), { owner: { name: 'Ravi', phone: '+919000000000', email: null, percent: 5 }, percentOff: 10, bank: null })
  assert.equal(ownerInput({ ...fields, email: 'ravi@gmail' }, false).field, 'owner-email')
  fields.email = 'ravi@gmail.com'
  assert.equal(ownerInput({ ...fields, email: ' ravi@gmail.com ' }).owner.email, 'ravi@gmail.com')
  assert.equal(ownerInput({ ...fields, email: 'ravi@gmail' }).field, 'owner-email')
  // Only Gmail can sign in: the server's words, whatever the capitals.
  for (const email of ['ravi@yahoo.com', 'ravi@gmail.co', 'ravi@gmail.com.in', '+ravi@gmail.com'])
    assert.deepEqual(ownerInput({ ...fields, email }), { field: 'owner-email', problem: "Use the person's Gmail address (name@gmail.com)." }, email)
  assert.equal(ownerInput({ ...fields, email: 'Ravi@GMail.com' }).owner.email, 'Ravi@GMail.com')
  const wrong = change => ownerInput({ ...fields, ...change }).field
  assert.equal(wrong({ phone: '900' }), 'owner-phone')
  assert.equal(wrong({ percentOff: '91' }), 'owner-percent-off')
  assert.equal(wrong({ percent: '31' }), 'owner-percent')
  assert.equal(wrong({ account: '123456789' }), 'owner-holder')
  assert.equal(wrong({ holder: 'Ravi K' }), 'owner-account')
  assert.equal(wrong({ holder: 'Ravi K', account: '123456789', ifsc: 'SBIN123' }), 'owner-ifsc')
  assert.equal(wrong({ upi: 'ravi' }), 'owner-upi')
  assert.deepEqual(ownerInput({ ...fields, upi: ' ravi@okbank ' }).bank, { holder: null, account: null, ifsc: null, upi: 'ravi@okbank' })
  assert.deepEqual(ownerInput({ ...fields, holder: ' Ravi K ', account: '123456789', ifsc: 'sbin0001234' }).bank, { holder: 'Ravi K', account: '123456789', ifsc: 'SBIN0001234', upi: null })
})

test('the admin sees the example, and a person’s card with what to send', async () => {
  const { exampleLine, AddOwnerCode, OwnerPanel } = await codeOwnerModule()
  assert.equal(exampleLine('10', '5'), 'Example: sweets for ₹1,000. The customer pays ₹900, the person gets ₹45, the shop keeps ₹855.')
  assert.equal(exampleLine('', '5'), '')
  const html = element => plain(renderToString(element)).replaceAll('<!-- -->', '')
  const add = html(createElement(AddOwnerCode, { csrfToken: 't', added: () => {} }))
  assert.ok(add.includes('Gmail address') && add.includes('The person signs in with Google using exactly this address.') && !add.includes('Can stay empty'), add)
  assert.ok(add.includes('Customer gets % off') && add.includes('Person gets % commission') && add.includes('Bank details, for paying the person') && add.includes('the shop keeps ₹855.'), add)
  const owner = { name: 'Ravi', phone: '+919000000000', email: 'ravi@gmail.com', emailVerifiedAt: '2026-12-29T07:00:00.000Z', percent: 5, hasBank: true, accountEnd: '4321', orders: 12, sweetsPaise: 1080000, earnedPaise: 54000,
    waitingPaise: 0, paidPaise: 0, toPayPaise: 54000, paidThisTaxYearPaise: 0 }
  const card = change => html(createElement(OwnerPanel, { code: 'RAVI10', version: 1, percentOff: 10, storeOwner: true, owner: { ...owner, ...change }, csrfToken: 't', changed: () => {} }))
  const full = card({})
  assert.ok(full.includes('ravi@gmail.com') && full.includes('commission 5%') && full.includes('Bank account ending 4321') && full.includes('Send ₹540'), full)
  assert.doesNotMatch(full, /123456789|share of|Your share/)
  const none = card({ hasBank: false, accountEnd: null, toPayPaise: 0 })
  assert.ok(none.includes('No bank details yet') && !none.includes('Send ₹'), none)
})

test('the QR code holds the payment to the person, and a fresh bank change is pointed out', async () => {
  const { upiText, qrPath, changedLine } = await codeOwnerModule()
  assert.equal(upiText('ravi@okaxis', 'Ravi K & Sons', 54000, 'RAVI10', new Date('2026-12-31T19:00:00.000Z')),
    'upi://pay?pa=ravi@okaxis&pn=Ravi%20K%20%26%20Sons&am=540.00&cu=INR&tn=RAVI10%20January%202027') // 00:30 on 1 January in India
  assert.equal(upiText('ravi@okaxis', 'Ravi', 6510, 'RAVI10').split('&am=')[1].split('&')[0], '65.10')
  assert.equal(qrPath([[true, false], [false, true]]), 'M0 0h1v1h-1zM1 1h1v1h-1z')
  const { encode } = await import('uqr')
  const { size, data } = encode(upiText('ravi@okaxis', 'Ravi', 54000, 'RAVI10'), { ecc: 'M', border: 4 })
  assert.ok(size > 29 && data.length === size && data[0].every(dark => !dark) && qrPath(data).startsWith('M4 4h1v1h-1z'))
  const now = Date.parse('2026-12-31T10:00:00.000Z')
  assert.equal(changedLine('2026-12-29T05:00:00.000Z', now), 'Bank details changed on 29 December. Call the person before you pay.')
  assert.equal(changedLine('2026-12-24T09:00:00.000Z', now), '')
  assert.equal(changedLine(null, now), '')
})

const hari = { name: 'Hari Prasad', email: 'hari@gmail.com' }
const pending = { id: '7f6a1c2e-0000-4000-8000-000000000001', amountPaise: 720, paidAt: '2026-12-29T06:00:00.000Z', voidedAt: null, verifiedAt: null }
const confirmedAt = '2026-12-29T07:00:00.000Z'
const html = (component, props) => plain(renderToString(createElement(component, props)))

const codeHolder = { name: 'Ravi', phone: '+919000000000', email: 'ravi@gmail.com', emailVerifiedAt: null, percent: 5, hasBank: true, accountEnd: '4321', orders: 12,
  sweetsPaise: 1080000, earnedPaise: 54000, waitingPaise: 0, paidPaise: 0, toPayPaise: 54000, paidThisTaxYearPaise: 0, lastPayout: null }
const messages = () => vite.ssrLoadModule('/shared/codeMail.ts')
const origin = 'https://shop.example', link = origin + '/my-code'

test('the plain message has the words and the page ready', async () => {
  const { moneyMail, codeMail } = await messages()
  const money = moneyMail({ ...hari, code: 'HARI10', amountPaise: 720, paidAt: pending.paidAt, origin })
  assert.equal(money.subject, 'Hari, we sent you ₹7.20')
  assert.equal(money.text, 'Hello Hari,\n\nwe sent you ₹7.20 for your code HARI10.\n\nPlease look in your bank account. When the money is there, open this page, sign in with this Gmail and press "Yes, I got the money":\n\n' + link
    + '\n\nWe never ask for a payment OTP, a PIN or a bank password.\n\nThank you!\nSri Kanagadhara Sweets\n+91 76039 45699')
  const code = codeMail({ name: 'Ravi Kumar', email: 'ravi@gmail.com', code: 'RAVI10', percentOff: 10, percent: 5, origin })
  assert.equal(code.subject, 'Ravi, your own code RAVI10 is ready')
  assert.equal(code.text, 'Hello Ravi,\n\nyou have your own code at Sri Kanagadhara Sweets: RAVI10.\n\nPlease open this page and sign in with this Gmail. That is all: after that we can send you your money.\n\n' + link
    + '\n\nWhen you share your code, please write that you earn from it, for example #ad.\n\nWe never ask for a payment OTP, a PIN or a bank password.\n\nThank you!\nSri Kanagadhara Sweets\n+91 76039 45699')
  // No key in any address any more.
  assert.ok(![money, code].some(mail => /my-code[#?]/.test(mail.text + mail.html)))
})

test('the colour message is the design: the same page and amount, no emojis, and nothing typed runs as HTML', async () => {
  const { codeMail, moneyMail } = await messages()
  const code = codeMail({ name: '<b"&Ravi', email: 'ravi@gmail.com', code: 'ABCDEFGHIJ0123456789', percentOff: 10, percent: 5, origin })
  assert.ok(code.html.includes('Hello &#60;b&#34;&#38;Ravi,') && !code.html.includes('<b"'), 'the name is text')
  // Twenty letters stay inside the card on the smallest phone: the smallest size. A very long name breaks instead of pushing out.
  assert.match(code.html, /font-size:16px;[^"]*letter-spacing:0px">ABCDEFGHIJ0123456789</)
  assert.match(code.html, /<h1 style="[^"]*word-break:break-word/)
  for (const words of ['Your code<br>is ready', 'href="' + link + '"', '10% off', '>5%<', 'A unit of SHAKSHA GROUP LLP.', '+91 76039 45699', 'for example #ad', 'We never ask for a payment OTP, a PIN or a bank password.']) assert.ok(code.html.includes(words), words)
  const money = moneyMail({ ...hari, code: 'HARI10', amountPaise: 54000, paidAt: pending.paidAt, origin })
  for (const words of ['Payment<br>sent', 'href="' + link + '"', '>₹540<', 'on 29 December 2026', 'Yes, I got the money', 'We never ask for a payment OTP, a PIN or a bank password.']) assert.ok(money.html.includes(words), words)
  // One picture, the logo, from the picture host (ours answers same-origin, which hides it in a mail). A still one.
  for (const mail of [code, money]) {
    const pictures = [...mail.html.matchAll(/src="([^"]*)"/g)].map(match => new URL(match[1]))
    assert.deepEqual(pictures.map(url => [url.protocol, url.host, url.search]), [['https:', 'res.cloudinary.com', '']])
    assert.match(pictures[0].pathname, /\/upload\/f_png,[^/]+\/v\d+\/.*sri-kanagadhara-logo/)
    assert.ok(!/\p{Extended_Pictographic}/u.test(mail.subject + mail.text + mail.html), 'no emojis (owner, 31 Dec)')
  }
})

test('one button sends the message; it says when it went, and the test shop says where it goes', async () => {
  const { LastPayout, AddressCheck, TestShop } = await codeOwnerModule()
  const box = (extra, testShop = false) => plain(renderToString(createElement(TestShop.Provider, { value: testShop },
    createElement(LastPayout, { payout: { ...pending, ...extra }, code: 'HARI10', owner: hari, storeOwner: true, csrfToken: 't' }))))
  const before = box({ messageSentAt: null })
  assert.ok(before.includes('Send to Hari Prasad’s Gmail') && !before.includes('Send again') && !before.includes('✓ Sent') && !before.includes('Test shop'), before)
  assert.match(before, /<p[^>]*role="status"[^>]*class="ks-code-sent"><\/p>/)
  const sent = box({ messageSentAt: '2027-01-02T10:40:00.000Z' })
  assert.match(sent, /class="ks-code-sent">✓ Sent, 2 January, 4:10 pm<\/p>/)
  assert.ok(sent.includes('Send again<span class="sr-only"> to Hari Prasad</span>') && !sent.includes('Send to Hari'), sent)
  assert.ok(box({}, true).includes('Test shop: the message goes to the shop Gmail.'))
  // The whole saved address stands under the button before any click, and the button reads it out: a typing mistake shows.
  for (const shown of [before, sent, box({}, true)]) {
    const line = shown.match(/<p id="([^"]+)" class="ks-code-to">Saved Gmail: <strong>([^<]+)<\/strong><\/p>/)
    assert.ok(line && line[2] === hari.email && shown.includes(`aria-describedby="${line[1]}"`), shown)
    assert.ok(shown.indexOf(line[0]) > shown.indexOf('</button>'), 'under the button')
  }
  // The code's own message has the time the list of codes gives.
  const code = html(AddressCheck, { code: 'RAVI10', percentOff: 10, storeOwner: true, csrfToken: 't',
    owner: { ...codeHolder, codeMessageSentAt: '2027-01-02T10:40:00.000Z' } })
  assert.ok(code.includes('✓ Sent, 2 January, 4:10 pm') && code.includes('Send again'), code)
  // The browser says which message, never to whom or what; nothing opens Gmail, a mail app or the clipboard with it.
  const admin = readFileSync(new URL('../src/pages/AdminCodeOwner.tsx', import.meta.url), 'utf8')
  assert.match(admin, /couponRequest<\{ sentAt: string \}>\('POST', `\/\$\{code\}\/messages`, body, csrfToken\)/)
  assert.ok(admin.includes("body={{ message: 'code' }}") && admin.includes("body={{ message: 'money', payoutId: payout.id }}"))
  assert.ok(!/mailto:|mail\.google|clipboard\.write\(|ClipboardItem|window\.open|googleapis/.test(admin))
  assert.match(readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8'), /<TestShop\.Provider value=\{operating\.checkoutMode === 'razorpay_test'\}><CouponsAdmin/)
})

test('a payment waits in one box: what it waits for, the message and the two buttons', async () => {
  const { LastPayout } = await codeOwnerModule()
  const box = (payout, owner = hari, storeOwner = true) => html(LastPayout, { payout, code: 'HARI10', owner, storeOwner })
  const waiting = box(pending)
  for (const words of ['₹7.20 sent on 29 December 2026</h4>', 'Waiting until Hari Prasad opens the page and says yes.', 'Subject: <strong>Hari, we sent you ₹7.20</strong>', 'title="Preview of the message to Hari Prasad"', 'sandbox=""', 'Send to Hari Prasad’s Gmail', 'Copy link']) assert.ok(waiting.includes(words), words + ' in ' + waiting)
  assert.ok(!waiting.includes('cid:'), 'the preview shows the pictures from our site')
  const done = box({ ...pending, verifiedAt: confirmedAt })
  assert.ok(done.includes('<strong>✓ Paid ₹7.20</strong> Confirmed by Hari Prasad, 29 December 2026') && !/<a |<button|<iframe/.test(done), done)
  const nowhere = box(pending, { ...hari, email: null })
  assert.ok(nowhere.includes('There is no Gmail for Hari Prasad. Click Change the person to add one.') && !/<a |<button|Waiting until/.test(nowhere), nowhere)
  // Another administrator sees where it stands, and sends nothing.
  const other = box(pending, hari, false)
  assert.ok(other.includes('₹7.20 sent on 29 December 2026. Hari Prasad has not confirmed it yet.') && !/<a |<button|<iframe/.test(other), other)
})

test('later, the payments list says which payment the person has not confirmed', async () => {
  const { Payouts } = await codeOwnerModule()
  const list = (extra, owner = { ...hari, lastPayout: pending }) => html(Payouts, { payouts: [{ ...pending, ...extra }], code: 'HARI10', owner, busy: false, takeBack: () => {} })
  const open = list({})
  for (const words of ['Not confirmed yet', 'Saved Gmail: <strong>' + hari.email + '</strong>', 'Send to Hari Prasad’s Gmail', 'for the payment of ₹7.20', 'Take back']) assert.ok(open.includes(words), words + ' in ' + open)
  const done = list({ verifiedAt: confirmedAt })
  assert.ok(done.includes('<strong>✓ Paid ₹7.20</strong> Confirmed by Hari Prasad, 29 December 2026') && !/<a |<button/.test(done), done)
  assert.ok(!/<a |<button/.test(list({ voidedAt: confirmedAt })))
  // Another admin's list has made-up payment numbers (lastPayout is null for them): no link to a dead page.
  // "Take back" too is the store owner's: the server refuses the others.
  assert.ok(!/<a |<button/.test(list({}, { ...hari, lastPayout: null })))
  const nowhere = list({}, { ...hari, email: null, lastPayout: pending })
  assert.ok(nowhere.includes('no Gmail for Hari') && nowhere.includes('Take back') && !nowhere.includes('<a '), nowhere)
})

// What /my-code gets for Ravi: one code, its Gmail confirmed, no payments.
const myCode = { code: 'RAVI10', percentOff: 10, percent: 5, active: true, verifiedAt: '2026-12-29T07:00:00.000Z', payouts: [] }
const sentMoney = { id: '7f6a1c2e-0000-4000-8000-000000000001', amountPaise: 54000, paidAt: '2026-12-30T06:00:00.000Z', verifiedAt: null }
const myPage = async props => {
  const { MyCodesView } = await vite.ssrLoadModule('/src/pages/MyCodePage.tsx')
  return html(MyCodesView, { error: '', busy: false, confirm: () => {}, retry: () => {}, signOut: () => {}, ...props })
}

test('/my-code shows the person’s codes and payments, with one button for each payment not confirmed', async () => {
  const asked = await myPage({ data: { name: 'Ravi', codes: [{ ...myCode, payouts: [sentMoney, { ...sentMoney, id: 'p-2', amountPaise: 720, paidAt: '2026-12-01T06:00:00.000Z', verifiedAt: '2026-12-02T06:00:00.000Z' }] }] } })
  for (const words of ['Hello Ravi</h1>', 'RAVI10', '10% off for your friends, 5% for you', 'We sent you <strong>₹540</strong>', 'on 30 December 2026. Please look in your bank account.', '✓ Your Gmail is verified.', 'Yes, I got the money', '✓ ₹7.20 received, 1 December 2026', 'Not there yet? Wait one day, or call us:', 'href="tel:+917603945699"', 'We will never ask for a bank or UPI code.', 'please write that you earn from it']) assert.ok(asked.includes(words), words + ' in ' + asked)
  assert.equal(asked.split('Yes, I got the money').length, 2, asked)
  assert.ok(!asked.includes('Nothing to do now.'), asked)
  // The whole page is personal: masked, whatever tracker runs after a reload or Back.
  assert.match(asked, /^<section[^>]* data-clarity-mask="True"/)
  const first = await myPage({ data: { name: 'Ravi', codes: [{ ...myCode, active: false }] } })
  for (const words of ['✓ Your Gmail is verified.', 'Nothing to do now.', 'This code is off now.']) assert.ok(first.includes(words), words + ' in ' + first)
  assert.ok(!first.includes('<button'), first)
  const none = await myPage({ data: { name: null, codes: [] } })
  for (const words of ['This Gmail has no code.', 'Please use the Gmail that you gave to the shop.', 'Use another Gmail', 'call us']) assert.ok(none.includes(words), words + ' in ' + none)
  assert.ok(!/Hello|₹|verified/.test(none), none)
  const unverified = await myPage({ data: { name: 'Ravi', codes: [{ ...myCode, verifiedAt: null }] } })
  assert.ok(!unverified.includes('is verified'), unverified)
  const offline = await myPage({ data: undefined, error: 'The shop’s server couldn’t be reached.' })
  assert.ok(offline.includes('Try again') && offline.includes('couldn’t be reached'), offline)
})

test('/my-code is private: no search, no referrer beyond the origin, no tracker, no welcome box', async () => {
  const { getSeoPage } = await vite.ssrLoadModule('/shared/seo.ts')
  assert.equal(getSeoPage('/my-code').indexable, false)
  assert.equal(getSeoPage('/my-code').title.includes('Not Found'), false, getSeoPage('/my-code').title)
  const routes = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).routes
  assert.ok(routes.some(route => route.dest === '/private.html' && new RegExp('^' + route.src + '$').test('/my-code')), 'vercel.json')
  const referrer = routes.filter(route => route.continue && new RegExp('^' + route.src + '$').test('/my-code') && route.headers?.['Referrer-Policy'])
  // Not "no-referrer": Google sign-in refuses a key that is limited by referrer.
  assert.equal(referrer.at(-1).headers['Referrer-Policy'], 'strict-origin-when-cross-origin')
  assert.match(readFileSync(new URL('../shared/supportTopics.ts', import.meta.url), 'utf8'), /you open one page on our website and sign in with that Gmail; the page shows your first name, your codes and the payments we noted/)
})

test('/my-code asks for the person’s own Gmail before it says anything about them', async () => {
  const { SignInFirst } = await vite.ssrLoadModule('/src/pages/MyCodePage.tsx')
  const asked = html(SignInFirst, { panel: createElement('p', null, 'PANEL') })
  for (const words of ['<h1>Please sign in with your Gmail</h1>', 'Use the Gmail that you gave to the shop. Only you can open this page.', 'PANEL', 'data-clarity-mask="True"']) assert.ok(asked.includes(words), words + ' in ' + asked)
  assert.ok(!/₹|Hello|RAVI/.test(asked), asked)
  // The page uses the customer sign-in, Google only: the e-mail and password boxes are not offered there.
  const account = readFileSync(new URL('../src/pages/FirebaseAccount.tsx', import.meta.url), 'utf8')
  assert.match(account, /emailSignInOn\(admin \|\| Boolean\(renderCustomer\),/)
  assert.match(account, /!admin && signedIn && session && renderCustomer\) \{\s*return renderCustomer\(\{ csrfToken: session\.csrfToken, signOut:/)
})

test('/my-code confirms a new Gmail once, by its own request, and money only by its button', async () => {
  const { openMyCodes, myCodesRequest } = await vite.ssrLoadModule('/src/pages/MyCodePage.tsx')
  const answers = [], calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (path, init) => { calls.push({ path, ...init }); const [status, body] = answers.shift(); return { status, ok: status === 200, json: async () => body } }
  const ok = codes => [200, { data: { name: 'Ravi', codes } }]
  const newCodes = [{ ...myCode, verifiedAt: null }, { ...myCode, code: 'RAVI20', verifiedAt: null }]
  try {
    answers.push(ok(newCodes), ok([{ ...myCode, payouts: [sentMoney] }]))
    assert.equal((await openMyCodes('token-9')).codes[0].payouts.length, 1, 'the last answer counts')
    assert.deepEqual(calls.map(call => [call.method, call.path, call.body]), [['GET', '/api/v1/receipt', undefined], ['POST', '/api/v1/receipt/verify', '{}']])
    assert.deepEqual([calls[1].headers['X-SKS-Auth'], calls[1].headers['X-CSRF-Token'], calls[1].headers['Content-Type']], ['1', 'token-9', 'application/json'])
    // Nothing new to confirm: one read, and a payment stays open until its button.
    calls.length = 0
    answers.push(ok([{ ...myCode, payouts: [sentMoney] }]), ok([myCode]))
    await openMyCodes('token-9')
    assert.equal(calls.length, 1)
    await myCodesRequest({ id: sentMoney.id }, 'token-9')
    assert.deepEqual([calls[1].path, calls[1].body], ['/api/v1/receipt/confirm', JSON.stringify({ id: sentMoney.id })])
    // A failed verify is said once, with the server's words: no second try by itself.
    calls.length = 0
    answers.push(ok(newCodes), [503, { error: { code: 'UNAVAILABLE', message: 'Please try again.' } }])
    await assert.rejects(openMyCodes('token-9'), error => error.code === 'UNAVAILABLE' && error.message === 'Please try again.')
    assert.equal(calls.length, 2)
  } finally { globalThis.fetch = real }
})

test('the /my-code page asks for no sign-in, cookie choice or gift', async () => {
  const { StoreWelcome } = await vite.ssrLoadModule('/src/components/StoreWelcome.tsx')
  const { MemoryRouter } = await import('react-router-dom')
  const box = page => renderToString(createElement(MemoryRouter, null, createElement(StoreWelcome, { page })))
  assert.equal(box('my-code'), '')
  assert.ok(box('shop-all').includes('Cookie preferences'), 'other pages still ask')
})

test('"Change the person" may empty the e-mail address, and says what that costs; a new code may not', async () => {
  const { ChangeOwner, AddOwnerCode, ownerInput, ownerFields } = await codeOwnerModule()
  const change = html(ChangeOwner, { code: 'RAVI10', owner: codeHolder, percentOff: 10, busy: false, save: () => {} })
  assert.ok(change.includes('The person signs in with Google using exactly this address. Without one you can’t send money.') && change.includes('Gmail address'), change)
  assert.ok(!html(AddOwnerCode, { csrfToken: 't', added: () => {} }).includes('Without an e-mail'))
  // Emptied, it is sent as null: the server then clears the address, its key and the person's yes.
  assert.equal(ownerInput({ ...ownerFields(codeHolder, 10), email: '' }, false).owner.email, null)
})

test('a code’s card shows the box for a new Gmail, and pays nothing before the person signed in', async () => {
  const { OwnerPanel } = await codeOwnerModule()
  const card = (change, more = {}) => html(OwnerPanel, { code: 'RAVI10', version: 1, percentOff: 10, storeOwner: true, owner: { ...codeHolder, ...change }, csrfToken: 't', changed: () => {}, ...more })
  const unverified = card({})
  for (const words of ['Check Ravi’s Gmail', 'Waiting until Ravi opens the page and signs in.', 'Subject: <strong>Ravi, your own code RAVI10 is ready</strong>', 'Send to Ravi’s Gmail', 'Copy link', '₹540 to pay. First Ravi must sign in on the page.']) assert.ok(unverified.includes(words), words + ' in ' + unverified)
  assert.ok(!unverified.includes('Send ₹') && !unverified.includes('Gmail verified') && !/e-mail/i.test(unverified.replace(/<iframe[^>]*>/g, '')), unverified)
  const saidYes = card({ emailVerifiedAt: confirmedAt }, { check: true })
  assert.ok(saidYes.includes('<strong>✓ Gmail verified</strong> 29 December 2026') && saidYes.includes('Send ₹540') && !saidYes.includes('<iframe'), saidYes)
  const later = card({ emailVerifiedAt: confirmedAt })
  // The label says how it was checked and when, never that the person is proven.
  assert.ok(later.includes('<strong>✓ Gmail verified</strong> 29 December 2026</span> · commission') && later.includes('Send ₹540') && !/Check Ravi|not verified|First Ravi/.test(later), later)
  const otherAdmin = card({}, { storeOwner: false })
  assert.ok(otherAdmin.includes('Ravi’s Gmail is not verified yet.') && !/Check Ravi|<iframe|to the page, for/.test(otherAdmin), otherAdmin)
  const nowhere = card({ email: null })
  assert.equal(nowhere.split('There is no Gmail for Ravi. Click Change the person to add one.').length, 2, nowhere)
  assert.ok(!nowhere.includes('not verified') && !nowhere.includes('Send ₹'), nowhere)
  const unpaid = card({ email: null, lastPayout: pending })
  assert.equal(unpaid.split('There is no Gmail for Ravi.').length, 2, unpaid)
})

test('the list of codes is read again while a payment or an e-mail address waits for its person', async () => {
  const { waitsForPerson } = await vite.ssrLoadModule('/src/pages/AdminCoupons.tsx')
  assert.equal(waitsForPerson(codeHolder), true)
  assert.equal(waitsForPerson({ ...codeHolder, emailVerifiedAt: confirmedAt }), false)
  assert.equal(waitsForPerson({ ...codeHolder, emailVerifiedAt: confirmedAt, lastPayout: pending }), true)
  assert.equal(waitsForPerson(null), false)
})

// A person who earns from a code must say so (the 1 January rules): in the Terms too.
test('the Terms say a person who earns from a code must say so', async () => {
  const { topics } = await vite.ssrLoadModule('/shared/supportTopics.ts')
  assert.ok(topics.terms.entries.find(([name]) => name === 'Gift codes')[1].endsWith('When you share your code, please write that you earn from it, for example #ad.'))
})

test('the welcome box offers no guest order, and the two cookie buttons look the same', () => {
  assert.ok(readFileSync(new URL('../src/pages/ProductDetailPage.tsx', import.meta.url), 'utf8').includes('(it adds a 3% online payment fee)'), 'the product page names the fee too')
  const source = readFileSync(new URL('../src/components/StoreWelcome.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes('<p>You can look around without signing in. To order, please sign in.</p>'))
  assert.ok(source.includes('<button type="button" onClick={dismiss}>Look around</button>') && !/guest/i.test(source))
  const cookies = source.slice(source.indexOf('aria-labelledby="welcome-cookies"'))
  assert.ok(cookies.includes('welcome-actions welcome-equal') && !cookies.includes('welcome-primary'), cookies)
  assert.match(readFileSync(new URL('../src/components/StoreWelcome.css', import.meta.url), 'utf8'), /\.welcome-equal > \* \{ flex: 1 1 0; \}/)
})

test('an old code with another address asks for a Gmail instead of a message', async () => {
  const { OwnerPanel, LastPayout } = await codeOwnerModule()
  const line = 'Ravi needs a Gmail address. Click Change the person to add it.'
  const old = { ...codeHolder, email: 'ravi@yahoo.com', lastPayout: null, payouts: [], months: [], toPayPaise: 0 }
  const props = { code: 'RAVI10', version: 1, percentOff: 10, storeOwner: true, csrfToken: 't', changed: () => {} }
  const card = html(OwnerPanel, { ...props, owner: old })
  assert.ok(card.split(line).length === 2 && !/<iframe|to the page, for|not verified/.test(card), card)
  const payout = { id: 'p-1', amountPaise: 54000, paidAt: '2026-12-29T07:00:00.000Z', verifiedAt: null, voidedAt: null }
  const unconfirmed = html(LastPayout, { payout, code: 'RAVI10', owner: old, storeOwner: true })
  assert.ok(unconfirmed.includes(line) && !/<iframe|to the page, for/.test(unconfirmed), unconfirmed)
  const both = html(OwnerPanel, { ...props, owner: { ...old, lastPayout: payout } })
  assert.equal(both.split(line).length, 2, both)
})

test('a flag on an order says who it is about and whether the commission counts', async () => {
  const { flagLine } = await codeOwnerModule()
  for (const flags of [['OWNER'], ['OWNER', 'SAME_ADDRESS']]) assert.equal(flagLine(flags, 'Hari'), 'No commission: this is Hari’s own order (same phone number).')
  assert.equal(flagLine(['SAME_ADDRESS'], 'Hari'), 'Please check: it goes to Hari’s own address. The commission counts.')
  assert.equal(flagLine([], 'Hari'), '')
})

test('the month’s WhatsApp text has counts and sums only, as the privacy page says', async () => {
  const { monthMessage } = await codeOwnerModule()
  const order = (number, state, sharePaise) => ({ number, day: '2026-12-02', state, sweetsPaise: 90000, sharePaise, flags: ['SAME_ADDRESS'] })
  const text = monthMessage({ code: 'RAVI10', month: '2026-12', payouts: [], orders: [order('1A2B3C4D', 'delivered', 4500), order('2A2B3C4D', 'waiting', 4500), order('3A2B3C4D', 'cancelled', 0)] }, 4500)
  assert.ok(text.includes('Orders: 2. Sweets: ₹1,800. Your commission: ₹90') && text.includes('Not delivered yet: 1, commission ₹45') && text.includes('To pay now: ₹45'), text)
  assert.ok(!/[0-9A-F]{8}|address|phone/i.test(text), text)
})

test('the hand-sent "order confirmed" message carries the order, and hides when it should not be sent', async () => {
  const { confirmedChat } = await cancelModule()
  const lines = count => Array.from({ length: count }, (_, i) => ({ name: 'Sweet ' + (i + 1), weight: '250g', quantity: 1 }))
  const order = extra => paidOrder({ totalPaise: 90000, stage: 'confirmed', sentAt: null,
    quote: { deliveryPaise: 0, slot: { startsAt: '2026-12-30' }, lines: lines(1) }, ...extra })
  const text = extra => decodeURIComponent(confirmedChat(order(extra)).split('text=')[1])
  assert.ok(confirmedChat(order()).startsWith('https://wa.me/919876543210?text='))
  assert.equal(text(), 'Hello Priya, thank you for your order at Sri Kanagadhara Sweets! Your order ABCDEF12 is confirmed. You paid ₹900. Your sweets: 1 × Sweet 1 (250g). We send them on 30 December 2026. The courier charge comes in a separate message with a payment link. Questions? Call +91 76039 45699. Thank you!')
  // Delivery paid with the order: no courier sentence. No date: no date sentence.
  const paid = text({ quote: { deliveryPaise: 7000, slot: { startsAt: '' }, lines: lines(7) } })
  assert.doesNotMatch(paid, /courier|We send them/)
  assert.match(paid, /1 × Sweet 5 \(250g\) and 2 more\./)
  assert.doesNotMatch(paid, /Sweet 6/)
  assert.doesNotMatch(text({ deliveryChargeStatus: 'PAID' }), /courier/)
  const auto = (enabled, allowed, status) => ({ whatsappMessages: { enabled, allowed: { order_confirmed: allowed }, status: { order_confirmed: status } } })
  for (const hidden of [{ contact: '' }, { stage: 'sent', sentAt: '2026-12-30T05:00:00.000Z' }, { stage: 'cancelled' },
    auto(true, true), auto(true, false, 'queued'), auto(false, false, 'sent')]) assert.equal(confirmedChat(order(hidden)), null)
  // Automatic messages off: the server still says "queued", but nothing will send it.
  assert.ok(confirmedChat(order(auto(false, false, 'queued'))))
  assert.ok(confirmedChat(order(auto(true, false, 'failed'))))
})

test('a paid order can be marked as sent once, and the hand-sent message carries only what was typed', async () => {
  const { MarkSent, sentChat, sendsItself, markSent } = await vite.ssrLoadModule('/src/pages/AdminCourierCharge.tsx')
  const order = { reference: '3f2b8c1e-1111-4222-8333-444455556666', recipient: 'Ravi Kumar', contact: '+919876543210' }
  const text = (courier, tracking) => decodeURIComponent(sentChat(order, courier, tracking).split('text=')[1])
  assert.ok(sentChat(order, null, null).startsWith('https://wa.me/919876543210?text='))
  assert.equal(text('DTDC', 'X123'), 'Hello Ravi, your Sri Kanagadhara Sweets order 3F2B8C1E is on its way. Courier: DTDC. Tracking number: X123. Questions? Call +91 76039 45699. Thank you!')
  assert.equal(text(null, null), 'Hello Ravi, your Sri Kanagadhara Sweets order 3F2B8C1E is on its way. Questions? Call +91 76039 45699. Thank you!')
  assert.equal(sentChat({ ...order, contact: '' }, 'DTDC', null), null)
  // No hand message only when messages are on and the server queued its own.
  const messages = (enabled, way) => ({ enabled, optedIn: true, allowed: {}, status: way ? { order_on_its_way: way } : {} })
  for (const way of ['queued', 'sent']) assert.equal(sendsItself(messages(true, way)), true, way)
  for (const no of [undefined, messages(true), messages(true, 'failed'), messages(false, 'queued')]) assert.equal(sendsItself(no), false)
  const realFetch = globalThis.fetch, asked = []
  const answers = (read) => async (url, options) => {
    asked.push((options?.method ?? 'GET') + ' ' + url)
    return options?.method === 'POST' ? Response.json({ data: { dispatch: { at: 'then', courier: null, tracking: null } } }) : read()
  }
  const mark = enabled => markSent({ ...order, whatsappMessages: messages(enabled) }, ' ', '', 't')
  try {
    globalThis.fetch = answers(() => Response.json({ data: { whatsappMessages: messages(true, 'queued') } }))
    assert.equal(sendsItself((await mark(true)).whatsappMessages), true)
    assert.deepEqual(asked, ['POST /api/v1/admin/orders/' + order.reference + '/dispatch', 'GET /api/v1/admin/orders/' + order.reference])
    asked.length = 0
    // Messages off: nothing is read again. A failed read leaves the hand button.
    assert.equal((await mark(false)).whatsappMessages, undefined)
    assert.equal(asked.length, 1)
    globalThis.fetch = answers(() => new Response('', { status: 503 }))
    assert.equal((await mark(true)).whatsappMessages, undefined)
    globalThis.fetch = async () => Response.json({ error: { message: 'Already sent.' } }, { status: 409 })
    await assert.rejects(mark(true), /Already sent\./)
  } finally { globalThis.fetch = realFetch }
  const { AdminWhatsAppPanel } = await vite.ssrLoadModule('/src/pages/AdminWhatsAppPanel.tsx')
  const panel = (whatsappMessages, extra) => renderToString(createElement(AdminWhatsAppPanel, { order: { ...order, whatsappMessages, ...extra }, csrfToken: 't', refresh() {} })).replaceAll('<!-- -->', '')
  assert.match(panel(messages(true, 'queued')), /On its way: going out/)
  assert.match(panel(messages(true, 'sent')), /On its way: sent ✓/)
  const failed = panel(messages(true, 'failed'), { dispatch: { at: 'then', courier: 'DTDC', tracking: null } })
  assert.match(failed, /On its way: not sent <a href="https:\/\/wa\.me\/919876543210\?text=[^"]*DTDC/)
  assert.doesNotMatch(panel(messages(true, 'failed'), { cancel: {} }), /wa\.me/)
  for (const none of [messages(true), messages(false, 'queued'), messages(false, 'failed')]) assert.doesNotMatch(panel(none), /On its way|wa\.me/)
  const show = extra => renderToString(createElement(MarkSent, { order: { ...order, ...extra }, csrfToken: 't', changed: () => {} }))
  assert.match(show({ sentAt: null, cancel: null }), />Send: order is on the way</)
  assert.equal(show({ sentAt: '2026-12-30T05:00:00.000Z' }), '')
  assert.equal(show({ sentAt: null, cancel: { at: null, reason: 'customer_asked' } }), '')
})

test('checks for this order: a sign and a word in every row, and a send button only where the server allows it', async () => {
  const { AdminOrderChecks } = await vite.ssrLoadModule('/src/pages/AdminOrderChecks.tsx')
  const mail = (name, state, extra) => ({ mail: name, to: name.startsWith('shop_') ? 'shop' : 'customer', state, at: null, reason: null, canSend: false, ...extra })
  const order = { reference: 'r', orderStatus: 'Paid', paidAt: '2027-01-02T04:35:00.000Z' }
  const draw = (extra, canAct = true) => renderToString(createElement(AdminOrderChecks, { order: { ...order, ...extra }, csrfToken: 'c', canAct, queued() {} })).replaceAll('<!-- -->', '')
  const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  const sentAt = '2027-01-02T04:36:00.000Z'
  const mails = [
    mail('order_confirmed', 'failed', { reason: 'NO_ANSWER', canSend: true }), mail('delivery_charge', 'waiting', { canSend: true }),
    mail('order_on_its_way', 'not_yet'), mail('shop_new_order', 'sent', { at: sentAt, canSend: true }),
    mail('shop_charge_paid', 'waiting', { reason: 'DAY_LIMIT', canSend: true }),
  ]
  const html = draw({ mails })
  assert.match(text(html), /Checks for this order ✓ Order payment Paid · 2 Jan, 10:05 am/)
  assert.match(text(html), /Emails to the customer ✗ Order confirmed Failed: the email service did not answer Send now … Delivery charge Going out now – Order is on the way Not yet/)
  assert.match(text(html), /Emails to the shop ✓ New order Sent · 2 Jan, 10:06 am Send again … Delivery charge paid Waiting: today’s email limit is used up Try now/)
  assert.deepEqual([...html.matchAll(/aria-label="([^"]*)"/g)].map(match => match[1]), ['Send now: Order confirmed email', 'Send again: New order email', 'Try now: Delivery charge paid email'])
  assert.equal(html.match(/class="ks-check-sign" aria-hidden="true"/g).length, 6)
  assert.match(html, /role="status" class="ks-check-said"><\/p>/)
  assert.doesNotMatch(html, /Money back/)
  // Archived, or a screen that only shows: the same rows, no button.
  assert.doesNotMatch(draw({ mails }, false), /<button/)
  // An order from before the emails: nothing was ever made, and it can be sent.
  assert.match(text(draw({ mails: [mail('order_confirmed', 'not_yet', { canSend: true })] })), /– Order confirmed Not sent Send now/)
  // A reason this page does not know: a plain sentence, never the code.
  assert.match(text(draw({ mails: [mail('order_confirmed', 'failed', { reason: 'NEW_CODE' })] })), /✗ Order confirmed Failed\. It did not go out\./)
  assert.match(text(draw({ mails: [mail('order_confirmed', 'waiting', { reason: 'NEW_CODE' })] })), /… Order confirmed Waiting\. It did not go out\./)
  // Right after a failed payment the customer still has time to pay: the server waits, and there is no button.
  const early = draw({ orderStatus: 'Awaiting payment', paidAt: null, mails: [mail('payment_failed', 'waiting', { reason: 'ANOTHER_TRY' })] })
  assert.match(text(early), /… Payment failed Waiting: it goes out 15 minutes after the failed payment/)
  assert.doesNotMatch(early, /<button/)
  // Razorpay is asked right before the payment-failed email, so no answer may be theirs. The other emails keep their words.
  assert.match(text(draw({ mails: [mail('payment_failed', 'failed', { reason: 'NO_ANSWER' }), mail('order_cancelled', 'failed', { reason: 'NO_ANSWER' })] })),
    /Payment failed Failed: Razorpay or the email service did not answer .*Order cancelled Failed: the email service did not answer/)
  // E-mails off: the payment alone.
  assert.doesNotMatch(draw({ mails: [] }), /Emails to|<button/)
  assert.equal(draw({ orderStatus: undefined }), '')
  assert.match(text(draw({ orderStatus: 'Awaiting payment', paidAt: null, paymentFailed: { at: '2027-01-02T04:35:00.000Z', reason: 'declined' } })), /✗ Order payment Failed: the bank said no · 2 Jan, 10:05 am/)
  assert.match(text(draw({ orderStatus: 'Awaiting payment', paidAt: null })), /– Order payment Not paid yet/)
  assert.match(text(draw({ orderStatus: 'Expired', paidAt: null })), /– Order payment Not paid: the time to pay is over/)
})

test('checks for this order: money back is listed only when there is some, the sweets and the delivery charge', async () => {
  const { AdminOrderChecks } = await vite.ssrLoadModule('/src/pages/AdminOrderChecks.tsx')
  const draw = extra => renderToString(createElement(AdminOrderChecks, { order: { reference: 'r', orderStatus: 'Paid', deliveryChargePaise: 20600, ...extra }, csrfToken: 'c', canAct: true, queued() {} }))
    .replaceAll('<!-- -->', '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  const refund = (state, amountPaise = 12800) => ({ id: state, amountPaise, state, createdAt: '2027-01-02T05:32:00.000Z' })
  assert.doesNotMatch(draw({}), /Money back/)
  assert.match(draw({ refunds: [refund('PROCESSED')], courierRefundedAt: '2027-01-02T05:32:00.000Z' }),
    /Money back ✓ Sweets: ₹128 Sent back · 2 Jan, 11:02 am ✓ Delivery charge: ₹206 Sent back · 2 Jan, 11:02 am/)
  assert.match(draw({ refunds: [refund('PENDING')], courierRefundDue: true }), /… Sweets: ₹128 On its way · .* … Delivery charge: ₹206 Not sent back yet/)
  assert.match(draw({ refunds: [refund('FAILED')], courierRefundDue: true, courierRefundFailed: true }),
    /✗ Sweets: ₹128 Failed: the money did not go back ✗ Delivery charge: ₹206 Failed: the money did not go back/)
  // A failed try that was sent again since is not shown; money still missing after a cancel is.
  assert.doesNotMatch(draw({ refunds: [refund('FAILED'), refund('PROCESSED')] }), /did not go back/)
  assert.match(draw({ refunds: [refund('PROCESSED', 10000), refund('FAILED', 2800)], cancel: { missingPaise: 2800 } }), /✓ Sweets: ₹100 .* ✗ Sweets: ₹28 Failed/)
})

test('checks for this order: a send posts the mail’s name alone, shows a refusal’s words, and the row then waits', async t => {
  const { sendMail, mailSent } = await vite.ssrLoadModule('/src/pages/AdminOrderChecks.tsx')
  const calls = []
  let answer = async () => new Response('{"status":"queued"}', { status: 202 })
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push([url, init.method, init.body, init.headers['X-CSRF-Token']]); return answer() })
  assert.equal(await sendMail('r', 'order_confirmed', 'c'), null)
  assert.deepEqual(calls, [['/api/v1/admin/orders/r/emails', 'POST', '{"mail":"order_confirmed"}', 'c']])
  const words = 'This email was sent 3 times today. Please call the customer.'
  answer = async () => new Response(JSON.stringify({ error: { code: 'MAIL_LIMIT', message: words } }), { status: 409 })
  assert.equal(await sendMail('r', 'order_confirmed', 'c'), words)
  answer = async () => { throw new Error('offline') }
  assert.equal(await sendMail('r', 'order_confirmed', 'c'), 'Not sent. Try again.')

  const row = { mail: 'order_confirmed', to: 'customer', state: 'failed', at: 'then', reason: 'NO_ANSWER', canSend: true }
  const other = { mail: 'shop_new_order', to: 'shop', state: 'sent', at: 'then', reason: null, canSend: true }
  const after = mailSent({ mails: [row, other], emails: { order_confirmed: 'failed' } }, 'order_confirmed')
  assert.deepEqual(after.mails, [{ ...row, state: 'waiting', at: null, reason: null, canSend: false }, other])
  assert.deepEqual(after.emails, { order_confirmed: 'queued' })
  assert.deepEqual(Object.keys(mailSent({ mails: [other] }, 'shop_new_order')), ['mails'], 'no customer e-mails made up')
})

test('the quiet refresh also runs while an e-mail waits, and never undoes a send made meanwhile', async () => {
  const { mergeCharges, waitingForCharge } = await vite.ssrLoadModule('/src/data/chargeWatch.ts')
  const mails = [{ state: 'waiting' }]
  const items = [{ reference: 'm', deliveryChargeStatus: 'PAID', deliveryLinkUrl: 'u', mails }, { reference: 'n', deliveryChargeStatus: 'PAID', mails: [{ state: 'sent' }] }]
  const started = waitingForCharge(items)
  assert.deepEqual([...started.keys()], ['m'])
  const fresh = [{ reference: 'm', deliveryChargeStatus: 'NONE', mails: [{ state: 'failed' }], emails: { order_confirmed: 'failed' } }]
  const merged = mergeCharges(items, fresh, started)
  assert.deepEqual(merged[0], { ...items[0], mails: [{ state: 'failed' }], emails: { order_confirmed: 'failed' } }, 'only the e-mails: no charge was awaited')
  // "Send now" pressed while the read was on its way: the older answer is dropped.
  const pressed = [{ ...items[0], mails: [{ state: 'waiting' }] }]
  assert.equal(mergeCharges(pressed, fresh, started)[0], pressed[0])
})

test('"Order delivered": one button on a sent order, then the box for the code, then the date; the commission waits until then', async () => {
  const { ConfirmDelivery } = await vite.ssrLoadModule('/src/pages/AdminDelivered.tsx')
  const sent = { reference: '3f2a9c1e-aaaa', stage: 'sent', sentAt: '2027-01-02T05:00:00.000Z', amountPaise: 90000, couponShare: { name: 'Ravi', code: 'RAVI10', sharePaise: 4500, flags: [] } }
  const view = extra => plain(renderToString(createElement(ConfirmDelivery, { csrfToken: 't', changed() {}, order: { ...sent, ...extra } })).replaceAll('<!-- -->', ''))
  const first = view({})
  assert.match(first, /<button type="button" class="ks-admin-primary ks-courier-next"[^>]*>Order delivered<\/button>/)
  assert.ok(first.includes('The customer gets a code by email. Type it here to confirm the delivery.') && first.includes('Ravi’s commission of ₹45 waits until the delivery is confirmed.'), first)
  assert.doesNotMatch(first, /<input|Confirm delivery/)
  // A code is out: when it went and until when it works, never the code.
  const typed = view({ deliveryCode: { sentAt: '2027-01-02T11:35:00.000Z', expiresAt: '2027-01-05T11:35:00.000Z' } })
  assert.match(typed, /role="status" class="ks-courier-success"><strong>✓ Code sent to the customer’s email<\/strong><span>2 Jan, 5:05 pm IST\. Call the customer and ask for the code\.</)
  assert.match(typed, /<label[^>]*>Code from the customer<input[^>]*inputMode="numeric"[^>]*>/)
  assert.match(typed, /<button type="submit"[^>]*disabled=""[^>]*>Confirm delivery<\/button>/, 'nothing typed yet')
  assert.ok(typed.includes('>Send a new code</button>') && typed.includes('The code works until 5 Jan, 5:05 pm.') && !typed.includes('>Order delivered</button>'), typed)
  const done = view({ stage: 'delivered', deliveredAt: '2027-01-02T11:40:00.000Z', deliveryCode: null })
  assert.ok(done.includes('<strong>✓ Delivered</strong><span>2 Jan, 5:10 pm IST. Ravi’s commission of ₹45 is now in “To pay”.</span>') && !/<button|<input/.test(done), done)
  // No person, or the person's own order: no word about a commission.
  for (const couponShare of [null, { ...sent.couponShare, sharePaise: 0 }]) assert.doesNotMatch(view({ couponShare }), /commission/)
  // Not sent yet, cancelled, or all the money back: nothing.
  for (const extra of [{ sentAt: null }, { stage: 'cancelled' }, { cancel: { at: null, reason: 'customer_asked' } }, { refunds: [{ id: 'r', amountPaise: 90000, state: 'PROCESSED', createdAt: 'x' }] }]) assert.equal(view(extra), '')
  assert.match(readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8'), /orderCharge\(order\)\}\s+\{[^\n]*<ConfirmDelivery order=\{order\}/, 'right under the delivery charge')
})

test('steps of this order: one line with the step to do now and one sentence for what comes next, in every state', async () => {
  const { AdminOrderSteps } = await vite.ssrLoadModule('/src/pages/AdminOrderChecks.tsx')
  const order = { reference: 'r', orderStatus: 'Paid', amountPaise: 16000, deliveryChargeStatus: 'NONE', quote: { deliveryPaise: 0 } }
  const draw = extra => renderToString(createElement(AdminOrderSteps, { order: { ...order, ...extra } })).replaceAll('<!-- -->', '')
  const text = html => html.replace(/<span class="ks-step-sign" aria-hidden="true">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const said = extra => text(draw(extra))
  const unpaid = { orderStatus: 'Awaiting payment' }
  assert.equal(said(unpaid), 'Order paid Now Delivery charge paid Later On the way Later Delivered Later Next: wait for the customer to pay.')
  const failed = { ...unpaid, paymentFailed: { at: 'x', reason: 'declined' } }
  const mail = state => ({ mails: [{ mail: 'payment_failed', state }] })
  for (const state of ['waiting', 'sent'])
    assert.equal(said({ ...failed, ...mail(state) }), 'Order paid Failed Delivery charge paid Later On the way Later Delivered Later Next: nothing to do. The customer gets an email with “Try again”.')
  // No such email, or one that did not go: the shop calls.
  for (const extra of [{}, mail('failed')]) assert.match(said({ ...failed, ...extra }), /Order paid Failed .* Next: call the customer\.$/)
  assert.equal(said({ orderStatus: 'Expired' }), 'Order paid Time over Delivery charge paid Later On the way Later Delivered Later Nothing to do. The time to pay is over.')
  assert.equal(said({ orderStatus: 'Payment review' }), 'Order paid Being checked Delivery charge paid Later On the way Later Delivered Later Next: nothing to do yet. The shop keeps checking this payment with Razorpay.')
  assert.equal(said({}), 'Order paid Done Delivery charge paid Now On the way Later Delivered Later Next: type the courier charge and send it.')
  assert.equal(said({ deliveryChargeStatus: 'SENT' }), 'Order paid Done Delivery charge paid Now On the way Later Delivered Later Next: wait. When the customer pays, it shows here by itself.')
  assert.equal(said({ deliveryChargeStatus: 'PAID' }), 'Order paid Done Delivery charge paid Done On the way Now Delivered Later Next: give the parcel to the courier, then press “Send: order is on the way”.')
  assert.equal(said({ deliveryChargeStatus: 'PAID', sentAt: 'x' }), 'Order paid Done Delivery charge paid Done On the way Done Delivered Now Next: when the sweets have arrived, press “Order delivered”.')
  assert.equal(said({ deliveryChargeStatus: 'SENT', sentAt: 'x' }), 'Order paid Done Delivery charge paid Not paid On the way Done Delivered Now Next: when the sweets have arrived, press “Order delivered”.')
  const sent = { deliveryChargeStatus: 'PAID', sentAt: 'x' }
  assert.match(said({ ...sent, deliveryCode: { sentAt: 'x', expiresAt: 'y' } }), /Delivered Now Next: ask the customer for the code and type it below\.$/)
  assert.match(said({ ...sent, deliveredAt: 'x' }), /On the way Done Delivered Done Done\. The order is delivered\.$/)
  // Delivery paid with the sweets: one step less.
  assert.equal(said({ quote: { deliveryPaise: 4000 } }), 'Order paid Done On the way Now Delivered Later Next: give the parcel to the courier, then press “Send: order is on the way”.')
  // One step is marked for a screen reader, the signs are hidden, and the sentence is read when it changes.
  const html = draw({})
  assert.match(html, /<ol aria-label="Steps of this order">/)
  assert.equal(html.match(/aria-current="step"/g).length, 1)
  assert.match(html, /<li class="ks-step" data-state="now" aria-current="step"><span class="ks-step-sign" aria-hidden="true">2<\/span>/)
  assert.match(html, /aria-live="polite"><strong>Next:<\/strong>/)
  // Nothing for a cancelled order, or one whose money all went back.
  assert.equal(draw({ stage: 'cancelled' }), '')
  assert.equal(draw({ cancel: { at: null } }), '')
  assert.equal(draw({ refunds: [{ id: 'a', amountPaise: 16000, state: 'PROCESSED' }] }), '')
  assert.notEqual(draw({ refunds: [{ id: 'a', amountPaise: 16000, state: 'FAILED' }] }), '')
  assert.equal(draw({ orderStatus: undefined }), '')
  assert.equal(draw({ orderStatus: 'Awaiting payment', stage: 'awaiting_quote' }), '')
  assert.match(readFileSync(new URL('../src/pages/AdminPage.tsx', import.meta.url), 'utf8'), /part="status" \/>\s+\{[^\n]*<AdminOrderSteps order=\{order\} \/>\}\s+\{[^\n]*orderCharge\(order\)\}/, 'under the status, before the delivery charge')
})

test('the quiet refresh turns an unpaid order to paid, so the step line moves by itself', async () => {
  const { mergeCharges, waitingForCharge } = await vite.ssrLoadModule('/src/data/chargeWatch.ts')
  const items = [{ reference: 'w', orderStatus: 'Awaiting payment', stage: 'pending', paidAt: null, sentAt: null }, { reference: 'x', orderStatus: 'Expired' },
    { reference: 'z', orderStatus: 'Paid', stage: 'confirmed' }]
  const started = waitingForCharge(items)
  assert.deepEqual([...started.keys()], ['w'])
  const answer = { reference: 'w', orderStatus: 'Paid', stage: 'confirmed', paidAt: 'then', paymentFailed: null, sentAt: 'not copied', deliveryChargeStatus: 'PAID' }
  assert.deepEqual(mergeCharges(items, [answer], started)[0], { ...items[0], orderStatus: 'Paid', stage: 'confirmed', paidAt: 'then', paymentFailed: null, emails: undefined })
})

test('checks for this order: the delivery charge has its own row under the order payment, while it is paid apart', async () => {
  const { AdminOrderChecks } = await vite.ssrLoadModule('/src/pages/AdminOrderChecks.tsx')
  const order = { reference: 'r', orderStatus: 'Paid', paidAt: '2027-01-02T04:35:00.000Z', amountPaise: 16000, deliveryChargeStatus: 'NONE', deliveryChargePaise: null, quote: { deliveryPaise: 0 } }
  const text = extra => renderToString(createElement(AdminOrderChecks, { order: { ...order, ...extra }, csrfToken: 'token', canAct: true, queued() {} }))
    .replaceAll('<!-- -->', '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const rows = extra => text(extra).replace(/^Checks for this order /, '').replace(/ Money back .*$/, '')
  const paid = '✓ Order payment Paid · 2 Jan, 10:05 am'
  const sent = { deliveryChargeStatus: 'SENT', deliveryChargePaise: 4100 }
  const done = { ...sent, deliveryChargeStatus: 'PAID', deliveryPaidAt: '2027-01-02T04:43:00.000Z' }
  assert.equal(rows({}), paid + ' – Delivery charge Not sent yet')
  assert.equal(rows(sent), paid + ' … Delivery charge Not paid yet: the customer pays ₹41')
  assert.equal(rows(done), paid + ' ✓ Delivery charge Paid: ₹41 · 2 Jan, 10:13 am')
  // A charge that was paid stays told on a cancelled order; one that never was has no row.
  for (const gone of [{ stage: 'cancelled' }, { cancel: { at: null } }, { refunds: [{ id: 'a', amountPaise: 16000, state: 'PROCESSED' }] }]) {
    assert.match(rows({ ...done, ...gone }), /✓ Delivery charge Paid: ₹41/)
    for (const never of [{}, sent]) assert.doesNotMatch(text({ ...never, ...gone }), /Delivery charge (Not|Paid)/)
  }
  // Delivery part of the price, a quote not given yet, an order not paid, and a server without the charge: the order payment only.
  for (const extra of [{ quote: { deliveryPaise: 4000 } }, { stage: 'awaiting_quote' }, { deliveryChargeStatus: undefined }]) assert.equal(rows(extra), paid)
  assert.equal(rows({ orderStatus: 'Awaiting payment', paidAt: null }), '– Order payment Not paid yet')
})
