import { randomUUID } from 'node:crypto'
import { Prisma, type DeliveryQuote, type PrismaClient } from '../generated/prisma/client.js'
import {
  MAX_NOTIFY_PER_VERSION, MAX_QUOTES_PER_ORDER, ORDER_TAIL, orderAmounts, PAY_GRACE, quoteIntentHash, sendPlan, storedSend,
  type QuoteInput,
} from '../deliveryQuotes.js'
import { checkoutDetails } from '../security/identity.js'
import { isDependencyUnavailable } from './dependencyUnavailable.js'
import type { ApplyCapture, CaptureEvent, CaptureTarget } from './commercePayments.js'
import { providerStatus, providerWords, trustedShortUrl, type LinkCustomer, type PaymentLinkClient, type ProviderLink } from './paymentLinks.js'
import { courierRefundDue, ownRefunds } from './orderStage.js'
import { enqueueMessage, rupees } from './whatsapp.js'

// The shop's delivery quote (docs/delivery-quotes-spec.md §3–§5): claim, Razorpay Payment Link, commit, then notify.
// Lock order everywhere: the order row, then its DeliveryQuote rows, then Product rows.

export type Actor = { uid: string, requestId: string }
// Never 502 or 504: Cloudflare puts its own page over those answers, so no page could read the code.
export type Refusal = { status: 400 | 404 | 409 | 503, code: string, words?: string }
// The fixed system actors of the audit rows the server writes on its own (§12, as provisionAdmin.ts does).
export const systemActor = (uid: 'payment-sweep' | 'payment-webhook' = 'payment-sweep'): Actor => ({ uid, requestId: randomUUID() })
const sweepActor = () => systemActor()
type Claim = { row: DeliveryQuote, cancelling?: DeliveryQuote, customerId: string }
type LockedOrder = {
  id: string, customerId: string, quoteState: string | null, quoteVersion: number, paymentState: string,
  heldUntil: Date, expiresAt: Date, subtotalPaise: number, dispatchDate: Date, couponPercent: number | null, offerPaise: number,
}
const refusal = (code: string, status: Refusal['status'] = 409): Refusal => ({ status, code })
const isUnique = (error: unknown) => (error as { code?: unknown } | null)?.code === 'P2002'
const cancellingGrace = 60_000
const activeCheckEvery = 30 * 60_000
const unverifiedFor = 7 * 24 * 60 * 60_000
// The IST calendar day of an instant, as the DATE the stock rows use.
const istDay = (instant: Date) => new Date(new Date(instant.getTime() + 330 * 60_000).toISOString().slice(0, 10) + 'T00:00:00Z')
// The link's own captured payments. One counts whatever the link's status says (expired, cancelled): the core decides
// whether it pays the order or waits for a refund (auditor N1, §4).
const capturedOn = (link: ProviderLink) => (link.payments ?? []).filter(item => item.status === 'captured' && item.plink_id === link.id)
const open = (order: LockedOrder) => (order.quoteState === 'AWAITING_QUOTE' || order.quoteState === 'QUOTED')
  && order.paymentState === 'UNPAID'

type StockLine = { variantId: number, weightGrams: number, quantity: number }
export type LimitedStock = { id: number, stockLeftGrams: number, need: number }

// Sweets are made fresh: only a product with an amount left (stockLeftGrams) is limited, in grams across its weights and all
// days (InventoryDay is no longer read). Returns those products with the grams these lines need, in id order, locked if asked.
export async function productStock(tx: Prisma.TransactionClient, lines: StockLine[], lock: boolean): Promise<LimitedStock[]> {
  if (!lines.length) return []
  const variants = await tx.productVariant.findMany({ where: { id: { in: lines.map(line => line.variantId) } },
    select: { id: true, productId: true } })
  const need = new Map<number, number>()
  for (const line of lines) {
    const productId = variants.find(variant => variant.id === line.variantId)!.productId
    need.set(productId, (need.get(productId) ?? 0) + line.weightGrams * line.quantity)
  }
  const rows = await tx.$queryRaw<{ id: number, stockLeftGrams: number }[]>`SELECT "id", "stockLeftGrams" FROM "Product"
    WHERE "id" IN (${Prisma.join([...need.keys()])}) AND "stockLeftGrams" IS NOT NULL
    ORDER BY "id" ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`
  return rows.map(row => ({ ...row, need: need.get(row.id)! }))
}

// The products whose need doesn't fit after the grams other open unpaid orders hold at `instant` (the hold rule of
// customerOrders.ts, §3 step 6, §4 rule 6), with the grams still free; a null instant counts no other holds.
export async function shortStock(tx: Prisma.TransactionClient, stock: LimitedStock[], instant: Date | null, orderId: string | null) {
  if (!stock.length) return []
  const held = instant === null ? [] : await tx.$queryRaw<{ productId: number, grams: number }[]>`
    SELECT v."productId", SUM(l."weightGrams" * l."quantity")::int AS "grams"
    FROM "CommerceOrderLine" l JOIN "ProductVariant" v ON v."id" = l."variantId" JOIN "CommerceOrder" o ON o."id" = l."orderId"
    WHERE v."productId" IN (${Prisma.join(stock.map(row => row.id))}) AND o."heldUntil" > ${instant} AND o."paymentState" <> 'PAID'
      ${orderId === null ? Prisma.empty : Prisma.sql`AND o."id" <> ${orderId}::uuid`}
    GROUP BY v."productId"`
  return stock.map(row => ({ ...row, freeGrams: row.stockLeftGrams - (held.find(item => item.productId === row.id)?.grams ?? 0) }))
    .filter(row => row.freeGrams < row.need)
}

export const stockFits = async (...order: Parameters<typeof shortStock>) => (await shortStock(...order)).length === 0

