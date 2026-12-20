import type { Prisma } from '../generated/prisma/client.js'
import { PAY_GRACE } from '../deliveryQuotes.js'
import type { AdminOrderStageFields, CancelReason, CustomerOrderStageFields, OrderStage } from '../../shared/orderStages.js'

// What the stage needs from an order row: the live quote rows (state ACTIVE), the payment row and, for admin reads, the account.
export type StageRow = {
  paymentState: 'UNPAID' | 'PAID' | 'PAYMENT_REVIEW'
  paidAt: Date | null
  dispatchedAt: Date | null
  quoteState: string | null
  quoteEndReason: string | null
  heldUntil: Date
  expiresAt: Date
  quotes: { expireBy: Date }[]
  payment: { reportedAt: Date | null; failedAt: Date | null; reviewReason: string | null } | null
}

// The shipped status of an unpaid order and its quote view (docs/delivery-quotes-spec.md §9, §11), unchanged.
export function quoteView<Quote extends { expireBy: Date }>(
  order: Pick<StageRow, 'paymentState' | 'quoteState' | 'heldUntil' | 'expiresAt'> & { quotes: Quote[] }, now: number) {
  // Only a live link is shown; an ACTIVE row past expireBy waits for the sweep. Never a dead Pay link.
  const active = order.paymentState === 'UNPAID' ? order.quotes.find(quote => quote.expireBy.getTime() > now) : undefined
  // From a quoted order's expireBy (its heldUntil less PAY_GRACE) the buyer reads "The payment link expired", though a
  // payment started before then still counts until heldUntil (audit N1).
  const linkExpired = order.quoteState === 'QUOTED' && order.paymentState === 'UNPAID' && !active
    && now >= order.heldUntil.getTime() - PAY_GRACE
  // An open quote order with no live link waits for the shop's charge until heldUntil.
  const waiting = (order.quoteState === 'AWAITING_QUOTE' || order.quoteState === 'QUOTED') && order.paymentState === 'UNPAID'
    && !active && !linkExpired && order.heldUntil.getTime() > now
  const status = order.paymentState !== 'UNPAID' ? order.paymentState
    : order.quoteState === 'CANCELLED' || order.quoteState === 'EXPIRED' ? order.quoteState
    : order.quoteState ? (active ? 'AWAITING_PAYMENT' : waiting ? 'AWAITING_QUOTE' : 'EXPIRED')
    : order.expiresAt.getTime() <= now ? 'EXPIRED' : order.heldUntil.getTime() <= now ? 'HOLD_EXPIRED' : 'AWAITING_PAYMENT'
  return { active, linkExpired, waiting, status }
}

// One stage per order, from stored data and the server clock only (docs/order-status-spec.md §1). The checks run in the
// precedence order: sent, confirmed, review, processing, cancelled, timed_out, awaiting_quote, pending.
export function orderStage(order: StageRow, now: number): OrderStage {
  if (order.paymentState === 'PAID') return order.dispatchedAt ? 'sent' : 'confirmed'
  if (order.paymentState === 'PAYMENT_REVIEW') return 'review'
  if (order.payment?.reportedAt) return 'processing'
  const { status } = quoteView(order, now)
  return status === 'CANCELLED' ? 'cancelled' : status === 'AWAITING_QUOTE' ? 'awaiting_quote'
    : status === 'AWAITING_PAYMENT' ? 'pending' : 'timed_out'
}

// A capture after the hold ended goes to review; the page then says the shop will refund it.
const closedReasons = new Set(['HOLD_EXPIRED', 'CANCELLED'])

export function customerStageFields(order: StageRow, now: number): CustomerOrderStageFields {
  const stage = orderStage(order, now)
  return {
    stage,
    lastPayment: stage === 'pending' && order.payment?.failedAt ? 'failed' : null,
    afterClose: stage === 'review' && closedReasons.has(order.payment?.reviewReason ?? ''),
    cancelledAt: null,
  }
}

