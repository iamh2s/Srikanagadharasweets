import { createHash, randomUUID } from 'node:crypto'
import { json, raw, Router, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import { Prisma, type DeliveryQuote, type PrismaClient } from '../generated/prisma/client.js'
import { receiptMatch, requestRazorpay, verifiesRazorpaySignature } from '../razorpayTest.js'
import { commerceRefundRoutes } from './commerceRefunds.js'
import { isDependencyUnavailable } from './dependencyUnavailable.js'
import { capturesNotVerified, capturesToRefund, deliveryQuoteAdminRoutes, quoteMessages } from './deliveryQuoteRoutes.js'
import { deliveryQuoteService, productStock, stockFits } from './deliveryQuoteService.js'
import { linkedPayment, paymentLinkClient, providerLink, type LinkedPayment } from './paymentLinks.js'
import { failureCode, orderStage } from './orderStage.js'

const orderId = z.string().regex(/^order_[A-Za-z0-9]{1,64}$/)
const paymentId = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/)
const input = z.strictObject({ orderId: z.uuid() })
const callback = input.extend({ razorpay_order_id: orderId, razorpay_payment_id: paymentId,
  razorpay_signature: z.string().regex(/^[a-f0-9]{64}$/i) })
const providerOrder = z.object({ id: orderId, amount: z.number().int(), currency: z.literal('INR'), receipt: z.string() })
// Razorpay takes a payment only when the bank approves it within 12 minutes (its smallest value); later money goes back by itself.
// Sent with every order because it wins over the dashboard's setting. Keep it shorter than PAY_FAILED_WAIT_MINUTES.
const captureWindow = { capture: 'automatic', capture_options: { automatic_expiry_period: 12, manual_expiry_period: 12, refund_speed: 'normal' } }
// Razorpay's payment entity. Its `created_at` (Unix seconds) judges the hold (docs/delivery-quotes-spec.md §4 rule 5).
const providerPayment = linkedPayment
// A failed payment keeps only its order and two reason fields, read through failureCode's fixed list (M1).
const failedPayment = z.object({ id: paymentId, order_id: orderId, error_code: z.unknown(), error_reason: z.unknown(),
  created_at: z.number().int().positive().optional().catch(undefined) })
// A try from before "Pay" was last pressed is not the last try (Razorpay's time has whole seconds).
const stillLastTry = (createdAt: number) => ({ OR: [{ triedAt: null }, { triedAt: { lt: new Date((createdAt + 1) * 1000) } }] })
export type CaptureEvent = { eventId: string; payloadHash: string }
// A quote order's payment: the row its link belongs to. The core fills `failed` with the CREATING rows it ended, whose
// links the caller cancels after commit (§4 rule 7).
export type CaptureTarget = { orderId: string; quoteId: string; linkId: string; failed?: string[] }
export type ReviewReason = 'MULTIPLE_CAPTURES' | 'AMOUNT_OR_CURRENCY'
export type CaptureOutcome = 'unknown' | 'duplicate' | 'conflict' | 'recorded' | 'review' | 'paid'
export type ApplyCapture = (gateway: LinkedPayment, event?: CaptureEvent, forcedReview?: ReviewReason,
  target?: CaptureTarget, actor?: string) => Promise<CaptureOutcome>
type Credentials = { keyId: string; keySecret: string; webhookSecret?: string; mode?: 'test' | 'live' }
const orderSelect = { id: true, totalPaise: true, heldUntil: true, expiresAt: true, paymentState: true, quoteState: true, payment: true,
  cancelledAt: true } as const
// What orderStage reads, for the customer cancel.
const stageInclude = { quotes: { where: { state: 'ACTIVE' } }, captures: { select: { providerPaymentId: true } },
  payment: { select: { reportedAt: true, failedAt: true, reviewReason: true } } } satisfies Prisma.CommerceOrderInclude
const firstReconcileDelay = 10 * 60_000
const reconcileInterval = 15 * 60_000
const lookback = 24 * 60 * 60_000
// Razorpay wants a 2xx within 5 s: its calls share 3 s per webhook (auditor I-e), and a 503 only comes while the
// payment (or event) is under RETRY_WINDOW old (§4 bounded 503).
const webhookBudget = 3000
const retryWindow = 30 * 60_000
const linkEvents = new Set(['payment_link.paid', 'payment_link.partially_paid', 'payment_link.expired', 'payment_link.cancelled'])
const webhookLink = providerLink.pick({ id: true, reference_id: true })

