import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adminStageFields, customerStageFields, failureCode, missingRefund, orderMoney, orderStage, stageWhere } from './dist/server/infrastructure/orderStage.js'
import { suggestedRefund } from './dist/shared/cancelRule.js'
import { adminStageLabels, customerStageLabels, orderStages } from './dist/shared/orderStages.js'

const minute = 60_000
const start = Date.UTC(2027, 0, 5, 4, 0)
const payGrace = 10 * minute // PAY_GRACE in server/deliveryQuotes.ts

// One order row as the reads load it: active quotes only, the payment row and the account.
function order(fields = {}) {
  return {
    paymentState: 'UNPAID', paidAt: null, dispatchedAt: null, deliveredAt: null, quoteState: null, quoteEndReason: null, cancelledAt: null, cancelReason: null,
    heldUntil: new Date(start + 15 * minute), expiresAt: new Date(start + 30 * minute),
    quotes: [], captures: [], payment: null, customer: { firebaseUid: 'fixture-customer', name: 'Fixture Person', email: 'fixture.person@example.test' },
    ...fields,
  }
}
const payment = fields => ({ reportedAt: null, failedAt: null, reviewReason: null, ...fields })
const quote = expireBy => ({ state: 'ACTIVE', expireBy: new Date(expireBy) })
const late = { providerPaymentId: 'pay_FixtureLate1', amountPaise: 37000, refunds: [] }

test('the stage list, in precedence order, has a customer and an admin label for every stage', () => {
  assert.deepEqual([...orderStages], ['delivered', 'sent', 'confirmed', 'review', 'processing', 'cancelled', 'timed_out', 'awaiting_quote', 'pending'])
  for (const stage of orderStages) assert.ok(customerStageLabels[stage] && adminStageLabels[stage], stage)
  assert.equal(customerStageLabels.confirmed, 'Order confirmed')
})

test('a direct order is pending for its 15-minute hold, then timed out', () => {
  assert.equal(orderStage(order(), start), 'pending')
  assert.equal(orderStage(order(), start + 15 * minute - 1), 'pending')
  assert.equal(orderStage(order(), start + 15 * minute), 'timed_out')
  assert.equal(orderStage(order(), start + 30 * minute), 'timed_out')
})

test('paid orders are confirmed, then sent, then delivered; payment review is review', () => {
  assert.equal(orderStage(order({ paymentState: 'PAID', paidAt: new Date(start + minute) }), start + 2 * minute), 'confirmed')
  assert.equal(orderStage(order({ paymentState: 'PAID', dispatchedAt: new Date(start + 60 * minute) }), start + 2 * 60 * minute), 'sent')
  const gone = new Date(start + 60 * minute)
  assert.equal(orderStage(order({ paymentState: 'PAID', dispatchedAt: gone, deliveredAt: gone }), start + 2 * 60 * minute), 'delivered')
  assert.equal(orderStage(order({ paymentState: 'PAYMENT_REVIEW' }), start), 'review')
})

test('a paid order an admin cancelled is cancelled, sent, delivered or not, and the customer sees when', () => {
  const cancelledAt = new Date(start + 5 * minute), gone = new Date(start + 2 * minute)
  for (const [dispatchedAt, deliveredAt] of [[null, null], [gone, null], [gone, gone]]) {
    const row = order({ paymentState: 'PAID', dispatchedAt, deliveredAt, cancelledAt, cancelReason: 'customer_asked' })
    assert.deepEqual(customerStageFields(row, start + 6 * minute), { stage: 'cancelled', lastPayment: null, afterClose: false, cancelledAt })
  }
})