export function deliveryQuoteService(db: PrismaClient, links: PaymentLinkClient, applyCapture: ApplyCapture, now = Date.now,
  closing = false) {
  const lockOrder = async (tx: Prisma.TransactionClient, id: string) => (await tx.$queryRaw<LockedOrder[]>`
    SELECT "id", "customerId", "quoteState", "quoteVersion", "paymentState"::text AS "paymentState", "heldUntil", "expiresAt",
      "subtotalPaise", "dispatchDate", "couponPercent", "offerPaise"
    FROM "CommerceOrder" WHERE "id" = ${id}::uuid FOR UPDATE`)[0]
  const audit = (tx: Prisma.TransactionClient, actor: Actor, action: string, reference: string, detail: string) =>
    tx.adminAuditEvent.create({ data: { actor: actor.uid, requestId: actor.requestId, action, reference, detail } })

  // The order's grams after every other open hold; the Product rows are locked in transaction B, only read in A.
  async function orderFits(tx: Prisma.TransactionClient, orderId: string, lock: boolean) {
    const lines = await tx.commerceOrderLine.findMany({ where: { orderId }, select: { variantId: true, weightGrams: true, quantity: true } })
    // Offer boxes hold no stock (R19): an order of boxes alone fits, and no IN () list is ever empty (audit O-2).
    if (!lines.length) return await tx.commerceOrderOfferLine.count({ where: { orderId } }) > 0
    return stockFits(tx, await productStock(tx, lines, lock), new Date(now()), orderId)
  }

  // The buyer's checkout profile, never the delivery contact: a gift's contact is the receiver (§3 step 3).
  async function buyer(customerId: string): Promise<LinkCustomer> {
    const customer = await db.customer.findUniqueOrThrow({ where: { id: customerId },
      select: { name: true, email: true, phone: true, checkoutDetails: true } })
    const saved = checkoutDetails.safeParse(customer.checkoutDetails)
    const name = saved.success ? saved.data.name : customer.name
    const email = saved.success ? saved.data.email : customer.email
    const contact = saved.success ? '+91' + saved.data.contact : /^\+91[6-9]\d{9}$/.test(customer.phone ?? '') ? customer.phone : null
    return { name: name || 'Customer', ...(contact && { contact }), ...(email && { email }) }
  }

  // Razorpay cancels only a `created` link. After any 400 the link is re-fetched and its status decides; the error text
  // is never parsed (§3 step 2).
  async function cancelLink(id: string, deadline?: number)
    : Promise<{ outcome: 'dead' } | { outcome: 'paid', link: ProviderLink } | { outcome: 'unavailable' }> {
    let link: ProviderLink | undefined
    try {
      link = await links.cancel(id, deadline)
    } catch (error) {
      if (providerStatus(error) !== 400) return { outcome: 'unavailable' }
      try { link = await links.fetch(id, deadline) } catch { return { outcome: 'unavailable' } }
    }
    if (link.status === 'paid' || link.status === 'partially_paid' || capturedOn(link).length) return { outcome: 'paid', link }
    return link.status === 'cancelled' || link.status === 'expired' ? { outcome: 'dead' } : { outcome: 'unavailable' }
  }

  // A link no row holds (B refused it, or it was never stored) is cancelled; a paid answer still reaches the core (§3 4.2).
  async function cancelOrphan(link: ProviderLink, deadline?: number, actor = sweepActor()) {
    if (await db.deliveryQuote.count({ where: { linkId: link.id } })) return 'held'
    const result = await cancelLink(link.id, deadline)
    const row = result.outcome === 'paid' ? await db.deliveryQuote.findUnique({ where: { referenceId: link.reference_id } }) : null
    if (result.outcome === 'paid' && row) await applyLinkPayment(row, result.link, deadline, undefined, actor)
    return result.outcome
  }

  // Adopt only a link that is still `created`, for this row's amount, with time left (audit I-c). B takes expireBy from
  // the link; our create sent the row's in whole seconds, so a later one isn't the link we planned.
  const adoptable = (link: ProviderLink, row: DeliveryQuote) => link.status === 'created' && link.amount === row.totalPaise
    && link.currency === 'INR' && link.reference_id === row.referenceId && link.expire_by * 1000 > now()
    && link.expire_by * 1000 <= row.expireBy.getTime() && trustedShortUrl(link.short_url)

  // Transaction A (§3 step 1): claim only. No order column, stock or dispatchDate changes here.
  async function claim(orderId: string, input: QuoteInput, key: string, hash: string, actor: Actor) {
    return db.$transaction(async tx => {
      const order = await lockOrder(tx, orderId)
      if (!order) return { refused: refusal('ORDER_NOT_FOUND', 404) }
      const [{ dbNow }] = await tx.$queryRaw<{ dbNow: Date }[]>`SELECT now() AS "dbNow"`
      const lease = new Date(dbNow.getTime() + 30_000)
      // The key comes first, so a retry after success replays its result even once the order has moved on. The row
      // lock (after the order's) keeps a sweep takeover from changing it until this transaction ends.
      const [prior] = await tx.$queryRaw<DeliveryQuote[]>`SELECT * FROM "DeliveryQuote" WHERE "idempotencyKey" = ${key}::uuid FOR UPDATE`
      if (prior && (prior.orderId !== orderId || prior.intentHash !== hash)) return { refused: refusal('QUOTE_CHANGED') }
      if (prior && (prior.state === 'ACTIVE' || prior.state === 'PAID')) return { replay: prior }
      if (prior && prior.state !== 'CREATING') return { refused: refusal('VERSION_CONFLICT') }
      if (prior && prior.leaseUntil! > dbNow) return { refused: refusal('QUOTE_IN_PROGRESS') }
      if (!open(order)) return { refused: refusal('QUOTE_NOT_ALLOWED') }
      if (now() >= order.heldUntil.getTime()) return { refused: refusal('ORDER_EXPIRED') }
      if (input.version !== order.quoteVersion) return { refused: refusal('VERSION_CONFLICT') }
      // A new attempt takes the number after every earlier one: a failed attempt keeps its number and its Razorpay
      // reference, so reusing them would refuse every later quote (R16-1). A taken-over attempt keeps its own.
      const { _max } = await tx.deliveryQuote.aggregate({ where: { orderId }, _max: { version: true } })
      const version = prior?.version ?? Math.max(order.quoteVersion, _max.version ?? 0) + 1
      if (version > MAX_QUOTES_PER_ORDER) return { refused: refusal('QUOTE_CAP') }
      const unfinished = await tx.deliveryQuote.findMany({ where: { orderId, state: { in: ['CREATING', 'CANCELLING'] },
        ...(prior && { id: { not: prior.id } }) } })
      if (unfinished.some(row => row.state === 'CREATING' && row.leaseUntil! > dbNow)) return { refused: refusal('QUOTE_IN_PROGRESS') }
      // Another key's unfinished rows are resolved outside this transaction, then the request starts again once.
      if (!prior && unfinished.length) return { resolve: true as const }
      // A taken-over attempt keeps its stored send time and link lifetime: its link may already exist with them.
      const plan = prior ?? sendPlan(input.send, now())!
      const day = istDay(plan.sendAt)
      if (day.getTime() !== order.dispatchDate.getTime() && !await orderFits(tx, orderId, false)) {
        return { refused: refusal('STOCK_UNAVAILABLE') }
      }
      const leaseToken = randomUUID()
      const cancelling = await tx.deliveryQuote.findFirst({ where: { orderId, state: { in: ['ACTIVE', 'CANCELLING'] } } })
      if (cancelling?.state === 'ACTIVE') {
        // leaseUntil on a CANCELLING row is when the sweep may resolve it (§4 Sweep: older than 1 minute).
        await tx.deliveryQuote.update({ where: { id: cancelling.id },
          data: { state: 'CANCELLING', leaseUntil: new Date(dbNow.getTime() + cancellingGrace) } })
      }
      const row = prior
        ? await tx.deliveryQuote.update({ where: { id: prior.id }, data: { leaseToken, leaseUntil: lease } })
        : await tx.deliveryQuote.create({ data: {
          orderId, version, idempotencyKey: key, intentHash: hash, deliveryPaise: input.deliveryPaise,
          totalPaise: orderAmounts(order.subtotalPaise, order.couponPercent, input.deliveryPaise, order.offerPaise).totalPaise, sendKind: input.send.kind, sendAt: plan.sendAt,
          referenceId: orderId + ':' + version, expireBy: plan.expireBy, state: 'CREATING', leaseUntil: lease, leaseToken,
          createdBy: actor.uid,
        } })
      return { claimed: { row, cancelling: cancelling ?? undefined, customerId: order.customerId } satisfies Claim }
    }, { isolationLevel: 'ReadCommitted' })
  }

  const endLease = (row: DeliveryQuote) => db.$executeRaw`UPDATE "DeliveryQuote" SET "leaseUntil" = now()
    WHERE "id" = ${row.id}::uuid AND "state" = 'CREATING' AND "leaseToken" = ${row.leaseToken}::uuid`
  const failRow = (row: DeliveryQuote) => db.deliveryQuote.updateMany({
    where: { id: row.id, state: 'CREATING', leaseToken: row.leaseToken }, data: { state: 'FAILED' } })

  // Transaction B (§3 step 4). `fresh` is false when another attempt already finished this row with the same link.
  async function finish(row: DeliveryQuote, link: ProviderLink, actor: Actor) {
    return db.$transaction(async tx => {
      const order = await lockOrder(tx, row.orderId)
      const [current] = await tx.$queryRaw<DeliveryQuote[]>`SELECT * FROM "DeliveryQuote" WHERE "id" = ${row.id}::uuid FOR UPDATE`
      if (current.state === 'ACTIVE' && current.linkId === link.id) return { done: current, fresh: false }
      const instant = now()
      const late = instant >= order.heldUntil.getTime() || instant >= order.expiresAt.getTime()
      // A row an end or a paid capture failed answers as B's re-check would (§5); a taken-over row is still in progress
      // (auditor I-b).
      if (current.state === 'FAILED') return { refused: refusal(open(order) && late ? 'ORDER_EXPIRED' : 'QUOTE_NOT_ALLOWED') }
      if (current.state !== 'CREATING' || current.leaseToken !== row.leaseToken) return { refused: refusal('QUOTE_IN_PROGRESS') }
      // A row at or below the order's quote version was replaced by a later quote.
      if (!open(order) || late || current.version <= order.quoteVersion) {
        await tx.deliveryQuote.update({ where: { id: current.id }, data: { state: 'FAILED' } })
        return { refused: refusal(open(order) && late ? 'ORDER_EXPIRED' : 'QUOTE_NOT_ALLOWED') }
      }
      const day = istDay(current.sendAt)
      const moved = day.getTime() !== order.dispatchDate.getTime()
      if (moved && !await orderFits(tx, order.id, true)) {
        // The old link is already cancelled: the order waits for a new quote or its heldUntil, with no active link.
        await tx.deliveryQuote.update({ where: { id: current.id }, data: { state: 'FAILED' } })
        await tx.deliveryQuote.updateMany({ where: { orderId: order.id, state: 'CANCELLING' }, data: { state: 'CANCELLED', leaseUntil: null } })
        return { refused: refusal('STOCK_UNAVAILABLE') }
      }
      // Old row first: the partial unique index is checked row by row (§12).
      await tx.deliveryQuote.updateMany({ where: { orderId: order.id, state: 'CANCELLING' }, data: { state: 'CANCELLED', leaseUntil: null } })
      // The link's own expire_by is the one Razorpay enforces, so the row and the order's windows follow it (auditor I-c).
      const expireBy = new Date(link.expire_by * 1000)
      const done = await tx.deliveryQuote.update({ where: { id: current.id }, data: {
        state: 'ACTIVE', linkId: link.id, shortUrl: link.short_url, expireBy, leaseUntil: null, leaseToken: null,
        lastCheckedAt: new Date(instant),
      } })
      await tx.commerceOrder.update({ where: { id: order.id }, data: {
        deliveryPaise: current.deliveryPaise, totalPaise: current.totalPaise, quoteState: 'QUOTED', quoteVersion: current.version,
        heldUntil: new Date(expireBy.getTime() + PAY_GRACE), expiresAt: new Date(expireBy.getTime() + ORDER_TAIL),
        ...(moved && { dispatchDate: day }),
      } })
      await enqueueMessage(tx, order.id, `WA_QUOTE_${current.version}`)
      const send = storedSend(current).send
      await audit(tx, actor, 'Delivery quote sent', order.id,
        current.deliveryPaise + ' paise, send ' + (send.kind === 'SOON' ? 'SOON' : send.date))
      return { done, fresh: true }
    }, { isolationLevel: 'ReadCommitted' })
  }

  // §3 step 5: after B commits. The first send that reaches the buyer sets notifiedAt; until then the card shows
  // "Not sent yet" and "Send again" (auditor I-d). A failure changes nothing else.
  async function notify(row: DeliveryQuote, customer: LinkCustomer) {
    const send = async (medium: 'sms' | 'email') => links.notify(row.linkId!, medium).then(() => true, () => false)
    const sent = { sms: customer.contact ? await send('sms') : false, email: customer.email ? await send('email') : false }
    if (sent.sms || sent.email) {
      await db.deliveryQuote.updateMany({ where: { id: row.id, notifiedAt: null }, data: { notifiedAt: new Date(now()) } })
    }
    return sent
  }

  // `notified` comes from the row, so a same-key replay answers as the first request did (auditor I-d).
  const describe = (row: DeliveryQuote, notified = row.notifiedAt !== null) => ({
    orderId: row.orderId, version: row.version, deliveryPaise: row.deliveryPaise, totalPaise: row.totalPaise, payUrl: row.shortUrl,
    expireBy: row.expireBy, ...storedSend(row), sendAt: row.sendAt, notified,
  })

  async function requestQuote(orderId: string, input: QuoteInput, key: string, actor: Actor)
    : Promise<Refusal | { status: 200, data: ReturnType<typeof describe> }> {
    if (closing) return refusal('CHECKOUT_CLOSED', 503)
    if (!sendPlan(input.send, now())) return refusal('INVALID_INPUT', 400)
    const hash = quoteIntentHash(input)
    let claimed: Claim | undefined
    for (let round = 0; !claimed; round++) {
      const result = await claim(orderId, input, key, hash, actor).catch(error => {
        if (isUnique(error)) return { refused: refusal('QUOTE_IN_PROGRESS') }
        throw error
      })
      if (result.refused) return result.refused
      if (result.replay) return { status: 200, data: describe(result.replay) }
      if (result.resolve) {
        if (round) return refusal('QUOTE_IN_PROGRESS')
        await resolveUnfinished(orderId)
        continue
      }
      claimed = result.claimed
    }
    const { row, cancelling, customerId } = claimed
    if (cancelling) {
      const old = await cancelLink(cancelling.linkId!)
      if (old.outcome === 'paid') {
        // The old link was the valid quote: its payment is applied as such, never as QUOTE_SUPERSEDED.
        await applyLinkPayment(cancelling, old.link)
        await failRow(row)
        return refusal('ALREADY_PAID')
      }
      if (old.outcome === 'unavailable') {
        await db.$transaction([
          db.deliveryQuote.updateMany({ where: { id: cancelling.id, state: 'CANCELLING' }, data: { state: 'ACTIVE', leaseUntil: null } }),
          endLease(row),
        ])
        return refusal('PAYMENT_LINK_UNAVAILABLE', 503)
      }
    }
    const customer = await buyer(customerId)
    let link: ProviderLink | undefined
    try {
      link = await links.create({ amountPaise: row.totalPaise, referenceId: row.referenceId, expireBy: row.expireBy, orderId,
        version: row.version, description: 'Kanagadhara Sweets order ' + orderId.slice(0, 8).toUpperCase(), customer })
    } catch (error) {
      // "Already attempted": an earlier attempt created it, so look it up by reference (§3 step 3).
      if (providerStatus(error) === 400) link = await links.byReference(row.referenceId).catch(() => undefined)
    }
    if (!link) {
      await endLease(row)
      return refusal('PAYMENT_LINK_UNAVAILABLE', 503)
    }
    if (!adoptable(link, row)) {
      // A bad answer is a provider error: nothing is stored and the link is cancelled.
      await failRow(row)
      if (link.status === 'created' || link.status === 'paid') await cancelOrphan(link)
      return refusal('PAYMENT_LINK_UNAVAILABLE', 503)
    }
    const finished = await finish(row, link, actor)
    if (finished.refused) {
      // QUOTE_IN_PROGRESS: another attempt took this row over and may adopt this very link (I-1).
      if (finished.refused.code !== 'QUOTE_IN_PROGRESS') await cancelOrphan(link)
      return finished.refused
    }
    if (!finished.fresh) return { status: 200, data: describe(finished.done) }
    const sent = await notify(finished.done, customer)
    return { status: 200, data: describe(finished.done, sent.sms || sent.email) }
  }

  async function resend(orderId: string, version: number, actor: Actor): Promise<Refusal | { status: 200, data: { sms: boolean, email: boolean } }> {
    // Closing cancels every open link, so the shop does not send one out again.
    if (closing) return refusal('CHECKOUT_CLOSED', 503)
    const claimed = await db.$transaction(async tx => {
      const order = await lockOrder(tx, orderId)
      if (!order) return refusal('ORDER_NOT_FOUND', 404)
      const row = await tx.deliveryQuote.findFirst({ where: { orderId, version, state: 'ACTIVE' } })
      if (!row || order.paymentState !== 'UNPAID') return refusal('VERSION_CONFLICT')
      if (row.notifyCount >= MAX_NOTIFY_PER_VERSION) return refusal('NOTIFY_LIMIT')
      await tx.deliveryQuote.update({ where: { id: row.id }, data: { notifyCount: { increment: 1 } } })
      await audit(tx, actor, 'Delivery quote link resent', orderId, 'version ' + version)
      return { row, customerId: order.customerId }
    })
    if ('code' in claimed) return claimed
    const notified = await notify(claimed.row, await buyer(claimed.customerId))
    return notified.sms || notified.email ? { status: 200, data: notified } : refusal('PAYMENT_LINK_UNAVAILABLE', 503)
  }

  // Unfinished rows (§3), without the original key. CANCELLING rows first, so an old link is dead before any adopt.
  // Never creates a link. 'pending' means Razorpay could not answer yet, or a CREATING row is still inside its lease.
  async function resolveUnfinished(orderId: string, deadline?: number, actor = sweepActor(), adopt = true): Promise<'done' | 'pending'> {
    const cancelling = await db.deliveryQuote.findMany({ where: { orderId, state: 'CANCELLING' } })
    for (const row of cancelling) {
      const result = await cancelLink(row.linkId!, deadline)
      if (result.outcome === 'unavailable') return 'pending'
      // Paid: it was the valid quote. The core marks the order's CREATING rows FAILED and cancels their links.
      if (result.outcome === 'paid') await applyLinkPayment(row, result.link, deadline, undefined, actor)
      else await db.deliveryQuote.updateMany({ where: { id: row.id, state: 'CANCELLING' }, data: { state: 'CANCELLED', leaseUntil: null } })
    }
    // A buyer's cancel leaves CREATING rows to endOrder, which fails them and cancels their links: no Pay link goes out
    // seconds before the cancel (I-3).
    if (!adopt) return 'done'
    const token = randomUUID()
    const [taken] = await db.$queryRaw<DeliveryQuote[]>`UPDATE "DeliveryQuote"
      SET "leaseToken" = ${token}::uuid, "leaseUntil" = now() + interval '30 seconds'
      WHERE "orderId" = ${orderId}::uuid AND "state" = 'CREATING' AND "leaseUntil" <= now() RETURNING *`
    if (!taken) return await db.deliveryQuote.count({ where: { orderId, state: 'CREATING' } }) ? 'pending' : 'done'
    let link: ProviderLink | undefined
    try {
      link = await links.byReference(taken.referenceId, deadline)
    } catch {
      await endLease(taken)
      return 'pending'
    }
    if (!link) {
      await failRow(taken)
      return 'done'
    }
    if (adoptable(link, taken) && !await db.deliveryQuote.count({ where: { orderId, state: 'CANCELLING' } })) {
      const finished = await finish(taken, link, actor)
      if (finished.done) {
        const order = await db.commerceOrder.findUniqueOrThrow({ where: { id: orderId }, select: { customerId: true } })
        if (finished.fresh) await notify(finished.done, await buyer(order.customerId))
        return 'done'
      }
    } else {
      await failRow(taken)
    }
    // The order can't take this link: cancel it unless a row holds it. A paid answer goes through §4.
    return await cancelOrphan(link, deadline, actor) === 'unavailable' ? 'pending' : 'done'
  }

  // §4 steps 3–6 for a link Razorpay has just answered for; the payment id comes from that answer, never a webhook body.
  async function applyLinkPayment(row: DeliveryQuote, link: ProviderLink, deadline?: number, event?: CaptureEvent, actor = sweepActor()) {
    const captured = capturedOn(link)
    if (!captured.length) return 'waiting'
    const target: CaptureTarget = { orderId: row.orderId, quoteId: row.id, linkId: link.id }
    if (captured.length > 1) {
      // Every capture is recorded. The earliest binds the order's review row; the rest wait for refund (auditor I-a).
      const payments = []
      for (const item of captured) payments.push(await links.payment(item.payment_id, deadline))
      payments.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
      const outcome = await applyCapture(payments[0], event, 'MULTIPLE_CAPTURES', target, actor.uid)
      for (const extra of payments.slice(1)) await applyCapture(extra, undefined, 'MULTIPLE_CAPTURES', target, actor.uid)
      await cancelReferences(target.failed ?? [])
      return outcome
    }
    const payment = await links.payment(captured[0].payment_id, deadline)
    // Well-formed answers that fail a check go to review; only a malformed answer means "try again later" (L7).
    const checked = link.reference_id === row.referenceId && (row.linkId === null || row.linkId === link.id)
      && link.amount === row.totalPaise && link.amount_paid === row.totalPaise
      && payment.id === captured[0].payment_id && payment.status === 'captured' && payment.amount === row.totalPaise
      && payment.currency === 'INR'
    if (payment.status !== 'captured') return 'waiting'
    const outcome = await applyCapture(payment, event, checked ? undefined : 'AMOUNT_OR_CURRENCY', target, actor.uid)
    await cancelReferences(target.failed ?? [])
    return outcome
  }

  // Ends an open quote order (§5): heldUntil only moves earlier, so the window CHECK holds for a late event (M6).
  // CREATING rows are failed; the caller cancels their links after commit with `cancelReferences`. The buyer hears of
  // every end except their own cancel (§7).
  async function endOrder(tx: Prisma.TransactionClient, order: LockedOrder, state: 'EXPIRED' | 'CANCELLED', reason: string, tell = true,
    cancel?: 'customer' | 'not_deliverable' | 'customer_asked') {
    await tx.$executeRaw`UPDATE "CommerceOrder" SET "quoteState" = ${state}, "quoteEndReason" = ${reason},
      "heldUntil" = LEAST("heldUntil", ${new Date(now())}) WHERE "id" = ${order.id}::uuid`
    // Who cancelled, and when (docs/order-status-spec.md): the shop's "customer asked" is no longer read as the customer's own.
    if (cancel) {
      await tx.$executeRaw`UPDATE "CommerceOrder" SET "cancelledAt" = ${new Date(now())}, "cancelReason" = ${cancel}
        WHERE "id" = ${order.id}::uuid`
    }
    if (tell) await enqueueMessage(tx, order.id, 'WA_CLOSED')
    const creating = await tx.deliveryQuote.findMany({ where: { orderId: order.id, state: 'CREATING' }, select: { referenceId: true } })
    await tx.deliveryQuote.updateMany({ where: { orderId: order.id, state: 'CREATING' }, data: { state: 'FAILED' } })
    return creating.map(row => row.referenceId)
  }

  async function cancelReferences(references: string[]) {
    for (const reference of references) {
      const link = await links.byReference(reference).catch(() => undefined)
      if (link?.status === 'created') await cancelOrphan(link).catch(() => undefined)
    }
  }

  // A link that ended unpaid (§5, M9). Only the order's ACTIVE row matters to the order; the order itself ends at
  // heldUntil, not at expireBy, so a payment started just before expiry still counts (audit N1).
  async function endRow(row: DeliveryQuote, status: 'expired' | 'cancelled') {
    let failed: string[] = []
    await db.$transaction(async tx => {
      const order = await lockOrder(tx, row.orderId)
      const changed = await tx.deliveryQuote.updateMany({ where: { id: row.id, state: 'ACTIVE' },
        data: { state: status === 'expired' ? 'EXPIRED' : 'CANCELLED' } })
      if (changed.count && open(order) && now() >= order.heldUntil.getTime()) failed = await endOrder(tx, order, 'EXPIRED', 'LINK_EXPIRED')
    }, { isolationLevel: 'ReadCommitted' })
    await cancelReferences(failed)
  }

  // Re-fetches the link (or takes Razorpay's answer just given) and acts on it: paid → the core; expired or cancelled →
  // endRow, which changes the order only for its ACTIVE row (M9).
  async function settleRow(row: DeliveryQuote, linkId = row.linkId, deadline?: number, event?: CaptureEvent,
    actor = sweepActor(), known?: ProviderLink) {
    if (!linkId) return 'waiting'
    const link = known ?? await links.fetch(linkId, deadline)
    if (link.id !== linkId || link.reference_id !== row.referenceId) throw new Error('The link does not match its row.')
    if (link.status === 'paid' || link.status === 'partially_paid' || capturedOn(link).length) {
      return applyLinkPayment(row, link, deadline, event, actor)
    }
    if (link.status === 'expired' || link.status === 'cancelled') {
      await endRow(row, link.status)
      return 'expired'
    }
    return 'waiting'
  }

  // An UNVERIFIED capture (§4 bounded 503), re-verified by the sweep or /check: the core moves it to its final reason.
  async function verifyCapture(providerPaymentId: string, actor: Actor, deadline?: number) {
    const payment = await links.payment(providerPaymentId, deadline)
    if (payment.status !== 'captured') return 'waiting'
    if (payment.order_id && await db.commercePayment.count({ where: { providerOrderId: payment.order_id } })) {
      return applyCapture(payment, undefined, undefined, undefined, actor.uid)
    }
    const link = await links.byPayment(payment.id, deadline)
    const row = link && await db.deliveryQuote.findUnique({ where: { referenceId: link.reference_id } })
    return row ? applyLinkPayment(row, link, deadline, undefined, actor) : 'unknown'
  }

  // Admin and buyer cancels (§5). The ACTIVE link is cancelled at Razorpay first; a paid answer is applied instead.
  async function cancelOrder(orderId: string, reason: 'NOT_DELIVERABLE' | 'CUSTOMER_CANCELLED',
    who: { actor: Actor, version: number } | { customerUid: string }): Promise<Refusal | { status: 200 }> {
    const owned = 'customerUid' in who ? { customer: { firebaseUid: who.customerUid, status: 'ACTIVE' as const } } : {}
    const found = await db.commerceOrder.findFirst({ where: { id: orderId, ...owned },
      select: { quoteState: true, quoteVersion: true, paymentState: true } })
    if (!found) return refusal('ORDER_NOT_FOUND', 404)
    if (found.paymentState !== 'UNPAID') return refusal(found.quoteState ? 'ALREADY_PAID' : 'QUOTE_NOT_ALLOWED')
    if (found.quoteState !== 'AWAITING_QUOTE' && found.quoteState !== 'QUOTED') return refusal('QUOTE_NOT_ALLOWED')
    if ('version' in who && who.version !== found.quoteVersion) return refusal('VERSION_CONFLICT')
    await resolveUnfinished(orderId, undefined, undefined, !('customerUid' in who))
    const live = await db.deliveryQuote.findFirst({ where: { orderId, state: { in: ['ACTIVE', 'CANCELLING'] } } })
    if (live) {
      const result = await cancelLink(live.linkId!)
      if (result.outcome === 'paid') {
        await applyLinkPayment(live, result.link)
        return refusal('ALREADY_PAID')
      }
      if (result.outcome === 'unavailable') return refusal('PAYMENT_LINK_UNAVAILABLE', 503)
    }
    let failed: string[] = []
    const outcome = await db.$transaction(async tx => {
      const order = await lockOrder(tx, orderId)
      if (order.paymentState !== 'UNPAID') return refusal('ALREADY_PAID')
      if (!open(order)) return refusal('QUOTE_NOT_ALLOWED')
      if ('version' in who && who.version !== order.quoteVersion) return refusal('VERSION_CONFLICT')
      // A re-quote that finished after the cancel above has a link we haven't cancelled: refuse, and let the caller retry.
      if (await tx.deliveryQuote.count({ where: { orderId, state: { in: ['ACTIVE', 'CANCELLING'] }, ...(live && { id: { not: live.id } }) } })) {
        return refusal('VERSION_CONFLICT')
      }
      if (live) await tx.deliveryQuote.updateMany({ where: { id: live.id, state: { in: ['ACTIVE', 'CANCELLING'] } }, data: { state: 'CANCELLED', leaseUntil: null } })
      // A quote request between A and B finds its row FAILED and answers 409 (§5).
      failed = await endOrder(tx, order, 'CANCELLED', reason, 'actor' in who,
        'customerUid' in who ? 'customer' : reason === 'NOT_DELIVERABLE' ? 'not_deliverable' : 'customer_asked')
      if ('actor' in who) await audit(tx, who.actor, 'Delivery quote order cancelled', orderId, reason)
      return { status: 200 as const }
    }, { isolationLevel: 'ReadCommitted' })
    await cancelReferences(failed)
    return outcome
  }

  // Admin "Check payment" (§4): resolve, re-verify this order's UNVERIFIED captures, then ask Razorpay about the live link.
  async function check(orderId: string, actor: Actor): Promise<Refusal | { status: 200, data: { outcome: string } }> {
    if (!await db.commerceOrder.count({ where: { id: orderId, quoteState: { not: null } } })) return refusal('ORDER_NOT_FOUND', 404)
    try {
      await resolveUnfinished(orderId, undefined, actor)
      for (const capture of await db.commerceCapture.findMany({ where: { orderId, reason: 'UNVERIFIED' } })) {
        await verifyCapture(capture.providerPaymentId, actor)
      }
      const row = await db.deliveryQuote.findFirst({ where: { orderId, state: 'ACTIVE' } })
      if (row) await settleRow(row, row.linkId, undefined, undefined, actor)
    } catch (error) {
      // A database outage is the usual 503, not "Razorpay couldn't be reached" (I-5).
      if (isDependencyUnavailable(error)) throw error
      return refusal('PAYMENT_UNCONFIRMED', 503)
    }
    const order = await db.commerceOrder.findUniqueOrThrow({ where: { id: orderId }, select: { paymentState: true, quoteState: true } })
    const outcome = order.paymentState === 'PAID' ? 'paid' : order.paymentState === 'PAYMENT_REVIEW' ? 'review'
      : order.quoteState === 'EXPIRED' || order.quoteState === 'CANCELLED' || !await db.deliveryQuote.count({ where: { orderId, state: 'ACTIVE' } })
        && await db.deliveryQuote.count({ where: { orderId, state: 'EXPIRED' } }) ? 'expired' : 'waiting'
    return { status: 200, data: { outcome } }
  }

  // An open quote order past heldUntil with no live link (§4 Sweep, §5): NOT_CONFIRMED before any quote, else LINK_EXPIRED.
  async function expireOrder(orderId: string, quoteVersion: number, expiresAt: Date) {
    // One last look at the current link before the order ends (audit N1): a payment made before expireBy may not have
    // reached us. If Razorpay can't answer, the next sweep looks again, until expiresAt.
    const last = await db.deliveryQuote.findFirst({ where: { orderId, version: quoteVersion, linkId: { not: null } } })
    if (last) await settleRow(last).catch(error => { if (now() < expiresAt.getTime()) throw error })
    let failed: string[] = []
    await db.$transaction(async tx => {
      const order = await lockOrder(tx, orderId)
      if (!open(order) || now() < order.heldUntil.getTime()) return
      if (await tx.deliveryQuote.count({ where: { orderId, state: { in: ['ACTIVE', 'CANCELLING'] } } })) return
      failed = await endOrder(tx, order, 'EXPIRED', order.quoteState === 'AWAITING_QUOTE' ? 'NOT_CONFIRMED' : 'LINK_EXPIRED')
    }, { isolationLevel: 'ReadCommitted' })
    await cancelReferences(failed)
  }

  // Every 5 minutes where the quote routes mount (§4 Sweep, §13): batches of 10 claimed with SKIP LOCKED, then one
  // order at a time, so one bad order can't jam the batch (M6).
  async function sweep(batch = 10) {
    const instant = new Date(now())
    const counts = { orders: 0, ended: 0, verified: 0, closed: 0, courierPaid: 0, courierDueAgain: 0, failed: 0 }
    const due = await db.$queryRaw<{ orderId: string }[]>`
      WITH due AS (
        -- SKIP LOCKED is on the order row, which is always locked before its quote rows (auditor checklist).
        SELECT q."id" FROM "DeliveryQuote" q JOIN "CommerceOrder" o ON o."id" = q."orderId"
        WHERE (q."state" IN ('CREATING', 'CANCELLING') AND q."leaseUntil" <= now())
          OR (q."state" = 'ACTIVE' AND (q."lastCheckedAt" IS NULL OR q."lastCheckedAt" <= ${new Date(instant.getTime() - activeCheckEvery)}
            OR (q."expireBy" <= ${instant} AND q."lastCheckedAt" < q."expireBy")))
        ORDER BY q."lastCheckedAt" NULLS FIRST, q."id" LIMIT ${batch} FOR UPDATE OF o SKIP LOCKED
      )
      UPDATE "DeliveryQuote" AS quote SET "lastCheckedAt" = ${instant} FROM due WHERE quote."id" = due."id"
      RETURNING quote."orderId"`
    for (const orderId of new Set(due.map(row => row.orderId))) {
      counts.orders++
      try {
        if (await resolveUnfinished(orderId) === 'pending') continue
        const row = await db.deliveryQuote.findFirst({ where: { orderId, state: 'ACTIVE' } })
        if (row) await settleRow(row)
      } catch {
        counts.failed++
      }
    }
    const ending = await db.commerceOrder.findMany({ where: { quoteState: { in: ['AWAITING_QUOTE', 'QUOTED'] }, paymentState: 'UNPAID',
      heldUntil: { lte: instant }, quotes: { none: { state: { in: ['ACTIVE', 'CANCELLING', 'CREATING'] } } } },
    orderBy: { heldUntil: 'asc' }, take: batch, select: { id: true, quoteVersion: true, expiresAt: true } })
    for (const order of ending) {
      try {
        await expireOrder(order.id, order.quoteVersion, order.expiresAt)
        counts.ended++
      } catch {
        counts.failed++
      }
    }
    const unverified = await db.commerceCapture.findMany({ where: { reason: 'UNVERIFIED',
      recordedAt: { gt: new Date(instant.getTime() - unverifiedFor) } }, orderBy: { recordedAt: 'asc' }, take: batch })
    for (const capture of unverified) {
      try {
        await verifyCapture(capture.providerPaymentId, sweepActor())
        counts.verified++
      } catch {
        counts.failed++
      }
    }
    if (closing) await closeLinks(batch, counts)
    // Open courier links: a paid one is found here too when its webhook never came.
    // shortcut: 10 at random, and an expired link stays in the draw; add a last-checked time when hundreds are open.
    const couriers = await db.$queryRaw<{ linkId: string }[]>`SELECT "deliveryLinkId" AS "linkId" FROM "CommerceOrder"
      WHERE "deliveryChargeStatus" = 'SENT' AND "deliveryLinkId" IS NOT NULL ORDER BY random() LIMIT ${batch}`
    for (const { linkId } of couriers) {
      try {
        if (await deliveryLinkEvent(linkId, Date.now() + 10_000) === 'paid') counts.courierPaid++
      } catch {
        counts.failed++
      }
    }
    // Courier charges sent back in the last 14 days; not in the first hour, when Razorpay's list may not show the refund yet.
    // Only refunds this server made (the audit row ends with their ID): one made by hand may have gone back outside Razorpay.
    // shortcut: 10 at random each round; add a last-checked time when hundreds go back in two weeks.
    const sentBack = await db.$queryRaw<{ id: string, linkId: string, charge: number, refundedAt: Date }[]>`
      SELECT "id", "deliveryLinkId" AS "linkId", "deliveryChargePaise" AS "charge", "deliveryRefundedAt" AS "refundedAt" FROM "CommerceOrder"
      WHERE "deliveryRefundedAt" BETWEEN ${new Date(instant.getTime() - 14 * 86_400_000)} AND ${new Date(instant.getTime() - 3_600_000)}
        AND "deliveryLinkId" IS NOT NULL AND "deliveryChargePaise" IS NOT NULL
        AND (SELECT a."detail" FROM "AdminAuditEvent" a WHERE a."action" = 'Courier charge refunded' AND a."reference" = "CommerceOrder"."id"::text
          ORDER BY a."occurredAt" DESC, a."id" DESC LIMIT 1) ~ 'rfnd_[A-Za-z0-9]+$'
      ORDER BY random() LIMIT ${batch}`
    for (const order of sentBack) {
      try {
        if (await recheckCourierRefund(order)) counts.courierDueAgain++
      } catch {
        counts.failed++
      }
    }
    return counts
  }

  // CHECKOUT_MODE=closing (payments-golive-spec §3.3): each ACTIVE link is cancelled at Razorpay; a paid answer is applied
  // as any other, and the order then ends at its heldUntil like every order with no live link.
  // shortcut: 10 per sweep, least recently tried first, so a link Razorpay keeps refusing goes to the back; fine at a shop's volume.
  async function closeLinks(batch: number, counts: { closed: number, failed: number }) {
    const rows = await db.deliveryQuote.findMany({ where: { state: 'ACTIVE' },
      orderBy: [{ lastCheckedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], take: batch })
    for (const row of rows) {
      let failed = false
      try {
        const result = await cancelLink(row.linkId!)
        if (result.outcome === 'paid') await applyLinkPayment(row, result.link)
        else if (result.outcome === 'dead') {
          await settleRow(row)
          counts.closed++
        } else failed = true
      } catch {
        failed = true
      }
      // A link that failed goes to the back of the next closing sweep.
      if (failed) {
        counts.failed++
        await db.deliveryQuote.update({ where: { id: row.id }, data: { lastCheckedAt: new Date(now()) } }).catch(() => {})
      }
    }
  }

  // A webhook for one of our links (§4): resolve the order's unfinished rows first, then the re-fetched link decides.
  async function linkEvent(row: DeliveryQuote, linkId: string, deadline: number, event: CaptureEvent, known?: ProviderLink) {
    const actor = systemActor('payment-webhook')
    if (await resolveUnfinished(row.orderId, deadline, actor) === 'pending') return 'pending'
    const current = await db.deliveryQuote.findUniqueOrThrow({ where: { id: row.id } })
    return settleRow(current, linkId, deadline, event, actor, known)
  }

  // The courier charge for a PAID order (owner, 22 Dec): the shop types what the courier asks; the buyer pays it plus 3 %, rounded
  // up to the rupee, on a Payment Link of its own that never touches the sweets payment. The order row stays locked while
  // Razorpay answers, so two senders can't leave two open links.
  async function deliveryCharge(orderId: string, courierRupees: number, actor: Actor): Promise<Refusal | { status: 200, data: unknown }> {
    const courierPaise = courierRupees * 100
    const amountPaise = Math.ceil(courierRupees * 103 / 100) * 100
    try {
      return await db.$transaction(async tx => {
        const [order] = await tx.$queryRaw<{ paymentState: string, cancelledAt: Date | null, deliveryPaise: number, deliveryChargeStatus: string, deliveryLinkId: string | null }[]>`
          SELECT "paymentState"::text AS "paymentState", "cancelledAt", "deliveryPaise", "deliveryChargeStatus"::text AS "deliveryChargeStatus", "deliveryLinkId"
          FROM "CommerceOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        if (!order) return refusal('ORDER_NOT_FOUND', 404)
        if (order.paymentState !== 'PAID') return refusal('NOT_PAID')
        if (order.cancelledAt) return refusal('ORDER_CANCELLED')
        if (await refundedInFull(tx, orderId)) return refusal('ORDER_REFUNDED')
        // Paid on a courier link, or already part of the order's own payment.
        if (order.deliveryChargeStatus === 'PAID' || order.deliveryPaise > 0) return refusal('DELIVERY_ALREADY_PAID')
        const deadline = Date.now() + 10_000
        if (order.deliveryLinkId) {
          // A link that can't be cancelled is read back: paid means done, expired or cancelled means a new one may go out.
          const old = await links.cancel(order.deliveryLinkId, deadline).catch(() => links.fetch(order.deliveryLinkId!, deadline))
          if (old.status === 'paid') {
            await tx.commerceOrder.update({ where: { id: orderId }, data: { deliveryChargeStatus: 'PAID', deliveryPaidAt: new Date(now()) } })
            return refusal('DELIVERY_ALREADY_PAID')
          }
          if (old.status !== 'cancelled' && old.status !== 'expired') throw new Error('The open courier link was not cancelled.')
        }
        const link = await links.create({ amountPaise, referenceId: 'dc-' + randomUUID().replaceAll('-', ''), orderId, version: 0,
          expireBy: new Date(now() + 7 * 86_400_000), description: 'Courier charge for your sweets order', customer: { name: 'Customer' } }, deadline, 8_000)
        if (link.amount !== amountPaise || !trustedShortUrl(link.short_url)) throw new Error('The courier link does not match.')
        await tx.commerceOrder.update({ where: { id: orderId }, data: { deliveryChargePaise: amountPaise, deliveryLinkId: link.id,
          deliveryLinkUrl: link.short_url, deliveryChargeStatus: 'SENT' } })
        await audit(tx, actor, 'Delivery charge sent', orderId, 'courier ₹' + courierRupees + ', buyer pays ' + amountPaise + ' paise')
        return { status: 200 as const, data: { courierPaise, amountPaise, shortUrl: link.short_url, status: 'SENT' } }
      }, { maxWait: 5_000, timeout: 20_000 })
    } catch (error) {
      const words = providerWords(error)
      console.warn(JSON.stringify({ event: 'delivery_charge_failed', orderId, status: providerStatus(error) ?? null,
        reason: error instanceof Error ? error.name : null, words: words?.replace(/\d/g, '#') ?? null }))
      return { ...refusal('PAYMENT_LINK_UNAVAILABLE', 503), words }
    }
  }

  // A webhook for a courier link, or the sweep: Razorpay's own state, read back, marks it PAID once ('paid' for the caller that did).
  // null = not a courier link of ours.
  async function deliveryLinkEvent(id: string, deadline: number) {
    const order = await db.commerceOrder.findUnique({ where: { deliveryLinkId: id },
      select: { id: true, deliveryChargeStatus: true, deliveryChargePaise: true } })
    if (!order) return null
    if (order.deliveryChargeStatus === 'PAID') return 'done' as const
    const link = await links.fetch(id, deadline)
    if (link.status === 'created' || link.status === 'partially_paid') return 'waiting' as const
    if (link.status !== 'paid') return 'done' as const
    if (link.currency !== 'INR' || link.amount_paid !== order.deliveryChargePaise) {
      console.warn(JSON.stringify({ event: 'delivery_charge_mismatch', orderId: order.id }))
      return 'done' as const
    }
    // NONE too: a payment that reached Razorpay just before we closed the link still counts, and is shown for refund.
    const { count } = await db.commerceOrder.updateMany({ where: { id: order.id, deliveryLinkId: id, deliveryChargeStatus: { not: 'PAID' } },
      data: { deliveryChargeStatus: 'PAID', deliveryPaidAt: new Date(now()) } })
    return count ? 'paid' as const : 'done' as const
  }

  // While an admin watches the order list: asks Razorpay now instead of waiting for the sweep. true when one became paid.
  // Never throws: the sweep asks again. Each link at most once in 15 seconds, however many admins watch.
  const askedAt = new Map<string, number>()
  async function askCharges(linkIds: string[]) {
    const at = now()
    for (const [id, asked] of askedAt) if (at - asked >= 15_000) askedAt.delete(id)
    const due = linkIds.filter(id => !askedAt.has(id)).slice(0, 10)
    for (const id of due) askedAt.set(id, at)
    const results = await Promise.allSettled(due.map(id => deliveryLinkEvent(id, Date.now() + 2_000)))
    return results.some(result => result.status === 'fulfilled' && result.value === 'paid')
  }

  // After a refund of the order's own payment: once it is refunded in full or cancelled, an open courier link is cancelled, so nobody
  // pays for a delivery that won't happen. Best effort: a failure is logged, and the link still expires after 7 days.
  // The link id and charge stay on the order, so a payment that raced the cancel still reads as paid.
  async function closeCourierLink(orderId: string, actor: Actor) {
    try {
      await db.$transaction(async tx => {
        const [order] = await tx.$queryRaw<{ cancelledAt: Date | null, deliveryChargeStatus: string, deliveryLinkId: string | null }[]>`
          SELECT "cancelledAt", "deliveryChargeStatus"::text AS "deliveryChargeStatus", "deliveryLinkId"
          FROM "CommerceOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        if (order?.deliveryChargeStatus !== 'SENT' || !order.deliveryLinkId || !(order.cancelledAt || await refundedInFull(tx, orderId))) return
        const linkId = order.deliveryLinkId
        const deadline = Date.now() + 10_000
        const link = await links.cancel(linkId, deadline).catch(() => links.fetch(linkId, deadline))
        if (link.status === 'paid') {
          // Paid just before the refund: recorded as paid, so the admin is told to refund it too.
          await tx.commerceOrder.update({ where: { id: orderId }, data: { deliveryChargeStatus: 'PAID', deliveryPaidAt: new Date(now()) } })
          return
        }
        if (link.status !== 'cancelled' && link.status !== 'expired') throw new Error('The courier link is still open.')
        await tx.commerceOrder.update({ where: { id: orderId }, data: { deliveryChargeStatus: 'NONE', deliveryLinkUrl: null } })
        await audit(tx, actor, 'Courier link cancelled', orderId, order.cancelledAt ? 'order cancelled' : 'order refunded in full')
      }, { maxWait: 5_000, timeout: 20_000 })
    } catch (error) {
      console.warn(JSON.stringify({ event: 'courier_link_not_cancelled', orderId, status: providerStatus(error) ?? null }))
    }
  }

  // The one payment of a courier link and how much of it is not back yet, read from Razorpay. null: the link doesn't show exactly one
  // payment of this amount, so nothing may be sent.
  async function courierPayment(linkId: string, charge: number, deadline: number) {
    const link = await links.fetch(linkId, deadline)
    const taken = (status: string) => status === 'captured' || status === 'refunded'
    const paid = (link.payments ?? []).filter(item => item.plink_id === link.id && taken(item.status))
    if (link.id !== linkId || link.status !== 'paid' || link.currency !== 'INR' || link.amount_paid !== charge || paid.length !== 1) return null
    const payment = await links.payment(paid[0].payment_id, deadline)
    if (payment.id !== paid[0].payment_id || payment.amount !== charge || payment.currency !== 'INR' || !taken(payment.status)) return null
    const refunds = await links.refunds(payment.id, deadline)
    return { id: payment.id, refunds, left: charge - refunds.reduce((sum, refund) => sum + (refund.status === 'failed' ? 0 : refund.amount), 0) }
  }

  // Razorpay can still fail a refund it took. Then less than the charge is back, and it shows as due again; no money is sent here.
  async function recheckCourierRefund(order: { id: string, linkId: string, charge: number, refundedAt: Date }) {
    const payment = await courierPayment(order.linkId, order.charge, Date.now() + 10_000)
    if (!payment) throw new Error('The courier link does not show this one payment.')
    if (payment.left <= 0) return false
    return db.$transaction(async tx => {
      const { count } = await tx.commerceOrder.updateMany({ where: { id: order.id, deliveryRefundedAt: order.refundedAt }, data: { deliveryRefundedAt: null } })
      if (count) await audit(tx, sweepActor(), 'Courier refund came back', order.id, `₹${rupees(payment.left)} of ₹${rupees(order.charge)} is not back`)
      return count > 0
    })
  }

  // Sends a paid courier charge back to the customer, whole, when it is due (courierRefundDue). Razorpay's own list decides what is
  // still missing, so a lost answer or a refund made by hand there is never paid again. Nothing is saved until Razorpay has taken the
  // refund. Never throws: a cancel must not fail because of it, and the charge then stays due for the admin's button.
  async function refundCourier(orderId: string, actor: Actor): Promise<Refusal | { status: 200, data: { courierRefundedAt: Date, courierRefundId: string | null } }> {
    let code = 'COURIER_REFUND_UNCONFIRMED'
    try {
      return await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "CommerceOrder" WHERE "id" = ${orderId}::uuid FOR UPDATE`
        const order = await tx.commerceOrder.findUnique({ where: { id: orderId }, select: { paymentState: true, totalPaise: true, cancelledAt: true,
          cancelRefundPaise: true, dispatchedAt: true, deliveryChargeStatus: true, deliveryChargePaise: true, deliveryPaidAt: true,
          deliveryRefundedAt: true, deliveryLinkId: true, refunds: ownRefunds } })
        if (!order) return refusal('NOT_FOUND', 404)
        if (order.deliveryRefundedAt) return { status: 200 as const, data: { courierRefundedAt: order.deliveryRefundedAt, courierRefundId: null } }
        if (!courierRefundDue(order)) return refusal('NOT_DUE')
        const charge = order.deliveryChargePaise!
        // Shorter than the transaction's own 20 s.
        const deadline = Date.now() + 14_000
        const payment = await courierPayment(order.deliveryLinkId!, charge, deadline)
        if (!payment) {
          code = 'COURIER_REFUND_FAILED'
          throw new Error('The courier link does not show this one payment.')
        }
        const { id: paymentId, refunds, left } = payment
        let refundId: string | null = null
        let detail = `₹${rupees(charge)}, already back in Razorpay`
        if (left > 0) {
          // The same receipt until Razorpay itself reports that refund as failed.
          const ours = 'dc-' + orderId.replaceAll('-', '') + '-'
          const receipt = ours + refunds.filter(refund => refund.status === 'failed' && refund.receipt?.startsWith(ours)).length
          const refund = await links.refund(paymentId, left, receipt, deadline).catch(error => {
            if (providerStatus(error) === 400) code = 'COURIER_REFUND_FAILED'
            throw error
          })
          if (refund.payment_id !== paymentId || refund.amount !== left || refund.currency !== 'INR' || refund.receipt !== receipt) throw new Error('The refund does not match.')
          if (refund.status === 'failed') {
            code = 'COURIER_REFUND_FAILED'
            throw new Error('Razorpay could not make the refund.')
          }
          refundId = refund.id
          detail = `₹${rupees(left)}${left === charge ? '' : ` of ₹${rupees(charge)}`}, ${refund.id}`
        }
        const at = new Date(now())
        await tx.commerceOrder.update({ where: { id: orderId }, data: { deliveryRefundedAt: at } })
        await audit(tx, actor, 'Courier charge refunded', orderId, detail)
        return { status: 200 as const, data: { courierRefundedAt: at, courierRefundId: refundId } }
      }, { maxWait: 5_000, timeout: 20_000 })
    } catch (error) {
      console.warn(JSON.stringify({ event: 'courier_refund_failed', orderId, code, status: providerStatus(error) ?? null }))
      return code === 'COURIER_REFUND_FAILED' ? { ...refusal(code), words: providerWords(error)?.replace(/\d/g, '#') } : refusal(code, 503)
    }
  }

  return { requestQuote, resend, resolveUnfinished, applyLinkPayment, linkEvent, verifyCapture, cancelOrder, check, sweep, deliveryCharge,
    deliveryLinkEvent, askCharges, closeCourierLink, refundCourier }
}
export type DeliveryQuoteService = ReturnType<typeof deliveryQuoteService>

// The order's own payment refunded in full: requested refunds that have not failed cover the order total.
export async function refundedInFull(tx: Prisma.TransactionClient, orderId: string) {
  const [row] = await tx.$queryRaw<{ full: boolean }[]>`
    SELECT COALESCE(SUM(r."amountPaise"), 0) >= o."totalPaise" AS "full" FROM "CommerceOrder" o
    LEFT JOIN "CommerceRefund" r ON r."orderId" = o."id" AND r."providerPaymentId" IS NULL AND r."state" <> 'FAILED'
    WHERE o."id" = ${orderId}::uuid GROUP BY o."totalPaise"`
  return row?.full === true
}