// A shop cancel "because the customer asked" is stored as the customer's own cancel, so both read as `customer`.
const cancelReason = (stored: string | null): CancelReason => stored === 'NOT_DELIVERABLE' ? 'not_deliverable' : 'customer'

export function adminStageFields(order: StageRow & { customer: { firebaseUid: string; name: string | null; email: string | null } },
  // Times stay Dates here; JSON sends them as the ISO strings the shared type describes.
  now: number): Omit<AdminOrderStageFields, 'paidAt' | 'sentAt'> & { paidAt: Date | null; sentAt: Date | null } {
  const { stage, lastPayment } = customerStageFields(order, now)
  return {
    stage, lastPayment,
    account: { uid: order.customer.firebaseUid, name: order.customer.name, email: order.customer.email },
    paidAt: order.paidAt, sentAt: order.dispatchedAt,
    cancel: order.quoteState === 'CANCELLED' ? { at: null, reason: cancelReason(order.quoteEndReason) } : null,
  }
}

// The admin list's stage filter as a database condition, so paging stays right. It must pick exactly the orders
// orderStage names at `now` (server/orderStages.test.mjs checks the two against each other).
export function stageWhere(stage: OrderStage, now: number): Prisma.CommerceOrderWhereInput {
  const at = new Date(now)
  const reported: Prisma.CommerceOrderWhereInput = { payment: { is: { reportedAt: { not: null } } } }
  const open: Prisma.CommerceOrderWhereInput = { AND: [{ paymentState: 'UNPAID' }, { NOT: reported }] }
  const liveLink: Prisma.CommerceOrderWhereInput = { quotes: { some: { state: 'ACTIVE', expireBy: { gt: at } } } }
  const cancelled: Prisma.CommerceOrderWhereInput = { quoteState: 'CANCELLED' }
  const waiting: Prisma.CommerceOrderWhereInput = { AND: [{ NOT: liveLink }, { OR: [
    { quoteState: 'AWAITING_QUOTE', heldUntil: { gt: at } },
    { quoteState: 'QUOTED', heldUntil: { gt: new Date(now + PAY_GRACE) } },
  ] }] }
  const payable: Prisma.CommerceOrderWhereInput = { OR: [
    { quoteState: null, heldUntil: { gt: at }, expiresAt: { gt: at } },
    { AND: [{ quoteState: { not: null } }, { quoteState: { notIn: ['CANCELLED', 'EXPIRED'] } }, liveLink] },
  ] }
  switch (stage) {
    case 'sent': return { paymentState: 'PAID', dispatchedAt: { not: null } }
    case 'confirmed': return { paymentState: 'PAID', dispatchedAt: null }
    case 'review': return { paymentState: 'PAYMENT_REVIEW' }
    case 'processing': return { AND: [{ paymentState: 'UNPAID' }, reported] }
    case 'cancelled': return { AND: [open, cancelled] }
    case 'awaiting_quote': return { AND: [open, waiting] }
    case 'pending': return { AND: [open, payable] }
    case 'timed_out': return { AND: [open, { NOT: [cancelled, waiting, payable] }] }
  }
}

// payment.failed keeps only a code from this list (M1), never Razorpay's description, bank text or payment details.
const failureCodes: Record<string, string> = {
  payment_cancelled: 'cancelled', payment_timed_out: 'timed_out',
  authentication_failed: 'authentication', incorrect_otp: 'authentication', incorrect_pin: 'authentication',
  card_declined: 'declined', payment_declined: 'declined', payment_risk_check_failed: 'declined',
  insufficient_funds: 'insufficient_funds', bank_technical_error: 'bank_error', gateway_technical_error: 'bank_error',
}
export function failureCode(reason: unknown, code: unknown) {
  if (typeof reason === 'string' && Object.hasOwn(failureCodes, reason)) return failureCodes[reason]
  return code === 'GATEWAY_ERROR' ? 'bank_error' : 'other'
}