test('order money: part refunds, what is kept after a cancel, and a failed refund the shop still owes', () => {
  const money = (refunds, fields) => orderMoney({ paymentState: 'PAID', totalPaise: 100_000, cancelledAt: null, cancelRefundPaise: null,
    refunds: refunds.map(([amountPaise, state]) => ({ amountPaise, state })), ...fields })
  const cancelled = { cancelledAt: new Date(start), cancelRefundPaise: 70_000 }
  assert.equal(money([]), null)
  assert.equal(money([[10_000, 'FAILED']]), null)
  assert.equal(money([], { paymentState: 'UNPAID', cancelledAt: new Date(start) }), null)
  assert.deepEqual(money([[10_000, 'PENDING']]), { paidPaise: 100_000, refundPaise: 10_000, keptPaise: null, refundState: 'on_its_way' })
  assert.deepEqual(money([[10_000, 'PROCESSED'], [60_000, 'PENDING']], cancelled), { paidPaise: 100_000, refundPaise: 70_000, keptPaise: 30_000, refundState: 'on_its_way' })
  assert.deepEqual(money([[10_000, 'PROCESSED'], [60_000, 'FAILED']], cancelled), { paidPaise: 100_000, refundPaise: 70_000, keptPaise: 30_000, refundState: 'on_its_way' })
  assert.deepEqual(money([[70_000, 'PROCESSED']], cancelled), { paidPaise: 100_000, refundPaise: 70_000, keptPaise: 30_000, refundState: 'done' })
  const missing = (...refunds) => missingRefund({ cancelRefundPaise: 70_000, refunds: refunds.map(([amountPaise, state]) => ({ amountPaise, state })) })
  assert.deepEqual([missing([10_000, 'PROCESSED'], [60_000, 'FAILED']), missing([60_000, 'FAILED'], [70_000, 'PENDING']), missing([90_000, 'PROCESSED'])], [60_000, 0, 0])
  // The shop sends more later.
  assert.equal(money([[70_000, 'PROCESSED'], [30_000, 'PROCESSED']], cancelled).keptPaise, 0)
  assert.deepEqual(money([], { ...cancelled, cancelRefundPaise: 0 }), { paidPaise: 100_000, refundPaise: 0, keptPaise: 100_000, refundState: 'done' })
})

test('quote orders: awaiting the charge, pending while a link is live, then timed out or cancelled', () => {
  const held = new Date(start + 60 * minute)
  assert.equal(orderStage(order({ quoteState: 'AWAITING_QUOTE', heldUntil: held }), start), 'awaiting_quote')
  assert.equal(orderStage(order({ quoteState: 'AWAITING_QUOTE', heldUntil: held }), held.getTime()), 'timed_out')
  const live = order({ quoteState: 'QUOTED', heldUntil: held, quotes: [quote(held.getTime() - payGrace)] })
  assert.equal(orderStage(live, start), 'pending')
  // No live link: waiting for a new charge until the link's expiry time (heldUntil less PAY_GRACE), then timed out.
  const unlinked = order({ quoteState: 'QUOTED', heldUntil: held })
  assert.equal(orderStage(unlinked, held.getTime() - payGrace - 1), 'awaiting_quote')
  assert.equal(orderStage(unlinked, held.getTime() - payGrace), 'timed_out')
  assert.equal(orderStage(order({ quoteState: 'CANCELLED', heldUntil: held }), start), 'cancelled')
  assert.equal(orderStage(order({ quoteState: 'EXPIRED', heldUntil: held }), start), 'timed_out')
})

test('precedence: a recorded payment outranks a cancel or a time-out, review outranks a cancel', () => {
  const reported = payment({ reportedAt: new Date(start + minute) })
  assert.equal(orderStage(order({ payment: reported }), start + 60 * minute), 'processing')
  assert.equal(orderStage(order({ quoteState: 'CANCELLED', payment: reported }), start), 'processing')
  assert.equal(orderStage(order({ paymentState: 'PAYMENT_REVIEW', quoteState: 'CANCELLED' }), start), 'review')
  assert.equal(orderStage(order({ quoteState: 'CANCELLED' }), start + 60 * minute), 'cancelled')
  // A failure alone is a note, never a stage.
  assert.equal(orderStage(order({ payment: payment({ failedAt: new Date(start + minute) }) }), start + 2 * minute), 'pending')
})

