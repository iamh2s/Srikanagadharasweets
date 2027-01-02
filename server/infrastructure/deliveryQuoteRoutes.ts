import { json, Router, type RequestHandler, type Response } from 'express'
import { z } from 'zod'
import type { Prisma, PrismaClient } from '../generated/prisma/client.js'
import { chargeSelect, endedCharge, quoteInput, storedSend } from '../deliveryQuotes.js'
import { checkoutDetails } from '../security/identity.js'
import { recheckAdmin, recordAction } from './adminCatalog.js'
import { orderCoupon } from './couponStore.js'
import { mailable } from './customerEmail.js'
import { refundedInFull, type DeliveryQuoteService, type Refusal } from './deliveryQuoteService.js'
import { enqueueMessage } from './whatsapp.js'

// The UI shows these texts as they are (docs/delivery-quotes-spec.md §10).
export const quoteMessages: Record<string, string> = {
  CHECKOUT_CLOSED: 'Ordering is closed for now. Please try again later.',
  VERSION_CONFLICT: 'This order changed since you opened it. Check the card and send again.',
  QUOTE_NOT_ALLOWED: "This order can't be changed now. It may already be paid, cancelled or expired.",
  ORDER_EXPIRED: 'This order has expired. Nothing was charged.',
  QUOTE_CHANGED: 'This request was already sent with different details. Check the card and send again.',
  QUOTE_IN_PROGRESS: 'Please try again in 30 seconds.',
  ALREADY_PAID: 'The customer has already paid for this order. Nothing was changed.',
  STOCK_UNAVAILABLE: 'Not enough stock for that day. Pick a later day.',
  PAYMENT_LINK_UNAVAILABLE: "Razorpay couldn't make the payment link just now. Nothing was sent to the customer. Try again in a minute.",
  PAYMENT_UNCONFIRMED: "Razorpay couldn't be reached to check the payment. Try again in a minute.",
  NOT_PAID: "This order isn't paid yet, so it can't be marked as sent.",
  ALREADY_SENT: 'This order is already marked as sent.',
  DELIVERY_ALREADY_PAID: 'The customer has already paid the delivery charge. Nothing was sent.',
  ORDER_CANCELLED: 'This order is cancelled.',
  ORDER_REFUNDED: 'This order has been refunded in full, so nothing can be sent.',
  MESSAGE_WAITING: 'The email is just going out. Try again in a minute.',
  NO_EMAIL: 'No email can go to this customer: there is no email address, or emails are off. Nothing was changed.',
  NOT_FOUND: 'Order unavailable.',
  NOT_DUE: 'This order has no delivery charge to send back.',
  COURIER_REFUND_UNCONFIRMED: 'Razorpay did not answer. Press again in a minute: the money is never sent twice.',
  COURIER_REFUND_FAILED: 'Razorpay did not send the delivery charge back. Look at this payment and your balance in Razorpay, then press again.',
  QUOTE_CAP: 'This order has had 20 delivery charges. Cancel it and ask the customer to order again.',
  NOTIFY_LIMIT: 'The link has been sent 3 times. Copy it and send it to the customer yourself.',
  ORDER_NOT_FOUND: 'Order unavailable.',
  INVALID_INPUT: 'Check the order, the version and the details, then try again.',
}
const orderId = z.uuid()
const versioned = z.strictObject({ version: z.number().int().min(0).max(20) })
const cancelInput = versioned.extend({ reason: z.enum(['NOT_DELIVERABLE', 'CUSTOMER_ASKED']) })
// At most 60 printable characters; blank means "not given" (§6).
const sentText = z.string().max(60).regex(/^[^\p{C}]*$/u).optional().transform(value => value?.trim() || null)
const dispatchInput = z.strictObject({ courier: sentText, tracking: sentText, again: z.literal(true).optional() })
const courierInput = z.strictObject({ courierRupees: z.number().int().min(1).max(5000) })
const parser = json({ limit: '1kb', inflate: false })
const listed = {
  id: true, quoteVersion: true, quoteState: true, createdAt: true, heldUntil: true, paidAt: true, subtotalPaise: true,
  totalPaise: true, dispatchDate: true, deliveryAddress: true, deliveryZone: true, discountPaise: true, couponCode: true, couponPercent: true,
  customer: { select: { name: true, checkoutDetails: true } },
  lines: { select: { productName: true, weightGrams: true, quantity: true }, orderBy: { variantId: 'asc' } },
  offerLines: { select: { title: true, quantity: true }, orderBy: { offerId: 'asc' } },
  quotes: { where: { state: 'ACTIVE' }, take: 1 },
} as const satisfies Prisma.CommerceOrderSelect
type Listed = Prisma.CommerceOrderGetPayload<{ select: typeof listed }>

