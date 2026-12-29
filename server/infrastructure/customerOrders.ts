import { createHash } from 'node:crypto'
import { json, Router, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { rateLimit, type Store } from 'express-rate-limit'
import { z } from 'zod'
import { Prisma, type PrismaClient } from '../generated/prisma/client.js'
import { deliveryQuote } from '../delivery.js'
import { productStock, shortStock } from './deliveryQuoteService.js'
import { zoneFor, type DeliveryZoneRow } from '../deliveryZones.js'
import { chargeSelect, endedCharge, ORDER_TAIL, orderAmounts, QUOTE_HOLD, QUOTE_LIMIT, storedSend } from '../deliveryQuotes.js'
import type { testPaymentStore } from '../razorpayTest.js'
import { orderCoupon } from './couponStore.js'
import { customerStageFields, orderMoney, ownRefunds, quoteView } from './orderStage.js'
import { giftProgress, type GiftStep } from '../../shared/codeGift.js'
import { offerPrice } from './foundationSpecialOffers.js'
import { enqueueMessage, QUOTE_OPT_IN_LABEL, WHATSAPP_OPT_IN_LABEL } from './whatsapp.js'

const requiredText = (limit: number) => z.string().trim().min(1).max(limit)
const orderInput = z.strictObject({
  address: z.strictObject({
    recipient: requiredText(120), contact: z.string().regex(/^\+91[6-9]\d{9}$/),
    street: requiredText(180), city: requiredText(80), state: requiredText(80),
    country: z.literal('India').optional(), email: z.string().trim().max(254).pipe(z.email()).optional(),
    pincode: z.string().regex(/^[1-9]\d{5}$/), giftMessage: z.string().trim().max(240).optional(),
  }),
  date: z.iso.date(),
  slotId: z.enum(['morning', 'afternoon', 'dispatch', 'quote']),
  // An offer box is OFFER-<SpecialOffer.id>, at most 10 per order (docs/offer-checkout-spec.md §1).
  items: z.array(z.strictObject({
    sku: z.string().regex(/^(?:KS-[1-9]\d{0,15}-(?:250g|500g|1kg)|OFFER-[1-9]\d{0,9})$/), quantity: z.number().int().min(1).max(100),
  })).min(1).max(30).refine(items => new Set(items.map(item => item.sku)).size === items.length)
    .refine(items => items.every(item => !item.sku.startsWith('OFFER-') || item.quantity <= 10)),
  whatsappOptIn: z.boolean().optional(),
  // Codes are stored and compared in capitals (docs/coupon-codes-spec.md).
  couponCode: z.string().regex(/^[A-Za-z0-9]{3,20}$/).transform(code => code.toUpperCase()).optional(),
})
const reference = z.uuid()
const orderLines = { lines: { orderBy: { variantId: 'asc' } }, offerLines: { orderBy: { offerId: 'asc' } }, quotes: { where: { state: 'ACTIVE' }, take: 1 }, captures: chargeSelect, refunds: ownRefunds,
  payment: { select: { reportedAt: true, failedAt: true, reviewReason: true } } } satisfies Prisma.CommerceOrderInclude
type Order = Prisma.CommerceOrderGetPayload<{ include: typeof orderLines }>
const hold = 15 * 60_000
const unpaidWindow = 30 * 60_000

const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000).toISOString().slice(0, 10)

