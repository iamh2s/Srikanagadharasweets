import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_QUOTES_PER_ORDER, orderTotalPaise, quoteInput, quoteIntentHash, sendPlan } from './dist/server/deliveryQuotes.js'
import { trustedShortUrl } from './dist/server/infrastructure/paymentLinks.js'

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

test('an order total is items, then delivery: the one function a checkout and a quote share', () => {
  assert.equal(orderTotalPaise(20000, 6000), 26000)
  assert.equal(orderTotalPaise(20000, 0), 20000)
})