// Captures waiting for an admin refund (§4, §9): every reason but APPLIED and UNVERIFIED, not yet fully refunded.
export async function capturesToRefund(db: PrismaClient) {
  const rows = await db.$queryRaw<{ providerPaymentId: string, orderId: string, reason: string, amountPaise: number,
    refundablePaise: number, recordedAt: Date, total: number }[]>`
    SELECT c."providerPaymentId", c."orderId", c."reason", c."amountPaise", c."recordedAt",
      (c."amountPaise" - COALESCE(SUM(r."amountPaise") FILTER (WHERE r."state" <> 'FAILED'), 0))::int AS "refundablePaise",
      (count(*) OVER ())::int AS "total"
    FROM "CommerceCapture" c LEFT JOIN "CommerceRefund" r ON r."providerPaymentId" = c."providerPaymentId"
    WHERE c."reason" NOT IN ('APPLIED', 'UNVERIFIED')
    GROUP BY c."providerPaymentId"
    HAVING c."amountPaise" - COALESCE(SUM(r."amountPaise") FILTER (WHERE r."state" <> 'FAILED'), 0) > 0
    ORDER BY c."recordedAt", c."providerPaymentId" LIMIT 100`
  return { items: rows.map(({ total: _total, ...row }) => row), total: rows[0]?.total ?? 0 }
}

// Captures still UNVERIFIED an hour after they were recorded: Payment review lists them as "Not verified yet" (auditor
// N2). recordedAt comes from the database clock, so the hour does too.
export async function capturesNotVerified(db: PrismaClient) {
  const rows = await db.$queryRaw<{ providerPaymentId: string, orderId: string, amountPaise: number, recordedAt: Date,
    total: number }[]>`
    SELECT "providerPaymentId", "orderId", "amountPaise", "recordedAt", (count(*) OVER ())::int AS "total"
    FROM "CommerceCapture" WHERE "reason" = 'UNVERIFIED' AND "recordedAt" <= now() - interval '1 hour'
    ORDER BY "recordedAt", "providerPaymentId" LIMIT 100`
  return { items: rows.map(({ total: _total, ...row }) => row), total: rows[0]?.total ?? 0 }
}