// The customer's view of an order, field by field: an allowlist, so no account uid or email ever reaches it (M6).
function publicOrder(order: Order, now: number) {
  // The status, the live link and the quote deadline (docs/delivery-quotes-spec.md §9, §11).
  const { active, linkExpired, waiting, status } = quoteView(order, now)
  return {
    id: order.id, status, ...customerStageFields(order, now), money: orderMoney(order), currency: 'INR', createdAt: order.createdAt, paidAt: order.paidAt,
    heldUntil: order.heldUntil, expiresAt: order.expiresAt, dispatchDate: order.dispatchDate.toISOString().slice(0, 10),
    deliverySlot: order.deliverySlot, deliveryAddress: order.deliveryAddress, deliveryZone: order.deliveryZone,
    // The expected arrival window for a dispatched order; null for local delivery and orders placed before zones existed.
    expectedFrom: order.deliveryMinDays === null ? null : addDays(order.dispatchDate, order.deliveryMinDays),
    expectedTo: order.deliveryMaxDays === null ? null : addDays(order.dispatchDate, order.deliveryMaxDays),
    subtotalPaise: order.subtotalPaise, deliveryPaise: order.deliveryPaise, totalPaise: order.totalPaise,
    discountPaise: order.discountPaise, coupon: orderCoupon(order),
    items: [...order.lines.map(({ sku, productName, weightGrams, quantity, unitPricePaise, lineTotalPaise }) =>
      ({ sku, productName, weightGrams: weightGrams as number | null, quantity, unitPricePaise, lineTotalPaise })),
      ...order.offerLines.map(({ offerId, title, quantity, unitPricePaise, lineTotalPaise }) =>
        ({ sku: 'OFFER-' + offerId, productName: title, weightGrams: null, quantity, unitPricePaise, lineTotalPaise }))],
    quoteState: order.quoteState, quoteDeadline: waiting ? order.heldUntil : null,
    quote: active ? { deliveryPaise: active.deliveryPaise, totalPaise: active.totalPaise, payUrl: active.shortUrl,
      expireBy: active.expireBy, ...storedSend(active), sendAt: active.sendAt } : null,
    quoteEndReason: linkExpired ? 'LINK_EXPIRED' : order.quoteEndReason, endedCharge: endedCharge(order.paymentState, order.captures),
    dispatch: order.dispatchedAt ? { at: order.dispatchedAt, courier: order.courierName, tracking: order.trackingNumber } : null,
  }
}

