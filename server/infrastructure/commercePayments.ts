import { createHash } from 'node:crypto'
import { json, raw, Router, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { receiptMatch, requestRazorpay, verifiesRazorpaySignature } from '../razorpayTest.js'
import { commerceRefundRoutes } from './commerceRefunds.js'
import { isDependencyUnavailable } from './dependencyUnavailable.js'

const orderId = z.string().regex(/^order_[A-Za-z0-9]{1,64}$/)
const paymentId = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/)
const input = z.strictObject({ orderId: z.uuid() })
const callback = input.extend({ razorpay_order_id: orderId, razorpay_payment_id: paymentId,
  razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i) })
const providerOrder = z.object({ id: orderId, amount: z.number().int(), currency: z.literal('INR'), receipt: z.string() })
const providerPayment = z.object({ id: paymentId, order_id: orderId, amount: z.number().int().positive(),
  currency: z.string().length(3), status: z.string().max(24) })
type GatewayPayment = z.infer<typeof providerPayment>
type Event = { eventId: string; payloadHash: string }
type Credentials = { keyId: string; keySecret: string; webhookSecret?: string }
const orderSelect = { id: true, totalPaise: true, heldUntil: true, expiresAt: true, paymentState: true, payment: true } as const
const firstReconcileDelay = 10 * 60_000
const reconcileInterval = 15 * 60_000
const lookback = 24 * 60 * 60_000

