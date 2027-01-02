import { json, Router, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { CommerceRefund, Prisma, PrismaClient } from '../generated/prisma/client.js'
import { suggestedRefund, type CancelledBy } from '../../shared/cancelRule.js'
import type { CancelReason } from '../../shared/orderStages.js'
import { receiptMatch, requestRazorpay } from '../razorpayTest.js'
import { recordAction } from './adminCatalog.js'
import { productStock } from './deliveryQuoteService.js'
import { isDependencyUnavailable } from './dependencyUnavailable.js'
import { rupees } from './whatsapp.js'

const identifier = z.uuid()
const requestBody = z.strictObject({
  orderId: identifier,
  amountPaise: z.number().int().min(0).max(2_147_483_647),
  reason: z.enum(['CUSTOMER_REQUEST', 'DUPLICATE_CHARGE', 'ORDER_ISSUE', 'OTHER']),
  // An extra capture to refund on its own (docs/delivery-quotes-spec.md §4, §12); absent, R15's refund of the order's payment.
  providerPaymentId: z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/).optional(),
  // Also cancels the paid order (docs/cancel-and-code-owners-spec.md): who asked for it. Only then may nothing go back.
  cancel: z.enum(['customer', 'shop']).optional(),
}).refine(input => input.cancel ? !input.providerPaymentId : input.amountPaise > 0)
const cancelReasons = { customer: 'customer_asked', shop: 'not_deliverable' } as const satisfies Record<string, CancelReason>
type LockedOrder = { paymentState: string, totalPaise: number, deliveryPaise: number, cancelledAt: Date | null, cancelReason: string | null, dispatchedAt: Date | null }
const refundResult = z.object({
  id: z.string().regex(/^rfnd_[A-Za-z0-9]{1,64}$/),
  payment_id: z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/),
  amount: z.number().int().positive(), currency: z.literal('INR'),
  receipt: z.string(), status: z.enum(['pending', 'processed', 'failed']),
})
const open = ['UNCONFIRMED', 'PENDING'] as const
const outcome = { pending: 'PENDING', processed: 'PROCESSED', failed: 'FAILED' } as const
class RefundBusy extends Error {}
const refundData = ({ id, orderId, amountPaise, reason, state, providerRefundId, createdAt }: CommerceRefund) =>
  ({ id, orderId, amountPaise, reason, state, providerRefundId, createdAt })