export function customerOrderRoutes(
  prisma: PrismaClient, customerOnly: RequestHandler, now = Date.now, allowCheckout = true,
  localHistory?: ReturnType<typeof testPaymentStore>['customerHistory'], whatsapp = false, shopAlert = false, couponStore?: Store,
  closing = false,
  // With WhatsApp on, the tick counts only for the number this session proved with a code (21 Dec).
  whatsappVerified?: (res: Response) => Promise<string | undefined>,
) {
  const router = Router()
  const fail = (res: Response, status: number, code: string, message: string, details = {}) =>
    res.status(status).json({ error: { code, message, ...details }, requestId: res.locals.requestId })
  router.use(customerOnly)
  // 10 failed coupon orders per customer in 15 minutes. It runs after customerOnly and json(), because it reads the
  // customer and the body's code (C2); orders without a code never count.
  const couponTries = rateLimit({
    windowMs: 15 * 60_000, limit: 10, store: couponStore, passOnStoreError: false, skipSuccessfulRequests: true,
    standardHeaders: 'draft-8', legacyHeaders: false,
    skip: req => req.body?.couponCode === undefined,
    keyGenerator: (_req, res) => String(res.locals.customerUid),
    handler: (_req, res) => fail(res, 429, 'COUPON_TRIES', 'Too many tries. Please wait a few minutes.'),
  })
  // CHECKOUT_MODE=closing: the route stays mounted and refuses before any read (payments-golive-spec §3.2).
  if (allowCheckout && closing) {
    router.post('/', (_req, res) => fail(res, 503, 'CHECKOUT_CLOSED', 'Ordering is closed for now. Please try again later.'))
  }
  if (allowCheckout) router.post('/', json({ limit: '8kb', inflate: false }), couponTries, async (req, res) => {
    const key = reference.safeParse(req.get('Idempotency-Key'))
    const request = orderInput.safeParse(req.body)
    if (!key.success || !request.success || Object.keys(req.query).length) {
      return fail(res, 400, 'INVALID_INPUT', 'Provide valid order details and an Idempotency-Key UUID.')
    }
    const { address, date, slotId, couponCode } = request.data
    const items = [...request.data.items].sort((a, b) => a.sku.localeCompare(b.sku))
    // A WhatsApp choice and a coupon are part of the intent; left out when absent, so earlier orders keep their hash.
    const optIn = request.data.whatsappOptIn === true
    const hash = createHash('sha256').update(JSON.stringify({ address, date, slotId, items, ...(optIn && { whatsappOptIn: true }),
      ...(couponCode && { couponCode }) })).digest('hex')
    const uid: string = res.locals.customerUid
    const result = await prisma.$transaction(async tx => {
      const [owner] = await tx.$queryRaw<{ id: string, phone: string | null }[]>`SELECT "id", "phone" FROM "Customer"
        WHERE "firebaseUid" = ${uid} AND "status" = 'ACTIVE' FOR UPDATE`
      if (!owner) return { error: 'ACCOUNT_UNAVAILABLE' } as const
      const prior = await tx.commerceOrder.findUnique({
        where: { customerId_idempotencyKey: { customerId: owner.id, idempotencyKey: key.data } }, include: orderLines,
      })
      if (prior) return prior.intentHash === hash ? { order: prior, created: false } as const : { error: 'ORDER_CHANGED' } as const
      // Re-read inside the transaction: the verified phone must be this order's contact, and still within its 30 minutes.
      if (optIn && whatsapp && whatsappVerified && address.giftMessage === undefined
        && await whatsappVerified(res) !== address.contact) return { error: 'WHATSAPP_NOT_VERIFIED' } as const

      const sweets = items.filter(item => item.sku.startsWith('KS-'))
      const boxes = items.filter(item => item.sku.startsWith('OFFER-')).map(item => ({ id: Number(item.sku.slice(6)), quantity: item.quantity }))
      // An id past int4 names no offer (audit O-1).
      if (boxes.some(box => box.id > 2_147_483_647)) return { error: 'OFFER_UNAVAILABLE' } as const
      const available = sweets.length === 0 ? [] : await tx.productVariant.findMany({
        where: { sku: { in: sweets.map(item => item.sku) }, active: true, outOfStock: false, product: { active: true, inStock: true, category: { active: true } } },
        include: { product: { select: { name: true } } }, orderBy: { id: 'asc' },
      })
      const allForSale = available.length === sweets.length
      const dispatchDate = new Date(date + 'T00:00:00.000Z')
      // Sweets with an amount left are locked here, before the zone, coupon and offer rows, and checked below.
      const stock = await productStock(tx, available.map(variant => ({ variantId: variant.id, weightGrams: variant.weightGrams,
        quantity: sweets.find(item => item.sku === variant.sku)!.quantity })), allForSale)
      const instant = now()
      // The lines the shop can't give, in the order asked, and the customer's own open order that holds one of those sweets.
      // Other customers' holds show only as fewer grams left.
      const stockRefusal = async () => {
        const short = await shortStock(tx, stock, new Date(instant), null)
        const missing = request.data.items.filter(item => item.sku.startsWith('KS-')).flatMap(({ sku }) => {
          const variant = available.find(row => row.sku === sku)
          if (!variant) return [{ sku, leftGrams: 0 }]
          const row = short.find(product => product.id === variant.productId)
          return row ? [{ sku, leftGrams: Math.max(0, row.freeGrams) }] : []
        })
        if (!missing.length) return null
        const holding = await tx.commerceOrder.findFirst({ where: { customerId: owner.id, paymentState: 'UNPAID', cancelledAt: null,
          heldUntil: { gt: new Date(instant) },
          lines: { some: { variant: { product: { variants: { some: { sku: { in: missing.map(item => item.sku) } } } } } } } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } })
        return { error: 'STOCK_UNAVAILABLE', details: { items: missing, ...(holding && { heldByOrder: holding.id }) } } as const
      }
      if (!allForSale) return (await stockRefusal())!
      // The charge comes only from the zone row read here; FOR SHARE holds an admin edit until this order commits.
      const zoneId = zoneFor(address.pincode)
      const [zone] = zoneId ? await tx.$queryRaw<DeliveryZoneRow[]>`
        SELECT "id", "mode", "chargePaise", "minDays", "maxDays" FROM "DeliveryZone" WHERE "id" = ${zoneId} FOR SHARE` : []
      const delivery = deliveryQuote(zone, date, slotId, instant)
      if ('error' in delivery) return { error: delivery.error } as const
      // The percent comes only from the coupon row read here; FOR SHARE holds an admin change until this order commits.
      const [coupon] = couponCode === undefined ? [] : await tx.$queryRaw<
        { percentOff: number, ownerPhone: string | null, ownerPercent: number | null, steps: GiftStep[] | null }[]>`
        SELECT "percentOff", "ownerPhone", "ownerPercent", "steps" FROM "Coupon" WHERE "code" = ${couponCode} AND "active" FOR SHARE`
      if (couponCode !== undefined && !coupon) return { error: 'COUPON_INVALID' } as const
      // A person's code is for a new customer: no paid order yet for this account or this contact number.
      // shortcut: reads the contact of every order, fine at this shop's thousands; index it when that gets slow.
      if (coupon?.steps && await tx.commerceOrder.count({ where: { paymentState: { not: 'UNPAID' }, cancelledAt: null,
        OR: [{ customerId: owner.id }, { deliveryAddress: { path: ['contact'], equals: address.contact } }] } })) {
        return { error: 'COUPON_FIRST_ORDER' } as const
      }
      // Each box's price comes only from its row read here, in id order; FOR SHARE holds an admin edit or archive until this
      // order commits (§2).
      const offers = boxes.length === 0 ? [] : await tx.$queryRaw<{ id: number; title: string; basePricePaise: number; discountPercent: number }[]>`
        SELECT "id", "title", "basePricePaise", "discountPercent" FROM "SpecialOffer"
        WHERE "id" IN (${Prisma.join(boxes.map(box => box.id))}) AND "published" AND NOT "archived" AND "basePricePaise" IS NOT NULL
        ORDER BY "id" FOR SHARE`
      if (offers.length !== boxes.length) return { error: 'OFFER_UNAVAILABLE' } as const
      // Counted after the customer lock above, so two concurrent orders can't both pass (docs/delivery-quotes-spec.md §2).
      if (delivery.awaitsQuote && await tx.commerceOrder.count({ where: { customerId: owner.id,
        quoteState: { in: ['AWAITING_QUOTE', 'QUOTED'] }, paymentState: 'UNPAID', heldUntil: { gt: new Date(instant) } } }) >= QUOTE_LIMIT) {
        return { error: 'QUOTE_LIMIT' } as const
      }
      const refusal = await stockRefusal()
      if (refusal) return refusal
      const requested = new Map(items.map(item => [item.sku, item.quantity]))
      const lines = available.map(variant => {
        const quantity = requested.get(variant.sku)!
        return { variantId: variant.id, sku: variant.sku, productName: variant.product.name,
          weightGrams: variant.weightGrams, quantity, unitPricePaise: variant.pricePaise,
          lineTotalPaise: variant.pricePaise * quantity }
      })
      const offerLines = offers.map(offer => {
        const quantity = boxes.find(box => box.id === offer.id)!.quantity
        const unitPricePaise = offerPrice(offer.basePricePaise, offer.discountPercent)
        return { offerId: offer.id, title: offer.title, quantity, unitPricePaise, lineTotalPaise: unitPricePaise * quantity }
      })
      const offerPaise = offerLines.reduce((sum, line) => sum + line.lineTotalPaise, 0)
      const subtotalPaise = lines.reduce((sum, line) => sum + line.lineTotalPaise, 0) + offerPaise
      // A person's code gives the percent of the step the sweets reach.
      const sweetsPaise = subtotalPaise - offerPaise
      const couponPercent = coupon?.steps ? giftProgress(coupon.steps, sweetsPaise).percent : coupon?.percentOff ?? null
      if (coupon?.steps && couponPercent === null) {
        return { error: 'COUPON_MINIMUM', details: { fromPaise: coupon.steps[0].fromPaise, sweetsPaise } } as const
      }
      // The coupon's percent comes off the sweets only, never the offer boxes (§4).
      const { discountPaise, totalPaise } = orderAmounts(subtotalPaise, couponPercent, delivery.chargePaise, offerPaise)
      // Razorpay's minimum is ₹1, so a coupon must leave at least 100 paise of sweets; boxes alone leave none.
      if (coupon && sweetsPaise - discountPaise < 100) return { error: 'COUPON_INVALID' } as const
      if (subtotalPaise > 2_147_483_647 || totalPaise > 2_147_483_647) return { error: 'ORDER_LIMIT' } as const
      const order = await tx.commerceOrder.create({
        data: { customerId: owner.id, idempotencyKey: key.data, intentHash: hash, dispatchDate,
          deliverySlot: slotId, deliveryAddress: address, subtotalPaise, deliveryPaise: delivery.chargePaise, totalPaise,
          deliveryZone: delivery.zone, deliveryMinDays: delivery.minDays, deliveryMaxDays: delivery.maxDays,
          // A quote order holds stock while the shop sets its charge; the quote then moves both times (§2).
          ...(delivery.awaitsQuote
            ? { quoteState: 'AWAITING_QUOTE', heldUntil: new Date(instant + QUOTE_HOLD), expiresAt: new Date(instant + QUOTE_HOLD + ORDER_TAIL) }
            : { heldUntil: new Date(instant + hold), expiresAt: new Date(instant + unpaidWindow) }),
          createdAt: new Date(instant), lines: { create: lines }, offerPaise, offerLines: { create: offerLines },
          ...(coupon && { couponCode, couponPercent, discountPaise }),
          // The person earns nothing on an own order.
          ...(coupon?.steps && { couponSharePercent: [address.contact, owner.phone].includes(coupon.ownerPhone) ? 0 : coupon.ownerPercent }),
          // The WhatsApp opt-in counts only while the feature is on, and never for a gift (the contact may be the receiver).
          // A quote order's box has its own text, which covers the charge, the link and dispatch updates (§7).
          ...(optIn && whatsapp && address.giftMessage === undefined && { whatsappOptInAt: new Date(instant),
            whatsappOptInLabel: delivery.awaitsQuote ? QUOTE_OPT_IN_LABEL : WHATSAPP_OPT_IN_LABEL }) },
        include: orderLines,
      })
      if (delivery.awaitsQuote && shopAlert) await enqueueMessage(tx, order.id, 'WA_SHOP_NEW')
      return { order, created: true } as const
    }, { isolationLevel: 'ReadCommitted' })
    if ('error' in result && result.error) {
      const descriptions = {
        ACCOUNT_UNAVAILABLE: 'Customer access is unavailable.', ORDER_CHANGED: 'This request key belongs to another order.',
        WHATSAPP_NOT_VERIFIED: 'Confirm your WhatsApp number with the code first, or untick WhatsApp messages.',
        STOCK_UNAVAILABLE: 'One or more items are unavailable in the requested quantity.',
        SLOT_UNAVAILABLE: 'Choose an available delivery date and slot.', ORDER_LIMIT: 'Order total exceeds the allowed limit.',
        DELIVERY_UNAVAILABLE: 'Delivery to this PIN code is not open yet. Please call the shop to order.',
        QUOTE_LIMIT: "You already have 2 orders waiting for the shop's delivery charge. Pay or cancel one first.",
        COUPON_INVALID: "This coupon code doesn't work for this order.",
        COUPON_FIRST_ORDER: 'This gift is for a first order only. Please order without the code.',
        COUPON_MINIMUM: 'Add more sweets to use this gift.',
        OFFER_UNAVAILABLE: 'This offer is no longer available. Please remove it from your bag.',
      } as const
      return fail(res, result.error === 'ACCOUNT_UNAVAILABLE' ? 403 : 409, result.error, descriptions[result.error],
        'details' in result ? result.details : undefined)
    }
    res.status(result.created ? 201 : 200).json({ data: publicOrder(result.order!, now()) })
  })
  router.get('/', async (req, res) => {
    const cursor = req.query.cursor
    if (!Object.keys(req.query).every(key => key === 'cursor') || (cursor !== undefined && !reference.safeParse(cursor).success)) {
      return fail(res, 400, 'INVALID_CURSOR', 'Use a valid order cursor.')
    }
    const owner = { firebaseUid: String(res.locals.customerUid), status: 'ACTIVE' as const }
    const anchor = typeof cursor === 'string'
      ? await prisma.commerceOrder.findFirst({ where: { id: cursor, customer: owner }, select: { id: true, createdAt: true } })
        ?? localHistory?.find(owner.firebaseUid, cursor)
      : null
    if (cursor && !anchor) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    const orders = await prisma.commerceOrder.findMany({
      where: {
        customer: owner,
        ...(anchor ? { OR: [{ createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } }] } : {}),
      }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], include: orderLines, take: 21,
    })
    const instant = now()
    const page = [...orders.map(order => publicOrder(order, instant)), ...(localHistory?.list(owner.firebaseUid, anchor ?? null) ?? [])]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
    res.json({ data: page.slice(0, 20), nextCursor: page.length > 20 ? page[19].id : null })
  })
  router.get('/:id', async (req, res) => {
    if (!reference.safeParse(req.params.id).success || Object.keys(req.query).length) {
      return fail(res, 400, 'INVALID_INPUT', 'Use a valid order ID.')
    }
    const order = await prisma.commerceOrder.findFirst({ where: { id: req.params.id,
      customer: { firebaseUid: String(res.locals.customerUid), status: 'ACTIVE' } }, include: orderLines })
    const result = order ? publicOrder(order, now()) : localHistory?.find(String(res.locals.customerUid), req.params.id)
    if (!result) return fail(res, 404, 'ORDER_NOT_FOUND', 'Order unavailable.')
    res.json({ data: result })
  })
  const handleBody: ErrorRequestHandler = (error, _req, res, next) => {
    if ([400, 413, 415].includes(error.status)) fail(res, error.status, 'INVALID_INPUT', 'Invalid order request body.')
    else next(error)
  }
  router.use(handleBody)
  return router
}
