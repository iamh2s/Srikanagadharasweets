import assert from 'node:assert/strict'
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
  assert.match(sameDay, /<p>₹0<\/p>/, 'a free zone still says so')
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