export function commerceRefundRoutes(db: PrismaClient, adminOnly: RequestHandler,
  keyId: string, keySecret: string, request = fetch, now = Date.now, mode: 'test' | 'live' = 'test',
  // Runs once Razorpay was asked about a new refund of the order's own payment; it never throws (the courier link and charge).
  afterRefund: (orderId: string, res: Response) => Promise<void> = async () => {},
) {
  const routes = Router()
  if (!new RegExp('^rzp_' + mode + '_[A-Za-z0-9]+$').test(keyId) || !keySecret.trim() || /^\*+$/.test(keySecret.trim())) {
    throw new Error('Razorpay ' + mode + ' credentials are required.')
  }
  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
  routes.use(adminOnly)

  async function refresh(refund: CommerceRefund, providerPaymentId: string) {
    if (refund.state === 'PROCESSED' || refund.state === 'FAILED') return refund
    // One caller at a time talks to Razorpay about a refund. 30 s covers a lookup and a POST of up to 8 s each.
    const [claim] = await db.$queryRaw<{ until: Date }[]>`UPDATE "CommerceRefund"
      SET "checkingUntil" = now() + interval '30 seconds'
      WHERE "id" = ${refund.id}::uuid AND ("checkingUntil" IS NULL OR "checkingUntil" <= now())
      RETURNING "checkingUntil" AS until`
    if (!claim) throw new RefundBusy()
    let unsaved = false
    try {
      const current = await db.commerceRefund.findUniqueOrThrow({ where: { id: refund.id } })
      if (current.state === 'PROCESSED' || current.state === 'FAILED') return current
      let gateway
      if (current.providerRefundId) {
        gateway = refundResult.parse(await requestRazorpay(request, keyId, keySecret, 'refunds/' + current.providerRefundId))
      } else {
        // An earlier POST may have reached Razorpay before its reply was lost, so look for our receipt first.
        // shortcut: reads the payment's latest 100 refunds; a payment with more refunds needs skip paging.
        const listed = z.object({ items: z.array(z.unknown()) }).parse(await requestRazorpay(request, keyId, keySecret,
          'payments/' + providerPaymentId + '/refunds?count=100')).items
        gateway = receiptMatch(listed, current.id, item => refundResult.parse(item))
        if (!gateway) {
          if (now() - current.createdAt.getTime() >= 24 * 60 * 60_000) return current
          unsaved = true
          gateway = refundResult.parse(await requestRazorpay(request, keyId, keySecret, 'payments/' + providerPaymentId + '/refund',
            { amount: current.amountPaise, receipt: current.id }, { 'X-Refund-Idempotency': current.id }))
        }
      }
      if (gateway.payment_id !== providerPaymentId || gateway.amount !== current.amountPaise ||
        gateway.receipt !== current.id || (current.providerRefundId && current.providerRefundId !== gateway.id)) {
        throw new Error('Refund response does not match the saved request.')
      }
      await db.commerceRefund.updateMany({
        where: { id: current.id, state: { in: [...open] },
          OR: [{ providerRefundId: null }, { providerRefundId: gateway.id }] },
        data: { providerRefundId: gateway.id, state: outcome[gateway.status] },
      })
      unsaved = false
      return await db.commerceRefund.findUniqueOrThrow({ where: { id: current.id } })
    } finally {
      // A POST whose outcome is not saved keeps the lease until it runs out: Razorpay may list the refund late, and the
      // next caller looks it up first (audit RL-2). Otherwise release only our own lease; if that fails, it runs out.
      if (!unsaved) {
        await db.$executeRaw`UPDATE "CommerceRefund" SET "checkingUntil" = NULL
          WHERE "id" = ${refund.id}::uuid AND "checkingUntil" = ${claim.until}`.catch(() => undefined)
      }
    }
  }

  // In the refund's own transaction, with the order row locked. refundPaise is everything that goes back in total.
  async function cancelPaid(tx: Prisma.TransactionClient, res: Response, orderId: string, order: LockedOrder,
    by: CancelledBy, refundPaise: number, at: Date) {
    await tx.commerceOrder.update({ where: { id: orderId }, data: { cancelledAt: at, cancelReason: cancelReasons[by], cancelRefundPaise: refundPaise } })
    if (!order.dispatchedAt) {
      // shortcut: a sweet whose amount was typed in after this order gets the grams too; the admin can correct the amount.
      const lines = await tx.commerceOrderLine.findMany({ where: { orderId }, select: { variantId: true, weightGrams: true, quantity: true } })
      for (const row of await productStock(tx, lines, true)) {
        await tx.product.update({ where: { id: row.id }, data: { stockLeftGrams: { increment: row.need } } })
      }
    }
    // The admin may choose another amount than the owner's rule; the audit row then names both.
    const rule = suggestedRefund({ paidPaise: order.totalPaise, deliveryPaise: order.deliveryPaise, refundedPaise: 0, by }).refundPaise
    await recordAction(tx, res, 'Order cancelled', orderId,
      `sent back ₹${rupees(refundPaise)} of ₹${rupees(order.totalPaise)}${refundPaise === rule ? '' : `; rule ₹${rupees(rule)}`}`)
  }

  routes.get('/', async (_req, res) => {
    const rows = await db.commercePayment.findMany({
      where: { state: 'CAPTURED' }, orderBy: [{ verifiedAt: 'desc' }, { orderId: 'desc' }], take: 30,
      // Refunds of extra captures (providerPaymentId set) belong to those payments, not to the order's own (R16).
      select: { orderId: true, order: { select: { totalPaise: true,
        refunds: { where: { providerPaymentId: null }, orderBy: { createdAt: 'desc' }, take: 20 } } } },
    })
    const sums = await db.commerceRefund.groupBy({
      by: ['orderId'], where: { orderId: { in: rows.map(row => row.orderId) }, providerPaymentId: null, state: { not: 'FAILED' } },
      _sum: { amountPaise: true },
    })
    res.json({ data: rows.map(row => ({
      orderId: row.orderId, capturedPaise: row.order.totalPaise,
      remainingPaise: row.order.totalPaise - (sums.find(sum => sum.orderId === row.orderId)?._sum.amountPaise ?? 0),
      refunds: row.order.refunds.map(refundData),
    })) })
  })

  routes.post('/', json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = requestBody.safeParse(req.body)
    const key = identifier.safeParse(req.get('Idempotency-Key'))
    const actor = res.locals.adminUid
    if (!input.success || !key.success || typeof actor !== 'string' || !actor) {
      return fail(res, 400, 'INVALID_INPUT', 'Provide a valid order, refund amount, reason and request key.')
    }
    const { orderId, amountPaise, reason, cancel } = input.data
    const capturePaymentId = input.data.providerPaymentId ?? null
    const at = new Date(now())
    const result = await db.$transaction(async tx => {
      // The order first, then its payment: the order captures use, and the refund row's foreign key needs the order too.
      const [order] = await tx.$queryRaw<LockedOrder[]>`SELECT "paymentState"::text AS "paymentState", "totalPaise", "deliveryPaise", "cancelledAt",
        "cancelReason", "dispatchedAt" FROM "CommerceOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
      if (!order) return { error: 'PAYMENT_UNAVAILABLE' } as const
      if (cancel && order.paymentState !== 'PAID') return { error: 'NOT_PAID' } as const
      let providerId: string
      let limitPaise: number
      if (capturePaymentId) {
        // Never APPLIED (the order's own payment, refunded as in R15) and never UNVERIFIED (not checked yet).
        const [capture] = await tx.$queryRaw<{ orderId: string; reason: string; amountPaise: number }[]>`
          SELECT "orderId", "reason", "amountPaise" FROM "CommerceCapture" WHERE "providerPaymentId" = ${capturePaymentId} FOR UPDATE`
        if (!capture || capture.orderId !== orderId || capture.reason === 'APPLIED' || capture.reason === 'UNVERIFIED') {
          return { error: 'PAYMENT_UNAVAILABLE' } as const
        }
        providerId = capturePaymentId
        limitPaise = capture.amountPaise
      } else {
        await tx.$queryRaw`SELECT "orderId" FROM "CommercePayment" WHERE "orderId" = ${orderId}::uuid FOR UPDATE`
        const payment = await tx.commercePayment.findUnique({
          where: { orderId }, select: { state: true, providerPaymentId: true, order: { select: { totalPaise: true } } },
        })
        if (payment?.state !== 'CAPTURED' || !payment.providerPaymentId) return { error: 'PAYMENT_UNAVAILABLE' } as const
        providerId = payment.providerPaymentId
        limitPaise = payment.order.totalPaise
      }
      const existing = await tx.commerceRefund.findUnique({ where: { idempotencyKey: key.data } })
      // The refund a cancel made carries the cancel's own time; none means it sent nothing back.
      const cancelRefund = order.cancelledAt
        && await tx.commerceRefund.findFirst({ where: { orderId, providerPaymentId: null, createdAt: order.cancelledAt } })
      const sameCancel = !cancel || order.cancelReason === cancelReasons[cancel]
      if (existing) return existing.orderId === orderId && existing.amountPaise === amountPaise && existing.reason === reason
        && existing.providerPaymentId === capturePaymentId && sameCancel && Boolean(cancel) === (existing.id === cancelRefund?.id)
        ? { refund: existing, created: false, providerId } as const
        : { error: 'REFUND_CHANGED' } as const
      // The same cancel again, whatever the key, gets the stored answer; another amount or another side does not.
      if (cancel && order.cancelledAt) return sameCancel && amountPaise === (cancelRefund?.amountPaise ?? 0)
        ? { refund: cancelRefund, created: false, providerId } as const
        : { error: 'ALREADY_CANCELLED' } as const
      const reserved = (await tx.commerceRefund.aggregate({
        where: { orderId, providerPaymentId: capturePaymentId, state: { not: 'FAILED' } }, _sum: { amountPaise: true },
      }))._sum.amountPaise ?? 0
      if (amountPaise > limitPaise - reserved) return { error: 'REFUND_LIMIT' } as const
      if (!amountPaise) {
        await cancelPaid(tx, res, orderId, order, cancel!, reserved, at)
        return { refund: null, created: true, providerId } as const
      }
      const inserted = await tx.commerceRefund.createMany({
        data: { orderId, idempotencyKey: key.data, amountPaise, reason, requestedBy: actor, createdAt: at,
          providerPaymentId: capturePaymentId },
        skipDuplicates: true,
      })
      if (!inserted.count) return { error: 'REFUND_CHANGED' } as const
      if (cancel) await cancelPaid(tx, res, orderId, order, cancel, reserved + amountPaise, at)
      const refund = await tx.commerceRefund.findUniqueOrThrow({ where: { idempotencyKey: key.data } })
      return { refund, created: true, providerId } as const
    }, { isolationLevel: 'ReadCommitted' })
    if (result.error) {
      const messages = { PAYMENT_UNAVAILABLE: 'Only captured orders can be refunded.', REFUND_CHANGED: 'This request key is already in use.',
        REFUND_LIMIT: 'Refund exceeds the remaining refundable amount.', NOT_PAID: 'Only a paid order can be cancelled with a refund.',
        ALREADY_CANCELLED: 'This order is already cancelled.' }
      return fail(res, 409, result.error, messages[result.error])
    }
    const settle = async () => { if (result.created && !capturePaymentId) await afterRefund(orderId, res) }
    if (!result.refund) {
      await settle()
      return res.status(result.created ? 201 : 200).json({ data: null })
    }
    // A repeated cancel only reads; "Check again" is what asks Razorpay.
    if (!result.created && cancel) return res.status(result.refund.state === 'UNCONFIRMED' ? 202 : 200).json({ data: refundData(result.refund) })
    // A same-key retry of a request Razorpay never confirmed sends it again (lookup first, so never twice).
    if (!result.created && result.refund.providerRefundId) return res.json({ data: refundData(result.refund) })
    let refund = result.refund
    let status = result.created ? 201 : 200
    try {
      refund = await refresh(refund, result.providerId)
    } catch (error) {
      // A busy database answers 503, and a same-key retry is safe; anything else leaves the saved request accepted.
      if (isDependencyUnavailable(error)) throw error
      status = 202
    }
    // After the order's own refund: one that Razorpay refused doesn't send the courier charge back while the order goes on.
    await settle()
    res.status(status).json({ data: refundData(refund) })
  })

  routes.post('/:id/check', async (req, res) => {
    const id = identifier.safeParse(req.params.id)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide a refund reference.')
    const refund = await db.commerceRefund.findUnique({ where: { id: id.data } })
    const paymentId = refund && (refund.providerPaymentId ?? (await db.commercePayment.findUnique({
      where: { orderId: refund.orderId }, select: { providerPaymentId: true } }))?.providerPaymentId)
    if (!refund || !paymentId) return fail(res, 404, 'REFUND_NOT_FOUND', 'Refund unavailable.')
    try {
      res.json({ data: refundData(await refresh(refund, paymentId)) })
    } catch (error) {
      if (isDependencyUnavailable(error)) throw error
      if (error instanceof RefundBusy) fail(res, 409, 'REFUND_CHECK_IN_PROGRESS', 'This refund is being checked. Try again shortly.')
      else fail(res, 503, 'REFUND_UNCONFIRMED', 'Could not confirm the refund with Razorpay.')
    }
  })
  const bodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid refund request.')
    else next(error)
  }
  routes.use(bodyError)
  return routes
}