test('customer fields: lastPayment only while pending, afterClose only for a late capture, never the account', () => {
  const failed = order({ payment: payment({ failedAt: new Date(start + minute) }) })
  assert.deepEqual(customerStageFields(failed, start + 2 * minute), { stage: 'pending', lastPayment: 'failed', afterClose: false, cancelledAt: null })
  assert.equal(customerStageFields(failed, start + 20 * minute).lastPayment, null)
  const laterReported = order({ payment: payment({ failedAt: new Date(start + minute), reportedAt: new Date(start + 2 * minute) }) })
  assert.deepEqual(customerStageFields(laterReported, start + 3 * minute), { stage: 'processing', lastPayment: null, afterClose: false, cancelledAt: null })
  const late = order({ paymentState: 'PAYMENT_REVIEW', payment: payment({ reviewReason: 'HOLD_EXPIRED' }) })
  assert.equal(customerStageFields(late, start).afterClose, true)
  const amount = order({ paymentState: 'PAYMENT_REVIEW', payment: payment({ reviewReason: 'AMOUNT_OR_CURRENCY' }) })
  assert.equal(customerStageFields(amount, start).afterClose, false)
  assert.ok(!JSON.stringify(customerStageFields(order(), start)).includes('fixture'))
})

test('admin fields: the account, paid and sent times, and why a quote order was cancelled', () => {
  const paid = order({ paymentState: 'PAID', paidAt: new Date(start + minute), dispatchedAt: new Date(start + 90 * minute) })
  assert.deepEqual(adminStageFields(paid, start + 2 * 60 * minute), {
    stage: 'sent', lastPayment: null, account: { uid: 'fixture-customer', name: 'Fixture Person', email: 'fixture.person@example.test' },
    paidAt: paid.paidAt, sentAt: paid.dispatchedAt, deliveredAt: null, cancel: null,
  })
  const byCustomer = order({ quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED' })
  assert.deepEqual(adminStageFields(byCustomer, start).cancel, { at: null, reason: 'customer' })
  const byShop = order({ quoteState: 'CANCELLED', quoteEndReason: 'NOT_DELIVERABLE' })
  assert.deepEqual(adminStageFields(byShop, start).cancel, { at: null, reason: 'not_deliverable' })
})

test('Razorpay failure reasons map to the internal list; anything else is "other" and no text is kept', () => {
  assert.equal(failureCode('payment_cancelled', 'BAD_REQUEST_ERROR'), 'cancelled')
  assert.equal(failureCode('payment_timed_out', 'BAD_REQUEST_ERROR'), 'timed_out')
  assert.equal(failureCode('authentication_failed', 'BAD_REQUEST_ERROR'), 'authentication')
  assert.equal(failureCode('incorrect_otp', undefined), 'authentication')
  assert.equal(failureCode('card_declined', 'BAD_REQUEST_ERROR'), 'declined')
  assert.equal(failureCode('insufficient_funds', 'BAD_REQUEST_ERROR'), 'insufficient_funds')
  assert.equal(failureCode('bank_technical_error', 'GATEWAY_ERROR'), 'bank_error')
  assert.equal(failureCode('something new', 'GATEWAY_ERROR'), 'bank_error')
  for (const odd of ['Your bank said no: 4111', '', undefined, 42, { reason: 'x' }]) assert.equal(failureCode(odd, 'BAD_REQUEST_ERROR'), 'other')
})

// A small evaluator for the parts of a Prisma where clause stageWhere uses, with SQL's null rules (a comparison with
// null is never true). It checks the database filter against orderStage without a database.
// SQL three-valued logic, as Postgres runs the Prisma filter: a comparison with NULL is unknown (null), NOT unknown
// stays unknown, and a row is picked only when the whole condition is true.
const all = values => values.includes(false) ? false : values.includes(null) ? null : true
const any = values => values.includes(true) ? true : values.includes(null) ? null : false
const negate = value => value === null ? null : !value
function where3(where, row) {
  return all(Object.entries(where).map(([key, condition]) => {
    if (key === 'AND') return all(condition.map(part => where3(part, row)))
    if (key === 'OR') return any(condition.map(part => where3(part, row)))
    // Prisma: NOT [a, b] means NOT a AND NOT b.
    if (key === 'NOT') return all([condition].flat().map(part => negate(where3(part, row))))
    const value = row[key]
    // Relation filters are subqueries: a related row either matches (true) or it doesn't.
    if (key === 'payment') return value !== null && where3(condition.is, value) === true
    if (key === 'quotes' || key === 'captures') return value.some(item => where3(condition.some, item) === true)
    if (condition === null || typeof condition !== 'object' || condition instanceof Date) {
      return condition === null ? value === null : value === null ? null : String(value) === String(condition)
    }
    return all(Object.entries(condition).map(([operator, operand]) => {
      if (operator === 'not' && operand === null) return value !== null
      if (value === null) return null
      if (operator === 'not') return String(value) !== String(operand)
      if (operator === 'in') return operand.includes(value)
      if (operator === 'notIn') return !operand.includes(value)
      if (operator === 'gt') return value > operand
      if (operator === 'lte') return value <= operand
      throw new Error('Unsupported operator ' + operator)
    }))
  }))
}
const matches = (where, row) => where3(where, row) === true

test('the admin stage filter picks exactly the orders orderStage names, at every moment', () => {
  const held = new Date(start + 60 * minute)
  // Rows as stored: every quote row, not only the live ones the reads load.
  const rows = [
    order(), order({ payment: payment({ failedAt: new Date(start + minute) }) }), order({ payment: payment({ reportedAt: new Date(start + minute) }) }),
    order({ paymentState: 'PAID', paidAt: new Date(start) }), order({ paymentState: 'PAID', dispatchedAt: new Date(start) }),
    order({ paymentState: 'PAID', dispatchedAt: new Date(start), deliveredAt: new Date(start) }),
    order({ paymentState: 'PAID', dispatchedAt: new Date(start), deliveredAt: new Date(start), cancelledAt: new Date(start), cancelReason: 'customer_asked' }),
    order({ paymentState: 'PAID', cancelledAt: new Date(start), cancelReason: 'customer_asked' }),
    order({ paymentState: 'PAID', dispatchedAt: new Date(start), cancelledAt: new Date(start), cancelReason: 'not_deliverable' }),
    order({ paymentState: 'PAYMENT_REVIEW', payment: payment({ reviewReason: 'HOLD_EXPIRED' }) }),
    order({ quoteState: 'AWAITING_QUOTE', heldUntil: held, expiresAt: new Date(held.getTime() + 60 * minute) }),
    order({ quoteState: 'QUOTED', heldUntil: held, expiresAt: new Date(held.getTime() + 60 * minute), quotes: [quote(held.getTime() - payGrace)] }),
    order({ quoteState: 'QUOTED', heldUntil: held, expiresAt: new Date(held.getTime() + 60 * minute),
      quotes: [{ state: 'EXPIRED', expireBy: new Date(held.getTime() - payGrace) }] }),
    order({ quoteState: 'CANCELLED', heldUntil: held }), order({ quoteState: 'EXPIRED', heldUntil: held }),
    order({ quoteState: 'CANCELLED', payment: payment({ reportedAt: new Date(start) }) }),
    order({ cancelledAt: new Date(start + minute), cancelReason: 'customer', heldUntil: new Date(start + minute) }),
    order({ cancelledAt: new Date(start + minute), cancelReason: 'customer', heldUntil: new Date(start + minute), captures: [late] }),
    order({ quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', heldUntil: held, captures: [late],
      payment: payment({ reportedAt: new Date(start) }) }),
    order({ captures: [late] }),
    order({ quoteState: 'QUOTED', heldUntil: held, expiresAt: new Date(held.getTime() + 60 * minute), captures: [late],
      quotes: [quote(held.getTime() - payGrace)] }),
  ]
  for (const offset of [0, 14, 15, 29, 30, 44, 45, 59, 60, 120]) {
    const now = start + offset * minute
    for (const row of rows) {
      const loaded = { ...row, quotes: row.quotes.filter(item => item.state === 'ACTIVE' && item.expireBy.getTime() > now).slice(0, 1) }
      const stage = orderStage(loaded, now)
      const picked = orderStages.filter(name => matches(stageWhere(name, now), row))
      assert.deepEqual(picked, [stage], JSON.stringify({ offset, quoteState: row.quoteState, paymentState: row.paymentState }))
    }
  }
})

test('customer order reads carry the stage and nothing about the account (allowlist)', async () => {
  const { default: express } = await import('express')
  const { customerOrderRoutes } = await import('./dist/server/infrastructure/customerOrders.js')
  const uid = 'fixture-customer-uid'
  const stored = {
    ...order({ payment: { reportedAt: null, failedAt: new Date(start + minute), failureCode: 'declined', reviewReason: null,
      providerOrderId: 'order_Fixture1', providerPaymentId: null } }),
    id: '7b0c5a52-62f1-4f5e-9d38-3f5f0c7f8a11', customerId: 'c2d1f3a4-0000-4000-8000-000000000001',
    customer: { firebaseUid: uid, name: 'Fixture Person', email: 'fixture.person@example.test' },
    createdAt: new Date(start), dispatchDate: new Date('2027-01-06'), deliverySlot: 'morning', deliveryZone: null,
    deliveryAddress: { recipient: 'Fixture Person', contact: '+91 90000 00001', street: '1 Fixture Street', city: 'Chennai', pincode: '600001' },
    deliveryMinDays: null, deliveryMaxDays: null, subtotalPaise: 32000, deliveryPaise: 5000, totalPaise: 37000, discountPaise: 0,
    couponCode: null, couponPercent: null, lines: [], offerLines: [], captures: [], refunds: [], courierName: null, trackingNumber: null,
  }
  const where = []
  const prisma = { commerceOrder: { findFirst: async args => { where.push(args.where); return stored } } }
  const app = express()
  app.use((_req, res, next) => { res.locals.customerUid = uid; next() })
  app.use(customerOrderRoutes(prisma, (_req, _res, next) => next(), () => start + 2 * minute, false))
  const server = app.listen(0)
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${stored.id}`)
    assert.equal(response.status, 200)
    const { data } = await response.json()
    assert.deepEqual([data.status, data.stage, data.lastPayment, data.afterClose, data.cancelledAt], ['AWAITING_PAYMENT', 'pending', 'failed', false, null])
    // Only the signed-in customer's own order is read.
    assert.deepEqual(where[0].customer, { firebaseUid: uid, status: 'ACTIVE' })
    const text = JSON.stringify(data)
    for (const key of ['mode', 'account', 'customer', 'customerId', 'payment', 'uid', 'firebaseUid', 'email', 'failureCode']) {
      assert.ok(!(key in data), key)
    }
    for (const value of [uid, 'fixture.person@example.test', 'declined', 'order_Fixture1', stored.customerId]) assert.ok(!text.includes(value), value)
  } finally {
    server.close()
  }
})

test('with checkout off, order and payment writes are not served, whatever the client sends (M5)', async () => {
  const { randomUUID } = await import('node:crypto')
  const { createApp } = await import('./dist/server/app.js')
  const { catalogDatabase } = await import('./dist/server/catalogDatabase.js')
  const { customerOrderRoutes } = await import('./dist/server/infrastructure/customerOrders.js')
  // Any database call is recorded; none may write.
  const calls = []
  const prisma = new Proxy({}, { get: (_db, model) => new Proxy({}, { get: (_model, action) => async () => { calls.push(model + '.' + action); return null } }) })
  const catalog = catalogDatabase(':memory:')
  // As the server starts with CHECKOUT_MODE=off: orders read-only, no payment routes.
  const readOnly = customerOrderRoutes(prisma, (_req, res, next) => { res.locals.customerUid = 'fixture-customer'; next() }, Date.now, false)
  const server = createApp(undefined, catalog, false, undefined, async () => true, undefined, undefined,
    readOnly, undefined, undefined, false, undefined, undefined, false).listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const base = 'http://127.0.0.1:' + server.address().port + '/api/v1'
    const orderId = randomUUID()
    const asked = { checkoutMode: 'live', paymentsEnabled: true, mode: 'live' }
    for (const [path, body] of [
      ['/orders', { address: { recipient: 'Fixture', contact: '+919000000093', street: 'Example Street', city: 'Ambur', state: 'Tamil Nadu',
        pincode: '635802' }, date: '2027-01-06', slotId: 'morning', items: [{ sku: 'KS-1-250g', quantity: 1 }], ...asked }],
      ['/payments/attempts', { orderId, ...asked }],
      ['/payments/verify', { orderId, razorpay_order_id: 'order_Fixture1', razorpay_payment_id: 'pay_Fixture1', razorpay_signature: 'a'.repeat(64) }],
      ['/webhooks/razorpay', { event: 'payment.captured' }],
      ['/orders/' + orderId + '/cancel', asked],
    ]) {
      const response = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(), 'X-Cart-Request': '1', 'X-Checkout-Mode': 'live', 'X-Razorpay-Signature': 'a'.repeat(64) } })
      assert.equal(response.status, 404, path)
    }
    assert.deepEqual(calls.filter(call => !/\.(findFirst|findMany|findUnique)$/.test(call)), [])
  } finally {
    server.close()
    catalog.close()
  }
})

test('a customer cancel ends a direct order at once; the shop’s cancels keep their reason (S2)', () => {
  const at = new Date(start + 5 * minute)
  const cancelled = order({ cancelledAt: at, cancelReason: 'customer', heldUntil: at })
  assert.equal(orderStage(cancelled, start + 5 * minute), 'cancelled')
  assert.equal(orderStage(cancelled, start + 60 * minute), 'cancelled')
  assert.deepEqual(customerStageFields(cancelled, start + 6 * minute), { stage: 'cancelled', lastPayment: null, afterClose: false, cancelledAt: at })
  assert.deepEqual(adminStageFields(cancelled, start + 6 * minute).cancel, { at, reason: 'customer' })
  // A verified payment after the cancel outranks it, as the table says.
  assert.equal(orderStage({ ...cancelled, payment: payment({ reportedAt: new Date(start + 6 * minute) }) }, start + 7 * minute), 'processing')
  const asked = order({ quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', cancelledAt: at, cancelReason: 'customer_asked' })
  assert.deepEqual(adminStageFields(asked, start + 6 * minute).cancel, { at, reason: 'customer_asked' })
  assert.equal(customerStageFields(asked, start + 6 * minute).cancelledAt, at)
  const refused = order({ quoteState: 'CANCELLED', quoteEndReason: 'NOT_DELIVERABLE', cancelledAt: at, cancelReason: 'not_deliverable' })
  assert.deepEqual(adminStageFields(refused, start + 6 * minute).cancel, { at, reason: 'not_deliverable' })
})

test('money that arrives after an order ended reads as review, "the shop will refund it", never confirmed (Q1)', () => {
  const held = new Date(start + 60 * minute)
  const quoteCancelled = order({ quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', heldUntil: held, captures: [late] })
  assert.deepEqual(customerStageFields(quoteCancelled, start), { stage: 'review', lastPayment: null, afterClose: true, cancelledAt: null })
  const lapsed = order({ quoteState: 'EXPIRED', quoteEndReason: 'LINK_EXPIRED', heldUntil: held, captures: [late] })
  assert.equal(customerStageFields(lapsed, held.getTime()).afterClose, true)
  const directLate = order({ cancelledAt: new Date(start), cancelReason: 'customer', paymentState: 'PAYMENT_REVIEW',
    payment: payment({ reviewReason: 'CANCELLED' }) })
  assert.deepEqual([orderStage(directLate, start), customerStageFields(directLate, start).afterClose], ['review', true])
  // An extra payment on a replaced link of an order still open changes nothing: the order is still payable.
  const open = order({ quoteState: 'QUOTED', heldUntil: held, quotes: [quote(held.getTime() - payGrace)], captures: [late] })
  assert.equal(orderStage(open, start), 'pending')
})

test('R1: a repeat of the customer’s own cancel is one read: no lock, no write, no Razorpay call; a shop cancel stays refused', async () => {
  const { default: express } = await import('express')
  const { commercePaymentRoutes } = await import('./dist/server/infrastructure/commercePayments.js')
  const id = '0b5c3a1e-7d44-4b6f-9b8a-1c2d3e4f5a6b'
  let stored
  const calls = []
  let requests = 0
  const db = new Proxy({}, { get: (_db, name) => typeof name !== 'string' || name === 'then' ? undefined
    : name.startsWith('$') ? (...args) => { calls.push(name); throw new Error('no ' + name) }
    : new Proxy({}, { get: (_model, action) => async () => { calls.push(name + '.' + action); return name === 'commerceOrder' ? stored : null } }) })
  const app = express().use(commercePaymentRoutes(db, (_req, res, next) => { res.locals.customerUid = 'fixture-customer'; next() },
    { keyId: 'rzp_test_fixture', keySecret: 'fixture-key-secret', webhookSecret: 'fixture-webhook-secret' },
    async () => { requests++; return Response.json({}) }, () => start + 2 * minute))
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const cancel = async () => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/orders/${id}/cancel`, { method: 'POST' })
      return [response.status, await response.json()]
    }
    stored = { ...order({ cancelledAt: new Date(start + minute), cancelReason: 'customer', heldUntil: new Date(start + minute) }), id }
    assert.deepEqual(await cancel(), [200, { data: { orderId: id, status: 'CANCELLED', stage: 'cancelled' } }])
    assert.deepEqual([calls, requests], [['commerceOrder.findFirst'], 0])
    calls.length = 0
    stored = { ...order({ quoteState: 'CANCELLED', quoteEndReason: 'CUSTOMER_CANCELLED', cancelledAt: new Date(start + minute),
      cancelReason: 'customer_asked' }), id }
    const [status, body] = await cancel()
    assert.deepEqual([status, body.error.code], [409, 'QUOTE_NOT_ALLOWED'])
    assert.deepEqual([calls.filter(call => !call.endsWith('.findFirst')), requests], [[], 0])
  } finally {
    server.close()
  }
})

