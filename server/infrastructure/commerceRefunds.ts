import { json, Router, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { CommerceRefund, PrismaClient } from '../generated/prisma/client.js'
import { requestRazorpay } from '../razorpayTest.js'

const identifier = z.uuid()
const requestBody = z.strictObject({
  orderId: identifier,
  amountPaise: z.number().int().min(1).max(2_147_483_647),
  reason: z.enum(['CUSTOMER_REQUEST', 'DUPLICATE_CHARGE', 'ORDER_ISSUE', 'OTHER']),
})
const refundResult = z.object({
  id: z.string().regex(/^rfnd_[A-Za-z0-9]{1,64}$/),
  payment_id: z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/),
  amount: z.number().int().positive(), currency: z.literal('INR'),
  receipt: z.string(), status: z.enum(['pending', 'processed', 'failed']),
})
const open = ['UNCONFIRMED', 'PENDING'] as const
const outcome = { pending: 'PENDING', processed: 'PROCESSED', failed: 'FAILED' } as const
const refundData = ({ id, orderId, amountPaise, reason, state, providerRefundId, createdAt }: CommerceRefund) =>
  ({ id, orderId, amountPaise, reason, state, providerRefundId, createdAt })

export function commerceRefundRoutes(db: PrismaClient, adminOnly: RequestHandler,
  keyId: string, keySecret: string, request = fetch, now = Date.now,
) {
  const routes = Router()
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(keyId) || !keySecret.trim() || /^\*+$/.test(keySecret.trim())) {
    throw new Error('Razorpay test credentials are required.')
  }
  const fail = (res: Response, status: number, code: string, message: string) =>
    res.status(status).json({ error: { code, message }, requestId: res.locals.requestId })
  routes.use(adminOnly)

  async function refresh(refund: CommerceRefund, providerPaymentId: string) {
    if (refund.state === 'PROCESSED' || refund.state === 'FAILED') return refund
    if (!refund.providerRefundId && now() - refund.createdAt.getTime() >= 24 * 60 * 60_000) {
      return refund
    }
    const gateway = refundResult.parse(refund.providerRefundId
      ? await requestRazorpay(request, keyId, keySecret, 'refunds/' + refund.providerRefundId)
      : await requestRazorpay(request, keyId, keySecret, 'payments/' + providerPaymentId + '/refund',
        { amount: refund.amountPaise, receipt: refund.id }, { 'X-Refund-Idempotency': refund.id }))
    if (gateway.payment_id !== providerPaymentId || gateway.amount !== refund.amountPaise ||
      gateway.receipt !== refund.id || (refund.providerRefundId && refund.providerRefundId !== gateway.id)) {
      throw new Error('Refund response does not match the saved request.')
    }
    await db.commerceRefund.updateMany({
      where: { id: refund.id, state: { in: [...open] },
        OR: [{ providerRefundId: null }, { providerRefundId: gateway.id }] },
      data: { providerRefundId: gateway.id, state: outcome[gateway.status] },
    })
    return db.commerceRefund.findUniqueOrThrow({ where: { id: refund.id } })
  }

  routes.get('/', async (_req, res) => {
    const rows = await db.commercePayment.findMany({
      where: { state: 'CAPTURED' }, orderBy: [{ verifiedAt: 'desc' }, { orderId: 'desc' }], take: 30,
      select: { orderId: true, order: { select: { totalPaise: true } },
        refunds: { orderBy: { createdAt: 'desc' }, take: 20 } },
    })
    const sums = await db.commerceRefund.groupBy({
      by: ['orderId'], where: { orderId: { in: rows.map(row => row.orderId) }, state: { not: 'FAILED' } },
      _sum: { amountPaise: true },
    })
    res.json({ data: rows.map(row => ({
      orderId: row.orderId, capturedPaise: row.order.totalPaise,
      remainingPaise: row.order.totalPaise - (sums.find(sum => sum.orderId === row.orderId)?._sum.amountPaise ?? 0),
      refunds: row.refunds.map(refundData),
    })) })
  })

  routes.post('/', json({ limit: '4kb', inflate: false }), async (req, res) => {
    const input = requestBody.safeParse(req.body)
    const key = identifier.safeParse(req.get('Idempotency-Key'))
    const actor = res.locals.adminUid
    if (!input.success || !key.success || typeof actor !== 'string' || !actor) {
      return fail(res, 400, 'INVALID_INPUT', 'Provide a valid order, refund amount, reason and request key.')
    }
    const { orderId, amountPaise, reason } = input.data
    const result = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "orderId" FROM "CommercePayment" WHERE "orderId" = ${orderId}::uuid FOR UPDATE`
      const payment = await tx.commercePayment.findUnique({
        where: { orderId }, select: { state: true, providerPaymentId: true, order: { select: { totalPaise: true } } },
      })
      if (payment?.state !== 'CAPTURED' || !payment.providerPaymentId) return { error: 'PAYMENT_UNAVAILABLE' } as const
      const existing = await tx.commerceRefund.findUnique({ where: { idempotencyKey: key.data } })
      if (existing) return existing.orderId === orderId && existing.amountPaise === amountPaise && existing.reason === reason
        ? { refund: existing, created: false, providerId: payment.providerPaymentId } as const
        : { error: 'REFUND_CHANGED' } as const
      const reserved = await tx.commerceRefund.aggregate({
        where: { orderId, state: { not: 'FAILED' } }, _sum: { amountPaise: true },
      })
      if (amountPaise > payment.order.totalPaise - (reserved._sum.amountPaise ?? 0)) {
        return { error: 'REFUND_LIMIT' } as const
      }
      const inserted = await tx.commerceRefund.createMany({
        data: { orderId, idempotencyKey: key.data, amountPaise, reason, requestedBy: actor, createdAt: new Date(now()) },
        skipDuplicates: true,
      })
      if (!inserted.count) return { error: 'REFUND_CHANGED' } as const
      const refund = await tx.commerceRefund.findUniqueOrThrow({ where: { idempotencyKey: key.data } })
      return { refund, created: true, providerId: payment.providerPaymentId } as const
    }, { isolationLevel: 'ReadCommitted' })
    if (result.error) {
      const messages = { PAYMENT_UNAVAILABLE: 'Only captured orders can be refunded.', REFUND_CHANGED: 'This request key is already in use.',
        REFUND_LIMIT: 'Refund exceeds the remaining refundable amount.' }
      return fail(res, 409, result.error, messages[result.error])
    }
    if (!result.created) return res.json({ data: refundData(result.refund) })
    try {
      res.status(201).json({ data: refundData(await refresh(result.refund, result.providerId)) })
    } catch {
      res.status(202).json({ data: refundData(result.refund) })
    }
  })

  routes.post('/:id/check', async (req, res) => {
    const id = identifier.safeParse(req.params.id)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT', 'Provide a refund reference.')
    const refund = await db.commerceRefund.findUnique({ where: { id: id.data }, include: { payment: {
      select: { providerPaymentId: true },
    } } })
    if (!refund?.payment.providerPaymentId) return fail(res, 404, 'REFUND_NOT_FOUND', 'Refund unavailable.')
    try {
      res.json({ data: refundData(await refresh(refund, refund.payment.providerPaymentId)) })
    } catch {
      fail(res, 502, 'REFUND_UNCONFIRMED', 'Could not confirm the refund with Razorpay.')
    }
  })
  const bodyError: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid refund request.')
    else next(error)
  }
  routes.use(bodyError)
  return routes
}