export function createCommercePaymentService(db: PrismaClient, { keyId, keySecret, mode = 'test' }: Credentials, request = fetch,
  now = Date.now) {
  // The second, independent check of environment.ts: a key of the other mode never constructs a service.
  if (!new RegExp('^rzp_' + mode + '_[A-Za-z0-9]+$').test(keyId) || !keySecret.trim() || /^\*+$/.test(keySecret.trim())) {
    throw new Error('Razorpay ' + mode + ' credentials are required.')
  }
  const provider = (path: string, body?: object) => requestRazorpay(request, keyId, keySecret, path, body)

  // The shared core (docs/delivery-quotes-spec.md §4) for every order: one transaction with the order locked. Every captured
  // payment id gets one CommerceCapture row; only the valid one changes the order.
  const applyCapture: ApplyCapture = (gateway, event, forcedReview, target, actor = 'payment-webhook') => db.$transaction(async tx => {
    const bound = target || !gateway.order_id ? null
      : await tx.commercePayment.findUnique({ where: { providerOrderId: gateway.order_id }, select: { orderId: true } })
    const id = target?.orderId ?? bound?.orderId
    if (!id) return 'unknown'
    await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${id}::uuid FOR UPDATE`
    const order = await tx.commerceOrder.findUniqueOrThrow({ where: { id },
      include: { lines: { orderBy: { variantId: 'asc' } }, offerLines: { select: { offerId: true } }, payment: true } })
    if (event) {
      const prior = await tx.commercePaymentEvent.findUnique({ where: { eventId: event.eventId } })
      if (prior) return prior.paymentId === order.id && prior.payloadHash === event.payloadHash ? 'duplicate' : 'conflict'
    }
    let payment = order.payment
    const existing = await tx.commerceCapture.findUnique({ where: { providerPaymentId: gateway.id } })
    // An UNVERIFIED row carries on to its final reason, once and audited (§12, auditor N2); other rows are final.
    async function record(reason: string) {
      if (!existing) {
        await tx.commerceCapture.create({ data: { providerPaymentId: gateway.id, orderId: order.id, amountPaise: gateway.amount,
          currency: gateway.currency, providerCreatedAt: new Date(gateway.created_at * 1000), reason } })
      } else if ((await tx.commerceCapture.updateMany({ where: { providerPaymentId: gateway.id, reason: 'UNVERIFIED' }, data: { reason } })).count) {
        await tx.adminAuditEvent.create({ data: { actor, requestId: randomUUID(), action: 'Payment capture verified',
          reference: gateway.id, detail: reason } })
      }
      // The event row's FK is the order's CommercePayment; without one, the capture row deduplicates instead.
      if (event && payment) await tx.commercePaymentEvent.createMany({ data: { ...event, paymentId: order.id }, skipDuplicates: true })
    }
    if (payment?.providerPaymentId) {
      const same = payment.providerPaymentId === gateway.id
      // R15 kept only these flags on a CAPTURED row; the capture row keeps the payment id for its refund (§4 rule 3).
      if (payment.state === 'CAPTURED' && (forcedReview === 'MULTIPLE_CAPTURES' || !same)) {
        await tx.commercePayment.update({ where: { orderId: order.id },
          data: { reviewReason: forcedReview === 'MULTIPLE_CAPTURES' ? forcedReview : 'DUPLICATE_CAPTURE' } })
      }
      await record(same ? 'APPLIED' : forcedReview === 'MULTIPLE_CAPTURES' ? forcedReview : 'DUPLICATE_CAPTURE')
      return 'duplicate'
    }
    if (existing && existing.reason !== 'UNVERIFIED') return 'duplicate'
    if (target) {
      // Locked after the order, so the PAID update below can't land on a row another path just moved.
      const [row] = await tx.$queryRaw<DeliveryQuote[]>`SELECT * FROM "DeliveryQuote" WHERE "id" = ${target.quoteId}::uuid FOR UPDATE`
      if (!row) throw new Error('The quote row is missing.')
      const open = order.paymentState === 'UNPAID' && (order.quoteState === 'AWAITING_QUOTE' || order.quoteState === 'QUOTED')
      // An EXPIRED row still counts until the order ends at heldUntil, for a payment started before expiry (auditor N1).
      if (!open || row.orderId !== order.id || !(row.state === 'ACTIVE' || row.state === 'CANCELLING'
        || (row.state === 'EXPIRED' && row.version === order.quoteVersion))) {
        await record('QUOTE_SUPERSEDED')
        return 'recorded'
      }
    }
    const verifiedAt = new Date(now())
    async function settle(state: 'CAPTURED' | 'REVIEW', reviewReason?: string) {
      const data = { state, providerPaymentId: gateway.id, verifiedAt, nextReconcileAt: null, ...(reviewReason && { reviewReason }) }
      payment = payment
        ? await tx.commercePayment.update({ where: { orderId: order.id }, data })
        : await tx.commercePayment.create({ data: { orderId: order.id, providerOrderId: gateway.order_id ?? target!.linkId, ...data } })
      await tx.commerceOrder.update({ where: { id: order.id },
        data: state === 'CAPTURED' ? { paymentState: 'PAID', paidAt: verifiedAt } : { paymentState: 'PAYMENT_REVIEW' } })
      if (target) {
        await tx.deliveryQuote.update({ where: { id: target.quoteId }, data: { state: 'PAID', leaseUntil: null } })
        const creating = await tx.deliveryQuote.findMany({ where: { orderId: order.id, state: 'CREATING' }, select: { referenceId: true } })
        await tx.deliveryQuote.updateMany({ where: { orderId: order.id, state: 'CREATING' }, data: { state: 'FAILED' } })
        target.failed = creating.map(row => row.referenceId)
      }
      await record('APPLIED')
      return state === 'CAPTURED' ? 'paid' as const : 'review' as const
    }
    if (forcedReview) return settle('REVIEW', forcedReview)
    // M2: the customer cancelled first (under this same row lock); the money waits for a refund, the order is never confirmed.
    if (order.cancelledAt) return settle('REVIEW', 'CANCELLED')
    if (gateway.amount !== order.totalPaise || gateway.currency !== 'INR') return settle('REVIEW', 'AMOUNT_OR_CURRENCY')
    if (gateway.created_at * 1000 >= order.heldUntil.getTime()) return settle('REVIEW', 'HOLD_EXPIRED')
    const ids = order.lines.map(line => line.variantId)
    if (!ids.length && !order.offerLines.length) return settle('REVIEW', 'STOCK_UNAVAILABLE')
    // Offer boxes hold no stock (R19); with no sweets there is no stock to check or take, and no empty IN () (audit O-2).
    if (!ids.length) return settle('CAPTURED')
    // Only a sweet with an amount left is checked and taken from (in grams); the others are made fresh.
    const stock = await productStock(tx, order.lines, true)
    // A released hold (heldUntil past, or ended early) reserves nothing: other open holds come first (rule 6).
    if (!await stockFits(tx, stock, verifiedAt >= order.heldUntil ? verifiedAt : null, order.id)) return settle('REVIEW', 'STOCK_UNAVAILABLE')
    for (const row of stock) {
      await tx.$executeRaw`UPDATE "Product" SET "stockLeftGrams" = "stockLeftGrams" - ${row.need} WHERE "id" = ${row.id}`
    }
    return settle('CAPTURED')
  }, { isolationLevel: 'ReadCommitted' })

  // What the signed payload proves after RETRY_WINDOW: the capture, as UNVERIFIED, for the sweep and /check (§4).
  async function recordUnverified(orderId: string, gateway: LinkedPayment) {
    if (gateway.status !== 'captured') return
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
      await tx.commerceCapture.createMany({ data: { providerPaymentId: gateway.id, orderId, amountPaise: gateway.amount,
        currency: gateway.currency, providerCreatedAt: new Date(gateway.created_at * 1000), reason: 'UNVERIFIED' }, skipDuplicates: true })
    })
  }

  async function triesOf(id: string) {
    const list = z.object({ items: z.array(providerPayment.extend({ error_code: z.unknown().optional(), error_reason: z.unknown().optional() })).max(100) }).parse(await provider('orders/' + id + '/payments'))
    return list.items.filter(item => item.order_id === id).sort((a, b) => b.created_at - a.created_at)
  }

  // No money is taken or on its way: every try failed or never got further than the bank's page.
  type Tries = Awaited<ReturnType<typeof triesOf>>
  const onlyFailed = (tries: Tries) => tries.some(item => item.status === 'failed') && tries.every(item => item.status === 'failed' || item.status === 'created')
  // The newest try failed and we don't know it yet: recorded as Razorpay's message would, when that one never came.
  const recordNewest = ([newest]: Tries) => db.commercePayment.updateMany({ where: { providerOrderId: newest.order_id, state: 'PENDING',
    AND: [{ OR: [{ failedAt: null }, { failedAt: { lt: new Date(newest.created_at * 1000) } }] }, stillLastTry(newest.created_at)] },
  data: { failedAt: new Date(now()), failureCode: failureCode(newest.error_reason, newest.error_code) } })

  // Asked right before the "payment failed" email. 'failed': Razorpay shows no money and no try after the failure, and nothing changed
  // here meanwhile. 'later': a newer try failed too, or "Pay" was pressed just now. Throws when Razorpay doesn't answer.
  async function stillFailed(id: string): Promise<'failed' | 'later' | 'no'> {
    const failure = () => db.commercePayment.findFirst({ where: { orderId: id, failedAt: { not: null }, reportedAt: null, order: { paymentState: 'UNPAID', cancelledAt: null } },
      select: { providerOrderId: true, failedAt: true } })
    const known = await failure()
    if (!known?.failedAt || !known.providerOrderId) return 'no'
    const at = known.failedAt.getTime()
    const tries = await triesOf(orderId.parse(known.providerOrderId))
    if (!onlyFailed(tries)) return 'no'
    if (tries[0].created_at * 1000 > at) {
      if (tries[0].status !== 'failed') return 'no'
      await recordNewest(tries)
      return 'later'
    }
    return (await failure())?.failedAt?.getTime() === at ? 'failed' : 'later'
  }

  async function reconcile(providerId: string) {
    const id = orderId.parse(providerId)
    const tries = await triesOf(id)
    const captures = tries.filter(item => item.status === 'captured')
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
    if (captures.length > 1) {
      // Every capture is recorded: the earliest binds the order's review row, the rest wait for refund (auditor I-a).
      for (const capture of captures) await applyCapture(capture, undefined, 'MULTIPLE_CAPTURES')
      return 'multiple'
    }
    if (captures.length === 1) return applyCapture(captures[0])
    if (onlyFailed(tries) && tries[0].status === 'failed') await recordNewest(tries)
    return 'pending'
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
  return { provider, applyCapture, recordUnverified, reconcile, reconcileDue, stillFailed }
}

export function commercePaymentRoutes(
  db: PrismaClient, customerOnly: RequestHandler, credentials: Credentials,
  request = fetch, now = Date.now, adminOnly?: RequestHandler, closing = false, emailsOn = false,
) {
  const routes = Router()
  const parser = json({ limit: '4kb', inflate: false })
  const { keyId, keySecret, webhookSecret } = credentials
  const { provider, applyCapture, recordUnverified, reconcile, stillFailed } = createCommercePaymentService(db, credentials, request, now)
  const links = paymentLinkClient(request, keyId, keySecret)
  const quotes = deliveryQuoteService(db, links, applyCapture, now, closing)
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

  // The order's own attempt only (its Razorpay order), under the order lock and deduplicated by event ID. It never changes
  // the payment state, a cancel or the hold; an order we don't know is not written.
  const recordFailure = (gateway: z.infer<typeof failedPayment>, event: CaptureEvent) => db.$transaction(async tx => {
    const row = await tx.commercePayment.findUnique({ where: { providerOrderId: gateway.order_id }, select: { orderId: true } })
    if (!row) return 'unknown'
    await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${row.orderId}::uuid FOR UPDATE`
    const prior = await tx.commercePaymentEvent.findUnique({ where: { eventId: event.eventId } })
    if (prior) return prior.paymentId === row.orderId && prior.payloadHash === event.payloadHash ? 'duplicate' : 'conflict'
    await tx.commercePayment.updateMany({ where: { orderId: row.orderId, ...(gateway.created_at ? stillLastTry(gateway.created_at) : {}) },
      data: { failedAt: new Date(now()), failureCode: failureCode(gateway.error_reason, gateway.error_code) } })
    await tx.commercePaymentEvent.create({ data: { ...event, paymentId: row.orderId } })
    return 'recorded'
  }, { isolationLevel: 'ReadCommitted' })
  // "Processing" (M4): set once, only from verified evidence of a payment on this order's own Razorpay order.
  const reported = (id: string, providerOrderId: string) => db.commercePayment.updateMany({
    where: { orderId: id, providerOrderId, reportedAt: null }, data: { reportedAt: new Date(now()) } })

  routes.post('/payments/attempts', customerOnly, parser, async (req, res) => {
    const result = input.safeParse(req.body)
    if (!result.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    const order = await owned(result.data.orderId, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    // A quote order is paid only through the link the shop sends (docs/delivery-quotes-spec.md §2).
    if (order.quoteState) return fail(res, 409, 'QUOTE_ORDER', 'This order is paid with the link the shop sends. Open it from My orders.')
    if (order.cancelledAt) return fail(res, 409, 'ORDER_CANCELLED', 'This order was cancelled.')
    if (order.payment?.providerOrderId) {
      // Pay pressed again is a new try on the same Razorpay order: the last try's failure no longer describes it (O-1).
      await db.commercePayment.updateMany({ where: { orderId: order.id }, data: { failedAt: null, failureCode: null, triedAt: new Date(now()) } })
      return res.json({ data: describe(order) })
    }
    // Closing refuses only a new attempt; one opened before it answers above, so its buyer can still pay (PG2-L2).
    if (closing) return fail(res, 503, 'CHECKOUT_CLOSED', quoteMessages.CHECKOUT_CLOSED)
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
        gateway = providerOrder.parse(await provider('orders', { amount: order.totalPaise, currency: 'INR', receipt: order.id, payment: captureWindow }))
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
      fail(res, 503, 'PAYMENT_UNCONFIRMED', 'The provider order could not be confirmed.')
    }
  })
  routes.get('/payments/attempts/:id/status', customerOnly, async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    await sendStatus(res, id.data)
  })
  // The customer's page asks once when Razorpay's window failed or was closed, so the order shows it at once in place of after the next
  // timed check. Each order at most once in 10 seconds, or 3 when Razorpay had neither money nor a failure yet. Waits 3 seconds at most: the
  // check then ends by itself.
  const nextCheckAt = new Map<string, number>()
  routes.post('/payments/check', customerOnly, parser, async (req, res) => {
    const parsed = input.safeParse(req.body)
    if (!parsed.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    const order = await owned(parsed.data.orderId, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    const at = now()
    for (const [id, next] of nextCheckAt) if (at >= next) nextCheckAt.delete(id)
    if (order.paymentState === 'UNPAID' && order.payment?.state === 'PENDING' && order.payment.providerOrderId && !nextCheckAt.has(order.id)) {
      nextCheckAt.set(order.id, at + 10_000)
      const found = await Promise.race([reconcile(order.payment.providerOrderId), new Promise<void>(done => setTimeout(done, 3_000).unref())]).catch(() => undefined)
      if (found === 'pending' && !await db.commercePayment.count({ where: { orderId: order.id, failedAt: { not: null } } })) nextCheckAt.set(order.id, at + 3_000)
    }
    await sendStatus(res, order.id)
  })
  async function sendStatus(res: Response, id: string) {
    const order = await owned(id, res.locals.customerUid)
    if (!order) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    // The stored WhatsApp choice, for the success page's line (docs/whatsapp-order-messages-spec.md).
    const { whatsappOptInAt } = await db.commerceOrder.findUniqueOrThrow({ where: { id: order.id }, select: { whatsappOptInAt: true } })
    res.json({ data: { ...describe(order), whatsappOptIn: whatsappOptInAt !== null } })
  }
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
      await reported(order.id, stored)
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
      fail(res, 503, 'PAYMENT_UNCONFIRMED', 'The payment could not be checked. Check its status again.')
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
    const kind = envelope?.event
    if (kind !== 'payment.captured' && kind !== 'payment.failed' && !linkEvents.has(kind)) return res.sendStatus(204)
    const eventId = req.get('X-Razorpay-Event-Id') ?? ''
    if (kind === 'payment.failed') {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(eventId)) return fail(res, 400, 'INVALID_INPUT', 'Invalid failure event.')
      const failed = failedPayment.safeParse(envelope.payload?.payment?.entity)
      const outcome = failed.success
        ? await recordFailure(failed.data, { eventId, payloadHash: createHash('sha256').update(req.body).digest('hex') }) : 'unknown'
      if (outcome === 'conflict') return fail(res, 409, 'EVENT_CONFLICT', 'Webhook event ID conflicts.')
      if (outcome === 'unknown') console.info(JSON.stringify({ event: 'payment_webhook_not_ours', kind }))
      return res.sendStatus(204)
    }
    const payment = providerPayment.safeParse(envelope.payload?.payment?.entity)
    const link = webhookLink.safeParse(envelope.payload?.payment_link?.entity)
    // The payment's created_at when the signed payload has a payment, else the event's (§4 bounded 503).
    const createdAt = payment.success ? payment.data.created_at : envelope.created_at
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(eventId) || !Number.isSafeInteger(createdAt) || (kind === 'payment.captured'
      ? !payment.success || payment.data.status !== 'captured' : !link.success)) {
      return fail(res, 400, 'INVALID_INPUT', 'Invalid capture event.')
    }
    const event = { eventId, payloadHash: createHash('sha256').update(req.body).digest('hex') }
    const deadline = Date.now() + webhookBudget
    // Not confirmed yet: 503 inside the window; after it, record what the signed payload proves and answer 204.
    const later = async (orderId?: string) => {
      if (now() < createdAt * 1000 + retryWindow) return fail(res, 503, 'PAYMENT_UNCONFIRMED', 'The payment is not confirmed yet.')
      if (orderId && payment.success) await recordUnverified(orderId, payment.data)
      // Nothing recorded: one line, so the owner can find the payment in the Razorpay dashboard (R16-2b).
      else console.info(JSON.stringify({ event: 'payment_webhook_unresolved', kind, paymentId: payment.success ? payment.data.id : null }))
      res.sendStatus(204)
    }
    const notOurs = () => {
      console.info(JSON.stringify({ event: 'payment_webhook_not_ours', kind }))
      res.sendStatus(204)
    }
    let orderId: string | undefined
    try {
      let outcome: string
      if (payment.success && kind === 'payment.captured') {
        const gateway = payment.data
        const known = gateway.order_id
          ? await db.commercePayment.findUnique({ where: { providerOrderId: gateway.order_id }, select: { orderId: true } }) : null
        if (known) {
          orderId = known.orderId
          await reported(known.orderId, gateway.order_id!)
          // Every order gains the re-fetch: Razorpay's own status and created_at, never the webhook body's (rule 5).
          const fetched = await links.payment(gateway.id, deadline)
          if (fetched.order_id !== gateway.order_id) throw new Error('The payment does not match its order.')
          outcome = fetched.status === 'captured' ? await applyCapture(fetched, event) : 'waiting'
        } else {
          // A Payment Link's capture reaches us through its link. Only a lookup that answers with no link of ours is "not
          // ours" (L3); a lookup that fails goes to later() through the catch below, as any unconfirmed payment (R16-2).
          const found = await links.byPayment(gateway.id, deadline)
          const row = found && await db.deliveryQuote.findUnique({ where: { referenceId: found.reference_id } })
          // A courier link (paid after the sweets) is settled on its own row, never through the order's payment.
          const courier = found && !row ? await quotes.deliveryLinkEvent(found.id, deadline) : null
          if (!found || (!row && !courier)) return notOurs()
          orderId = row?.orderId
          outcome = courier ?? await quotes.linkEvent(row!, found.id, deadline, event, found)
        }
      } else {
        const row = link.success ? await db.deliveryQuote.findUnique({ where: { referenceId: link.data.reference_id } }) : null
        const courier = link.success && !row ? await quotes.deliveryLinkEvent(link.data.id, deadline) : null
        if (!link.success || (!row && !courier)) return notOurs()
        orderId = row?.orderId
        outcome = courier ?? await quotes.linkEvent(row!, link.data.id, deadline, event)
      }
      if (outcome === 'conflict') return fail(res, 409, 'EVENT_CONFLICT', 'Webhook event ID conflicts.')
      if (outcome === 'waiting' || outcome === 'pending') return later(orderId)
      res.sendStatus(204)
    } catch (error) {
      if (isDependencyUnavailable(error)) throw error
      await later(orderId)
    }
  })
  // The buyer's own cancel (§5): allowed while the order waits for a charge or for payment.
  routes.post('/orders/:id/cancel', customerOnly, async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide an order ID.')
    const done = () => res.json({ data: { orderId: id.data, status: 'CANCELLED', stage: 'cancelled' } })
    // R1: a repeat of the customer's own cancel is a pure read, before any Razorpay call, lock or write.
    const ownCancel = async () => {
      const order = await db.commerceOrder.findFirst({ where: { id: id.data, customer: { firebaseUid: res.locals.customerUid, status: 'ACTIVE' } },
        include: stageInclude })
      return order && { order, repeat: order.cancelReason === 'customer' && orderStage(order, now()) === 'cancelled' }
    }
    const found = await ownCancel()
    if (!found) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    if (found.repeat) return done()
    if (found.order.quoteState) {
      const result = await quotes.cancelOrder(id.data, 'CUSTOMER_CANCELLED', { customerUid: res.locals.customerUid })
      // A second tap that lost the race to the first one reads the first one's cancel.
      if (result.status === 200 || (result.code === 'QUOTE_NOT_ALLOWED' && (await ownCancel())?.repeat)) return done()
      return fail(res, result.status, result.code, quoteMessages[result.code] ?? 'Order unavailable.')
    }
    // A direct order cancels only while pending, decided again under the row lock captures take (M2).
    const refusal = () => fail(res, 409, 'ORDER_NOT_CANCELLABLE', 'This order can no longer be cancelled.')
    if (orderStage(found.order, now()) !== 'pending') return refusal()
    const cancelled = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${id.data}::uuid FOR UPDATE`
      const order = await tx.commerceOrder.findUniqueOrThrow({ where: { id: id.data }, include: stageInclude })
      const stage = orderStage(order, now())
      if (order.cancelReason === 'customer' && stage === 'cancelled') return true
      if (stage !== 'pending') return false
      // Ending the hold now releases its stock to other buyers at once (just after createdAt, which the window CHECK needs).
      const at = new Date(now())
      await tx.$executeRaw`UPDATE "CommerceOrder" SET "cancelledAt" = ${at}, "cancelReason" = 'customer',
        "heldUntil" = LEAST("heldUntil", GREATEST(${at}, "createdAt" + interval '1 millisecond')) WHERE "id" = ${id.data}::uuid`
      return true
    }, { isolationLevel: 'ReadCommitted' })
    return cancelled ? done() : refusal()
  })
  if (adminOnly) {
    routes.use('/admin/refunds', commerceRefundRoutes(db, adminOnly, keyId, keySecret, request, now, credentials.mode,
      async (orderId, res) => {
        const actor = { uid: String(res.locals.adminUid), requestId: String(res.locals.requestId) }
        await quotes.closeCourierLink(orderId, actor)
        await quotes.refundCourier(orderId, actor)
      }))
    routes.get('/admin/payment-review', adminOnly, async (_req, res) => {
      const queue = await db.commercePayment.findMany({
        where: { OR: [{ state: { in: ['CREATING', 'PENDING', 'REVIEW'] } }, { reviewReason: { not: null } }] },
        orderBy: [{ createdAt: 'desc' }, { orderId: 'desc' }], take: 100,
        select: { orderId: true, state: true, reviewReason: true, providerOrderId: true, createdAt: true, reconcileChecks: true,
          order: { select: { paymentState: true, totalPaise: true, heldUntil: true } } },
      })
      const [refunds, unverified] = await Promise.all([capturesToRefund(db), capturesNotVerified(db)])
      res.json({ data: queue, toRefund: refunds.items, notVerified: unverified.items,
        counts: { toRefund: refunds.total, notVerified: unverified.total } })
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
        fail(res, 503, 'PAYMENT_UNCONFIRMED', 'The provider status could not be confirmed.')
      }
    })
    routes.use('/admin', deliveryQuoteAdminRoutes(db, quotes, adminOnly, now, emailsOn))
  }
  const parseError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid payment request body.')
    else next(error)
  }
  routes.use(parseError)
  // The quote sweep shares this service; index.ts runs it where these routes mount (docs/delivery-quotes-spec.md §13).
  // askCharges is for the admin's order list.
  return Object.assign(routes, { sweep: quotes.sweep, askCharges: quotes.askCharges, stillFailed })
}