test('every order tells Razorpay to take a payment only within 12 minutes and to give later money back; a refusal is never retried without it', async () => {
  const { default: express } = await import('express')
  const { commercePaymentRoutes } = await import('./dist/server/infrastructure/commercePayments.js')
  const { PAY_FAILED_WAIT_MINUTES } = await import('./dist/server/infrastructure/customerEmail.js')
  const id = '0b5c3a1e-7d44-4b6f-9b8a-1c2d3e4f5a6b'
  const row = { id, totalPaise: 24_000, heldUntil: new Date(start + 15 * minute), expiresAt: new Date(start + 30 * minute), paymentState: 'UNPAID',
    quoteState: null, cancelledAt: null, payment: null }
  const sent = []
  let refuse = false
  let bound = null
  const db = { $queryRaw: async () => [{ until: new Date(start) }], commerceOrder: { findFirst: async () => ({ ...row, payment: bound }) },
    commercePayment: { createMany: async () => ({ count: 1 }), updateMany: async ({ data }) => { if (data.providerOrderId) bound = { ...data }; return { count: 1 } } } }
  const app = express().use(commercePaymentRoutes(db, (_req, res, next) => { res.locals.customerUid = 'fixture-customer'; next() },
    { keyId: 'rzp_test_fixture', keySecret: 'fixture-key-secret' }, async (url, init) => {
      sent.push([new URL(url).pathname, JSON.parse(init.body)])
      return refuse ? Response.json({ error: { code: 'BAD_REQUEST_ERROR', description: 'payment.capture_options is not allowed' } }, { status: 400 })
        : Response.json({ id: 'order_fixture1', entity: 'order', amount: 24_000, currency: 'INR', receipt: id, status: 'created' })
    }, () => start))
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise(resolve => server.once('listening', resolve))
    const pay = async () => { const response = await fetch(`http://127.0.0.1:${server.address().port}/payments/attempts`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: id }) }); return [response.status, await response.json()] }
    refuse = true
    const [status, body] = await pay()
    assert.deepEqual([status, body.error.code, sent.length], [503, 'PAYMENT_UNCONFIRMED', 1])
    refuse = false
    assert.equal((await pay())[0], 201)
    const payment = { capture: 'automatic', capture_options: { automatic_expiry_period: 12, manual_expiry_period: 12, refund_speed: 'normal' } }
    assert.deepEqual(sent, Array(2).fill(['/v1/orders', { amount: 24_000, currency: 'INR', receipt: id, payment }]))
    // The email about a failed payment comes only when Razorpay can no longer take that payment.
    assert.ok(payment.capture_options.automatic_expiry_period < PAY_FAILED_WAIT_MINUTES)
  } finally {
    server.close()
  }
})