// The admin's quote, send-again, check, cancel and "Mark as sent" routes (§3–§6). The caller mounts them where the
// order routes are (§13), so they are 404 everywhere else.
export function deliveryQuoteAdminRoutes(db: PrismaClient, quotes: DeliveryQuoteService, adminOnly: RequestHandler, now = Date.now, emailsOn = false) {
  const routes = Router()
  const fail = (res: Response, status: number, code: string, words?: string) =>
    res.status(status).json({ error: { code, message: quoteMessages[code] + (words ? ` Razorpay says: "${words}"` : '') }, requestId: res.locals.requestId })
  const answer = (res: Response, result: Refusal | { status: 200, data: unknown }) =>
    'code' in result ? fail(res, result.status, result.code, result.words) : res.json({ data: result.data })
  const actor = (res: Response) => ({ uid: String(res.locals.adminUid), requestId: String(res.locals.requestId) })
  // Read after the cancel or check, so the admin's text says whether money was taken (§5).
  const charged = async (id: string) => {
    const order = await db.commerceOrder.findUnique({ where: { id }, select: { paymentState: true, captures: chargeSelect } })
    return order ? endedCharge(order.paymentState, order.captures) : null
  }
  const describe = (order: Listed) => {
    const address = order.deliveryAddress as { city?: string, pincode?: string }
    const saved = checkoutDetails.safeParse(order.customer.checkoutDetails)
    return {
      orderId: order.id, buyerFirstName: (saved.success ? saved.data.name : order.customer.name ?? '').trim().split(/\s+/)[0] || null,
      city: address.city ?? null, pincode: address.pincode ?? null, zoneName: order.deliveryZone,
      items: [...order.lines.map(line => ({ name: line.productName, weight: line.weightGrams as number | null, quantity: line.quantity })),
        ...order.offerLines.map(line => ({ name: line.title, weight: null, quantity: line.quantity }))],
    }
  }

  routes.get('/delivery-quotes', adminOnly, async (_req, res) => {
    const instant = new Date(now())
    const waitingWhere: Prisma.CommerceOrderWhereInput = { quoteState: { in: ['AWAITING_QUOTE', 'QUOTED'] }, paymentState: 'UNPAID',
      heldUntil: { gt: instant } }
    const readyWhere: Prisma.CommerceOrderWhereInput = { paymentState: 'PAID', dispatchedAt: null, cancelledAt: null }
    const [waiting, ready, counts, refunds] = await Promise.all([
      db.commerceOrder.findMany({ where: waitingWhere, orderBy: [{ heldUntil: 'asc' }, { id: 'asc' }], take: 100, select: listed }),
      db.commerceOrder.findMany({ where: readyWhere, orderBy: [{ paidAt: 'asc' }, { id: 'asc' }], take: 100, select: listed }),
      Promise.all([db.commerceOrder.count({ where: waitingWhere }), db.commerceOrder.count({ where: readyWhere })]),
      capturesToRefund(db),
    ])
    res.set('Cache-Control', 'no-store').json({ data: {
      counts: { waiting: counts[0], readyToSend: counts[1], toRefund: refunds.total },
      waiting: waiting.map(order => {
        const row = order.quotes[0]
        return { ...describe(order), quoteVersion: order.quoteVersion, quoteState: order.quoteState, createdAt: order.createdAt,
          deadline: order.heldUntil, subtotalPaise: order.subtotalPaise, discountPaise: order.discountPaise, coupon: orderCoupon(order),
          quote: row ? { deliveryPaise: row.deliveryPaise,
            totalPaise: row.totalPaise, payUrl: row.shortUrl, expireBy: row.expireBy, ...storedSend(row), sendAt: row.sendAt,
            notified: row.notifiedAt !== null } : null }
      }),
      readyToSend: ready.map(order => ({ ...describe(order), paidAt: order.paidAt, totalPaise: order.totalPaise,
        dispatchDate: order.dispatchDate.toISOString().slice(0, 10) })),
    } })
  })

  routes.post('/delivery-quotes/:orderId', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const key = z.uuid().safeParse(req.get('Idempotency-Key'))
    const input = quoteInput.safeParse(req.body)
    if (!id.success || !key.success || !input.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    answer(res, await quotes.requestQuote(id.data, input.data, key.data, actor(res)))
  })

  routes.post('/delivery-quotes/:orderId/notify', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const input = versioned.safeParse(req.body)
    if (!id.success || !input.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    answer(res, await quotes.resend(id.data, input.data.version, actor(res)))
  })

  routes.post('/delivery-quotes/:orderId/check', adminOnly, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    if (!id.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const result = await quotes.check(id.data, actor(res))
    answer(res, 'code' in result ? result : { status: 200, data: { ...result.data, endedCharge: await charged(id.data) } })
  })

  routes.post('/delivery-quotes/:orderId/cancel', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const input = cancelInput.safeParse(req.body)
    if (!id.success || !input.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const reason = input.data.reason === 'CUSTOMER_ASKED' ? 'CUSTOMER_CANCELLED' : 'NOT_DELIVERABLE'
    const result = await quotes.cancelOrder(id.data, reason, { actor: actor(res), version: input.data.version })
    answer(res, 'code' in result ? result
      : { status: 200, data: { orderId: id.data, quoteState: 'CANCELLED', quoteEndReason: reason, endedCharge: await charged(id.data) } })
  })

  // The courier charge for a PAID order: a link for the courier fee plus 3 %; sending again replaces an unpaid link.
  routes.post('/orders/:orderId/delivery-charge', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const input = courierInput.safeParse(req.body)
    if (!id.success || !input.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    answer(res, await quotes.deliveryCharge(id.data, input.data.courierRupees, actor(res)))
  })

  // Sends a due courier charge back to the customer: for one paid after the cancel, or when the cancel itself could not.
  routes.post('/orders/:orderId/courier-refunded', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    // No fields: the amount is never the browser's.
    if (!id.success || !z.strictObject({}).safeParse(req.body ?? {}).success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    answer(res, await quotes.refundCourier(id.data, actor(res)))
  })

  // "Mark as sent" for every PAID order, FIXED and QUOTE alike (§6). It can't be undone in V1; `again` sends the customer's
  // email once more, with the courier details as they are now.
  routes.post('/orders/:orderId/dispatch', adminOnly, parser, async (req, res) => {
    const id = orderId.safeParse(req.params.orderId)
    const input = dispatchInput.safeParse(req.body ?? {})
    if (!id.success || !input.success) return fail(res, 400, 'INVALID_INPUT')
    if (!await recheckAdmin(adminOnly, req, res)) return
    const { courier, tracking, again } = input.data
    const result = await db.$transaction(async tx => {
      // NO KEY: the email sender may be adding this order's row right now, and its foreign key check must not wait for us while we wait for its row.
      const [order] = await tx.$queryRaw<{ paymentState: string, dispatchedAt: Date | null, cancelledAt: Date | null, erased: boolean, email: string | null }[]>`SELECT
        o."paymentState"::text AS "paymentState", o."dispatchedAt", o."cancelledAt", (o."deliveryAddress"->>'erased') IS NOT DISTINCT FROM 'true' AS "erased", c."email"
        FROM "CommerceOrder" o JOIN "Customer" c ON c."id" = o."customerId" WHERE o."id" = ${id.data}::uuid FOR NO KEY UPDATE OF o`
      if (!order) return 'ORDER_NOT_FOUND'
      if (order.paymentState !== 'PAID') return 'NOT_PAID'
      if (order.cancelledAt) return 'ORDER_CANCELLED'
      if (order.dispatchedAt) {
        if (!again) return 'ALREADY_SENT'
        if (await refundedInFull(tx, id.data)) return 'ORDER_REFUNDED'
        if (!emailsOn || order.erased || !order.email || !mailable.test(order.email)) return 'NO_EMAIL'
        // A new row, because its id is the Idempotency-Key: Resend would not send the old one twice.
        const mail = { orderId: id.data, channel: 'MAIL_DISPATCH' }
        const [old] = await tx.$queryRaw<{ state: string }[]>`SELECT "state" FROM "CommerceNotification"
          WHERE "orderId" = ${id.data}::uuid AND "channel" = 'MAIL_DISPATCH' FOR UPDATE`
        if (old && old.state !== 'SENT' && old.state !== 'FAILED') return 'MESSAGE_WAITING'
        await tx.commerceNotification.deleteMany({ where: mail })
        // None added: the sender queued its own first email this moment.
        if (!(await tx.commerceNotification.createMany({ data: [{ ...mail, nextAttemptAt: new Date() }], skipDuplicates: true })).count) return 'MESSAGE_WAITING'
        await tx.commerceOrder.update({ where: { id: id.data }, data: { courierName: courier, trackingNumber: tracking } })
        await recordAction(tx, res, 'Order on the way sent again', id.data)
        return { at: order.dispatchedAt, courier, tracking }
      }
      const at = new Date(now())
      await tx.commerceOrder.update({ where: { id: id.data }, data: { dispatchedAt: at, courierName: courier, trackingNumber: tracking } })
      await enqueueMessage(tx, id.data, 'WA_DISPATCH')
      await recordAction(tx, res, 'Order sent', id.data)
      return { at, courier, tracking }
    }, { isolationLevel: 'ReadCommitted' })
    if (typeof result === 'string') return fail(res, result === 'ORDER_NOT_FOUND' ? 404 : 409, result)
    res.json({ data: { orderId: id.data, dispatch: result } })
  })
  return routes
}