export function createCommercePaymentService(db: PrismaClient, { keyId, keySecret }: Credentials, request = fetch, now = Date.now) {
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId) || !keySecret.trim() || /^\*+$/.test(keySecret.trim())) {
    throw new Error('Razorpay test credentials are required.')
  }
  const provider = (path: string, body?: object) => requestRazorpay(request, keyId, keySecret, path, body)

  async function applyCapture(gateway: GatewayPayment, event?: Event, forcedReview?: 'MULTIPLE_CAPTURES') {
    return db.$transaction(async tx => {
      const payment = await tx.commercePayment.findUnique({ where: { providerOrderId: gateway.order_id }, select: { orderId: true } })
      if (!payment) return 'unknown'
      await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${payment.orderId}::uuid FOR UPDATE`
      const order = await tx.commerceOrder.findUniqueOrThrow({ where: { id: payment.orderId },
        include: { lines: { orderBy: { variantId: 'asc' } }, payment: true } })
      const current = order.payment!
      if (event) {
        const stored = await tx.commercePaymentEvent.createMany({
          data: { ...event, paymentId: order.id }, skipDuplicates: true,
        })
        if (!stored.count) {
          const prior = await tx.commercePaymentEvent.findUniqueOrThrow({ where: { eventId: event.eventId } })
          return prior.paymentId === order.id && prior.payloadHash === event.payloadHash ? 'duplicate' : 'conflict'
        }
      }
      if (current.state === 'CAPTURED' || current.state === 'REVIEW') {
        if (current.state === 'CAPTURED' && (forcedReview || current.providerPaymentId !== gateway.id)) {
          await tx.commercePayment.update({ where: { orderId: order.id }, data: { reviewReason: forcedReview ?? 'DUPLICATE_CAPTURE' } })
        }
        return 'duplicate'
      }
      const verifiedAt = new Date(now())
      async function review(reason: string) {
        await tx.commercePayment.update({ where: { orderId: order.id }, data: {
          state: 'REVIEW', providerPaymentId: gateway.id, reviewReason: reason, verifiedAt, nextReconcileAt: null,
        } })
        await tx.commerceOrder.update({ where: { id: order.id }, data: { paymentState: 'PAYMENT_REVIEW' } })
        return 'review'
      }
      if (forcedReview) return review(forcedReview)
      if (gateway.amount !== order.totalPaise || gateway.currency !== 'INR') return review('AMOUNT_OR_CURRENCY')
      if (verifiedAt >= order.heldUntil) return review('HOLD_EXPIRED')
      const ids = order.lines.map(line => line.variantId)
      if (!ids.length) return review('STOCK_UNAVAILABLE')
      const stock = await tx.$queryRaw<{ variantId: number; stock: number }[]>`
        SELECT "variantId", "stock" FROM "InventoryDay"
        WHERE "dispatchDate" = ${order.dispatchDate}::date AND "variantId" IN (${Prisma.join(ids)})
        ORDER BY "variantId" FOR UPDATE`
      // A competing reservation can take the units once the hold expires.
      const paidAt = new Date(now())
      if (paidAt >= order.heldUntil) return review('HOLD_EXPIRED')
      if (order.lines.some(line => (stock.find(row => row.variantId === line.variantId)?.stock ?? 0) < line.quantity)) {
        return review('STOCK_UNAVAILABLE')
      }
      for (const line of order.lines) {
        await tx.inventoryDay.update({
          where: { variantId_dispatchDate: { variantId: line.variantId, dispatchDate: order.dispatchDate } },
          data: { stock: { decrement: line.quantity } },
        })
      }
      await tx.commercePayment.update({ where: { orderId: order.id }, data: {
        state: 'CAPTURED', providerPaymentId: gateway.id, verifiedAt: paidAt, nextReconcileAt: null,
      } })
      await tx.commerceOrder.update({ where: { id: order.id }, data: { paymentState: 'PAID', paidAt } })
      return 'paid'
    }, { isolationLevel: 'ReadCommitted' })
  }

  async function reconcile(providerId: string) {
    const id = orderId.parse(providerId)
    const list = z.object({ items: z.array(providerPayment).max(100) }).parse(await provider('orders/' + id + '/payments'))
    const captures = list.items.filter(item => item.order_id === id && item.status === 'captured')
    if (captures.length > 1) {
      await applyCapture(captures[0], undefined, 'MULTIPLE_CAPTURES')
      return 'multiple'
    }
    return captures.length === 1 ? applyCapture(captures[0]) : 'pending'
  }

  async function reconcileDue() {
    const instant = new Date(now())
    const oldest = new Date(instant.getTime() - lookback)
    const next = new Date(instant.getTime() + reconcileInterval)
    // Claim in one statement. A crash leaves a bounded retry time.
    const claimed = await db.$queryRaw<{ providerOrderId: string }[]>`
      WITH due AS (
        SELECT "orderId" FROM "CommercePayment"
        WHERE "state" = 'PENDING' AND "providerOrderId" IS NOT NULL
          AND "nextReconcileAt" <= ${instant} AND "createdAt" > ${oldest}
        ORDER BY "nextReconcileAt", "orderId" LIMIT 10 FOR UPDATE SKIP LOCKED
      )
      UPDATE "CommercePayment" AS payment
      SET "nextReconcileAt" = ${next}, "reconcileChecks" = payment."reconcileChecks" + 1
      FROM due WHERE payment."orderId" = due."orderId"
      RETURNING payment."providerOrderId"`
    const counts = { checked: claimed.length, paid: 0, review: 0, pending: 0, unchanged: 0, failed: 0 }
    for (const row of claimed) {
      try {
        const outcome = await reconcile(row.providerOrderId)
        if (outcome === 'paid' || outcome === 'pending') counts[outcome]++
        else if (outcome === 'review' || outcome === 'multiple') counts.review++
        else counts.unchanged++
      } catch {
        counts.failed++
      }
    }
    return counts
  }
  return { provider, applyCapture, reconcile, reconcileDue }
}

export function commercePaymentRoutes(
  db: PrismaClient, customerOnly: RequestHandler, credentials: Credentials,
  request = fetch, now = Date.now, adminOnly?: RequestHandler,
) {
  const routes = Router()
  const parser = json({ limit: '4kb', inflate: false })
  const { keyId, keySecret, webhookSecret } = credentials
  const { provider, applyCapture, reconcile } = createCommercePaymentService(db, credentials, request, now)
  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
  const owned = (id: string, uid: string) => db.commerceOrder.findFirst({
    where: { id, customer: { firebaseUid: uid, status: 'ACTIVE' } }, select: orderSelect,
  })
  const describe = (order: NonNullable<Awaited<ReturnType<typeof owned>>>) => ({
    orderId: order.id, providerOrderId: order.payment?.providerOrderId ?? null, keyId,
    currency: 'INR', amountPaise: order.totalPaise, status: order.paymentState !== 'UNPAID'
      ? order.paymentState : order.expiresAt.getTime() <= now() ? 'EXPIRED'
        : order.heldUntil.getTime() <= now() ? 'HOLD_EXPIRED' : order.payment?.state ?? 'UNPAID',
  })

  routes.post('/payments/attempts', customerOnly, parser, async (req, res) => {
    const result = input.safeParse(req.body)
    if (!result.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    const order = await owned(result.data.orderId, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    if (order.payment?.providerOrderId) return res.json({ data: describe(order) })
    if (order.heldUntil.getTime() <= now()) return fail(res, 409, 'HOLD_EXPIRED', 'This stock hold has expired.')
    const fresh = (await db.commercePayment.createMany({ data: { orderId: order.id }, skipDuplicates: true })).count === 1
    // Until an order is bound, nextReconcileAt is the creation lease (the reconciler reads only PENDING rows). Only its
    // holder may create a Razorpay order, so racing attempts create at most one. Set and compared on the DB clock.
    const [claim] = await db.$queryRaw<{ until: Date }[]>`
      UPDATE "CommercePayment" SET "nextReconcileAt" = now() + interval '30 seconds'
      WHERE "orderId" = ${order.id}::uuid AND "state" = 'CREATING' AND "providerOrderId" IS NULL
        AND ("nextReconcileAt" IS NULL OR "nextReconcileAt" <= now())
      RETURNING "nextReconcileAt" AS "until"`
    let sent = false
    try {
      // A row we did not just create may already have a Razorpay order whose save was lost: find it by receipt first.
      // shortcut: the receipt filter of GET /orders is documented only; verify it on the test API once the owner's keys arrive.
      const listed = fresh && claim ? [] : z.object({ items: z.array(z.unknown()) })
        .parse(await provider('orders?receipt=' + order.id)).items
      let gateway = receiptMatch(listed, order.id, item => providerOrder.parse(item))
      if (!gateway && !claim) return fail(res, 409, 'PAYMENT_UNCONFIRMED', 'The provider order is not confirmed yet.')
      if (!gateway) {
        sent = true
        gateway = providerOrder.parse(await provider('orders', { amount: order.totalPaise, currency: 'INR', receipt: order.id }))
      }
      if (gateway.amount !== order.totalPaise || gateway.receipt !== order.id) throw new Error('Provider order mismatch.')
      await db.commercePayment.updateMany({ where: { orderId: order.id, state: 'CREATING', providerOrderId: null }, data: {
        providerOrderId: gateway.id, state: 'PENDING', nextReconcileAt: new Date(now() + firstReconcileDelay),
      } })
      const latest = await owned(order.id, res.locals.customerUid)
      if (!latest?.payment?.providerOrderId) throw new Error('Provider order not bound.')
      res.status(sent && latest.payment.providerOrderId === gateway.id ? 201 : 200).json({ data: describe(latest) })
    } catch (error) {
      // Keep the lease once a create was sent: its outcome is unknown, and the next attempt looks it up by receipt.
      if (claim && !sent) {
        await db.commercePayment.updateMany({ where: { orderId: order.id, providerOrderId: null, nextReconcileAt: claim.until },
          data: { nextReconcileAt: null } }).catch(() => undefined)
      }
      if (isDependencyUnavailable(error)) throw error
      fail(res, 502, 'PAYMENT_UNCONFIRMED', 'The provider order could not be confirmed.')
    }
  })
  routes.get('/payments/attempts/:id/status', customerOnly, async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    const order = await owned(id.data, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    // The stored WhatsApp choice, for the success page's line (docs/whatsapp-order-messages-spec.md).
    const { whatsappOptInAt } = await db.commerceOrder.findUniqueOrThrow({ where: { id: order.id }, select: { whatsappOptInAt: true } })
    res.json({ data: { ...describe(order), whatsappOptIn: whatsappOptInAt !== null } })
  })
  routes.post('/payments/verify', customerOnly, parser, async (req, res) => {
    const parsed = callback.safeParse(req.body)
    if (!parsed.success) return fail(res, 400, 'INVALID_INPUT', 'Invalid payment response.')
    const data = parsed.data
    const order = await owned(data.orderId, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    const stored = order.payment?.providerOrderId
    if (!stored || stored !== data.razorpay_order_id ||
        !verifiesRazorpaySignature(keySecret, stored + '|' + data.razorpay_payment_id, data.razorpay_signature)) {
      return fail(res, 400, 'INVALID_PAYMENT', 'Payment verification failed.')
    }
    try {
      if (order.payment?.providerPaymentId !== data.razorpay_payment_id) {
        const payment = providerPayment.parse(await provider('payments/' + data.razorpay_payment_id))
        if (payment.id !== data.razorpay_payment_id || payment.order_id !== stored) {
          return fail(res, 400, 'INVALID_PAYMENT', 'Payment verification failed.')
        }
        if (payment.status === 'captured') await applyCapture(payment)
      }
      const latest = await owned(order.id, res.locals.customerUid)
      if (!latest) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
      res.json({ data: describe(latest) })
    } catch {
      fail(res, 502, 'PAYMENT_UNCONFIRMED', 'The payment could not be checked. Check its status again.')
    }
  })
  routes.post('/webhooks/razorpay', raw({ type: 'application/json', limit: '64kb', inflate: false }), async (req, res) => {
    if (!webhookSecret) return fail(res, 404, 'WEBHOOK_UNAVAILABLE', 'Webhook unavailable.')
    if (!Buffer.isBuffer(req.body) || !verifiesRazorpaySignature(webhookSecret, req.body, req.get('X-Razorpay-Signature'))) {
      return fail(res, 400, 'INVALID_SIGNATURE', 'Invalid webhook signature.')
    }
    let envelope
    try { envelope = JSON.parse(req.body.toString('utf8')) } catch {
      return fail(res, 400, 'INVALID_INPUT', 'Invalid webhook body.')
    }
    if (envelope?.event !== 'payment.captured') return res.sendStatus(204)
    const payment = providerPayment.safeParse(envelope.payload?.payment?.entity)
    const eventId = req.get('X-Razorpay-Event-Id') ?? ''
    if (!payment.success || payment.data.status !== 'captured' || !/^[A-Za-z0-9_-]{1,100}$/.test(eventId)) {
      return fail(res, 400, 'INVALID_INPUT', 'Invalid capture event.')
    }
    const result = await applyCapture(payment.data, { eventId, payloadHash: createHash('sha256').update(req.body).digest('hex') })
    if (result === 'unknown') return fail(res, 503, 'PAYMENT_UNCONFIRMED', 'The provider order is not available yet.')
    if (result === 'conflict') return fail(res, 409, 'EVENT_CONFLICT', 'Webhook event ID conflicts.')
    res.sendStatus(204)
  })
  if (adminOnly) {
    routes.use('/admin/refunds', commerceRefundRoutes(db, adminOnly, keyId, keySecret, request, now))
    routes.get('/admin/payment-review', adminOnly, async (_req, res) => {
      const queue = await db.commercePayment.findMany({
        where: { OR: [{ state: { in: ['CREATING', 'PENDING', 'REVIEW'] } }, { reviewReason: { not: null } }] },
        orderBy: [{ createdAt: 'desc' }, { orderId: 'desc' }], take: 100,
        select: { orderId: true, state: true, reviewReason: true, providerOrderId: true, createdAt: true, reconcileChecks: true,
          order: { select: { paymentState: true, totalPaise: true, heldUntil: true } } },
      })
      res.json({ data: queue })
    })
    routes.post('/admin/payment-review/:id/reconcile', adminOnly, async (req, res) => {
      const id = z.uuid().safeParse(req.params.id)
      if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
      const payment = await db.commercePayment.findUnique({ where: { orderId: id.data }, select: { providerOrderId: true } })
      if (!payment?.providerOrderId) return fail(res, 409, 'PAYMENT_UNCONFIRMED', 'The Razorpay order ID is unavailable.')
      try {
        const outcome = await reconcile(payment.providerOrderId)
        if (outcome === 'multiple') return fail(res, 409, 'MULTIPLE_CAPTURES', 'More than one capture needs manual review.')
        res.json({ data: { outcome } })
      } catch {
        fail(res, 502, 'PAYMENT_UNCONFIRMED', 'The provider status could not be confirmed.')
      }
    })
  }
  const parseError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid payment request body.')
    else next(error)
  }
  routes.use(parseError)
  return routes
}