test('I1: a resolved review never says "the shop will refund it": paid or sent orders with a leftover review reason have afterClose false', () => {
  for (const reviewReason of ['HOLD_EXPIRED', 'CANCELLED']) {
    for (const extra of [{}, { dispatchedAt: new Date(start + 2 * minute) }]) {
      const fields = customerStageFields(order({ paymentState: 'PAID', paidAt: new Date(start + minute), ...extra,
        payment: { reportedAt: new Date(start), failedAt: null, reviewReason }, captures: [late] }), start + 3 * minute)
      assert.deepEqual([fields.stage, fields.afterClose], [extra.dispatchedAt ? 'sent' : 'confirmed', false])
    }
  }
})

test('S3: no error message a customer can get says "test" or "demo" (codes stay as they are)', async () => {
  const { readFile } = await import('node:fs/promises')
  const files = ['razorpayTest.ts', 'delivery.ts', 'guestCart.ts', 'infrastructure/customerOrders.ts', 'infrastructure/commercePayments.ts']
  const messages = []
  for (const file of files) {
    const source = await readFile(new URL('./' + file, import.meta.url), 'utf8')
    for (const [, , message] of source.matchAll(/(?:fail|error)\(res, \d{3}, '[A-Z_]+', (['"`])((?:(?!\1).)*)\1/g)) messages.push(file + ': ' + message)
  }
  assert.ok(messages.length > 20, 'the scan finds the route messages')
  assert.deepEqual(messages.filter(line => /\b(test|demo)\b/i.test(line.split(': ').slice(1).join(': '))), [])
})

test('the suggested refund keeps 20 percent of the sweets in whole rupees, and nothing when the shop cancels', () => {
  const refund = (paidPaise, more = {}) => suggestedRefund({ paidPaise, deliveryPaise: 0, refundedPaise: 0, by: 'customer', ...more })
  assert.deepEqual(refund(100_000), { feePaise: 20_000, refundPaise: 80_000 })
  assert.deepEqual(refund(47_500), { feePaise: 9_500, refundPaise: 38_000 })
  // Less than a whole rupee of fee is left to the customer: 199.80 becomes 199.
  assert.deepEqual(refund(99_900), { feePaise: 19_900, refundPaise: 80_000 })
  assert.deepEqual(refund(100_000, { refundedPaise: 10_000 }), { feePaise: 20_000, refundPaise: 70_000 })
  assert.deepEqual(refund(100_000, { refundedPaise: 90_000 }), { feePaise: 20_000, refundPaise: 0 })
  assert.deepEqual(refund(0), { feePaise: 0, refundPaise: 0 })
  assert.deepEqual(refund(1), { feePaise: 0, refundPaise: 1 })

  // A delivery charge paid with the sweets goes back in full.
  assert.deepEqual(refund(57_000, { deliveryPaise: 7_000 }), { feePaise: 10_000, refundPaise: 47_000 })
  assert.deepEqual(refund(110_000, { deliveryPaise: 10_000 }), { feePaise: 20_000, refundPaise: 90_000 })
  assert.deepEqual(refund(107_000, { deliveryPaise: 7_000, by: 'shop' }), { feePaise: 0, refundPaise: 107_000 })
})
