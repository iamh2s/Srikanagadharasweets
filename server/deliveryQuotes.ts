import { createHash } from 'node:crypto'
import { z } from 'zod'

// Delivery quotes (docs/delivery-quotes-spec.md §2, §3): when the parcel goes out and how long its payment link lives.
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const istOffset = 330 * minute
export const SOON_SEND_DELAY = 30 * minute
export const SOON_LINK_TTL = hour
// The start of the afternoon slot in delivery.ts deliverySlots: the shop's afternoon dispatch, before its 15:00 cutoff.
export const DATE_SEND_HOUR_IST = 14
export const DATE_SEND_LEAD = 2 * hour
export const DATE_LINK_TTL_MAX = day
// Razorpay's minimum for expire_by.
export const LINK_TTL_MIN = 15 * minute
// heldUntil = expireBy + PAY_GRACE, for a payment started just before the link expires; expiresAt = expireBy + ORDER_TAIL.
export const PAY_GRACE = 10 * minute
export const ORDER_TAIL = 30 * minute
// An order waiting for its charge holds stock for QUOTE_HOLD; a customer has at most QUOTE_LIMIT such orders open.
export const QUOTE_HOLD = day
export const QUOTE_LIMIT = 2
export const MAX_QUOTES_PER_ORDER = 20
export const MAX_NOTIFY_PER_VERSION = 3

// The one place an order's amounts are worked out (docs/coupon-codes-spec.md): a coupon comes off the sweets only, rounded
// as special offers are, then delivery is added. A checkout's payment and a quote's link both charge this total; a quote
// order has no delivery (null) until the shop sets it.
// offerPaise: the offer boxes' part of the subtotal, which the coupon never discounts (R19).
export function orderAmounts(subtotalPaise: number, percentOff: number | null, deliveryPaise: number | null, offerPaise = 0) {
  const eligiblePaise = subtotalPaise - offerPaise
  const sweetsPaise = percentOff === null ? eligiblePaise : Math.round(eligiblePaise * (100 - percentOff) / 100)
  return { discountPaise: eligiblePaise - sweetsPaise, totalPaise: sweetsPaise + offerPaise + (deliveryPaise ?? 0) }
}

export const quoteInput = z.strictObject({
  deliveryPaise: z.number().int().min(0).max(500_000),
  send: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('SOON') }),
    z.strictObject({ kind: z.literal('DATE'), date: z.iso.date() }),
  ]),
  version: z.number().int().min(0).max(MAX_QUOTES_PER_ORDER),
})
export type QuoteInput = z.infer<typeof quoteInput>

// The Idempotency-Key is bound to this hash: the same key with any other field is QUOTE_CHANGED.
export const quoteIntentHash = ({ deliveryPaise, send, version }: QuoteInput) => createHash('sha256')
  .update(JSON.stringify([deliveryPaise, send.kind, send.kind === 'DATE' ? send.date : null, version])).digest('hex')

const istDate = (instant: number) => new Date(instant + istOffset).toISOString().slice(0, 10)
const istDay = (instant: number) => Date.parse(istDate(instant))
const longDate = (date: string) => new Date(date).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const soonText = 'today, within 30 minutes'
// Razorpay takes expire_by in whole Unix seconds.
const seconds = (instant: number) => new Date(Math.floor(instant / 1000) * 1000)

// Null for a date outside tomorrow to 30 days ahead, by the IST calendar.
export function sendPlan(send: QuoteInput['send'], now: number) {
  if (send.kind === 'SOON') {
    return { sendAt: new Date(now + SOON_SEND_DELAY), expireBy: seconds(now + SOON_LINK_TTL), sendText: soonText }
  }
  const date = Date.parse(send.date)
  const today = istDay(now)
  if (!(date >= today + day && date <= today + 30 * day)) return null
  const sendAt = date + DATE_SEND_HOUR_IST * hour - istOffset
  return { sendAt: new Date(sendAt), expireBy: seconds(Math.max(now + LINK_TTL_MIN, Math.min(now + DATE_LINK_TTL_MAX, sendAt - DATE_SEND_LEAD))),
    sendText: 'on ' + longDate(send.date) }
}

// A stored quote's send choice and the phrase the buyer reads, as the admin chose them.
// What an unpaid order's buyer was charged anyway (§5): null when no capture was recorded, so "Nothing was charged"
// holds; otherwise the captured total, and whether processed refunds cover all of it.
export const chargeSelect = { select: { amountPaise: true, refunds: { select: { amountPaise: true, state: true } } } } as const
export function endedCharge(paymentState: string, captures: { amountPaise: number, refunds: { amountPaise: number, state: string }[] }[]) {
  if (paymentState !== 'UNPAID' || !captures.length) return null
  const sum = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0)
  const amountPaise = sum(captures.map(capture => capture.amountPaise))
  const refundedPaise = sum(captures.flatMap(capture => capture.refunds).filter(refund => refund.state === 'PROCESSED').map(refund => refund.amountPaise))
  return { amountPaise, refunded: refundedPaise >= amountPaise }
}

export function storedSend({ sendKind, sendAt }: { sendKind: string, sendAt: Date }) {
  const date = istDate(sendAt.getTime())
  return sendKind === 'SOON' ? { send: { kind: 'SOON' as const }, sendText: soonText }
    : { send: { kind: 'DATE' as const, date }, sendText: 'on ' + longDate(date) }
}
