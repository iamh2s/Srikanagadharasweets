import type { Prisma } from '../generated/prisma/client.js'
import { PAY_GRACE } from '../deliveryQuotes.js'
import type { AdminOrderStageFields, AdminRefund, CancelReason, CustomerOrderStageFields, OrderMoney, OrderStage } from '../../shared/orderStages.js'

// What the stage needs from an order row: the live quote rows (state ACTIVE), the payment row and, for admin reads, the account.
export type StageRow = {
  paymentState: 'UNPAID' | 'PAID' | 'PAYMENT_REVIEW'
  paidAt: Date | null
  dispatchedAt: Date | null
  deliveredAt: Date | null
  quoteState: string | null
  quoteEndReason: string | null
  cancelledAt: Date | null
  cancelReason: string | null
  heldUntil: Date
  expiresAt: Date
  quotes: { expireBy: Date }[]
  captures: unknown[]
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

// One stage per order, from stored data and the server clock only (docs/order-status-spec.md §1), in the precedence
// order: delivered, sent, confirmed, review, processing, cancelled, timed_out, awaiting_quote, pending. A paid order that an admin
// cancelled is cancelled, sent or not.
export function orderStage(order: StageRow, now: number): OrderStage {
  if (order.paymentState === 'PAID') return order.cancelledAt ? 'cancelled' : order.deliveredAt ? 'delivered' : order.dispatchedAt ? 'sent' : 'confirmed'
  if (order.paymentState === 'PAYMENT_REVIEW') return 'review'
  const { status } = quoteView(order, now)
  const closed = order.cancelledAt || status === 'CANCELLED' ? 'cancelled' : status === 'AWAITING_QUOTE' ? 'awaiting_quote'
    : status === 'AWAITING_PAYMENT' ? 'pending' : 'timed_out'
  // Money recorded on an order that has ended (a quote link paid after its cancel or expiry, kept for refund: Q1).
  if ((closed === 'cancelled' || closed === 'timed_out') && order.captures.length) return 'review'
  return order.payment?.reportedAt ? 'processing' : closed
}

// A capture after the hold ended or after a cancel goes to review; the page then says the shop will refund it.
const closedReasons = new Set(['HOLD_EXPIRED', 'CANCELLED'])

export function customerStageFields(order: StageRow, now: number)
  : Omit<CustomerOrderStageFields, 'cancelledAt'> & { cancelledAt: Date | null } {
  const stage = orderStage(order, now)
  return {
    stage,
    lastPayment: stage === 'pending' && order.payment?.failedAt ? 'failed' : null,
    afterClose: stage === 'review' && (order.paymentState === 'UNPAID' || closedReasons.has(order.payment?.reviewReason ?? '')),
    cancelledAt: order.cancelledAt,
  }
}

type MoneyRow = Pick<StageRow, 'paymentState' | 'cancelledAt'> & { totalPaise: number, cancelRefundPaise: number | null,
  refunds: Pick<AdminRefund, 'amountPaise' | 'state'>[] }
const refundSum = (refunds: MoneyRow['refunds'], ...states: AdminRefund['state'][]) =>
  refunds.reduce((sum, refund) => sum + (states.includes(refund.state) ? refund.amountPaise : 0), 0)
const requestedRefunds = (order: Pick<MoneyRow, 'refunds'>) => refundSum(order.refunds, 'UNCONFIRMED', 'PENDING', 'PROCESSED')
// The part of an approved cancel refund that no refund carries any more, because it failed.
export const missingRefund = (order: Pick<MoneyRow, 'refunds' | 'cancelRefundPaise'>) =>
  Math.max(0, (order.cancelRefundPaise ?? 0) - requestedRefunds(order))
// What went back of the order's own payment. After a cancel the approved amount counts even while its refund has failed:
// the shop still owes it.
export function orderMoney(order: MoneyRow): OrderMoney | null {
  const requested = requestedRefunds(order)
  if (order.paymentState !== 'PAID' || (!order.cancelledAt && !requested)) return null
  const refundPaise = Math.max(order.cancelRefundPaise ?? 0, requested)
  return { paidPaise: order.totalPaise, refundPaise, keptPaise: order.cancelledAt ? order.totalPaise - refundPaise : null,
    refundState: refundSum(order.refunds, 'PROCESSED') >= refundPaise ? 'done' : 'on_its_way' }
}
// A paid courier charge goes back whole when the order was refunded in full, cancelled before it was sent, or cancelled before this
// charge was paid. `backPaise` is what goes back of the order's own payment. orderEmail.ts has the same rule in SQL.
type CourierRow = { deliveryChargeStatus: string, deliveryChargePaise: number | null, deliveryPaidAt: Date | null,
  cancelledAt: Date | null, dispatchedAt: Date | null, totalPaise: number }
export const courierBackPaise = (order: CourierRow, backPaise: number) => order.deliveryChargeStatus === 'PAID' &&
  (backPaise >= order.totalPaise || (order.cancelledAt && (!order.dispatchedAt || (order.deliveryPaidAt && order.deliveryPaidAt >= order.cancelledAt))))
  ? order.deliveryChargePaise ?? 0 : 0
type CourierMoneyRow = MoneyRow & CourierRow & { deliveryRefundedAt: Date | null }
export const courierRefundDue = (order: CourierMoneyRow) =>
  !order.deliveryRefundedAt && courierBackPaise(order, orderMoney(order)?.refundPaise ?? 0) > 0
// The customer also sees the courier charge that goes back; the fields are there only when one does.
export function customerMoney(order: CourierMoneyRow): OrderMoney | null {
  const money = orderMoney(order)
  const deliveryBackPaise = money && courierBackPaise(order, money.refundPaise)
  return money && deliveryBackPaise ? { ...money, deliveryBackPaise, deliveryBackAt: order.deliveryRefundedAt?.toISOString() ?? null } : money
}
export const ownRefunds = { where: { providerPaymentId: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  select: { id: true, amountPaise: true, state: true, createdAt: true } } satisfies Prisma.CommerceOrder$refundsArgs

// Quote cancels from before the cancel columns: the shop's "customer asked" was stored as the customer's own cancel.
const oldCancelReason = (stored: string | null): CancelReason => stored === 'NOT_DELIVERABLE' ? 'not_deliverable' : 'customer'

export function adminStageFields(order: StageRow & { customer: { firebaseUid: string; name: string | null; email: string | null } },
  // Times stay Dates here; JSON sends them as the ISO strings the shared type describes.
  now: number): Omit<AdminOrderStageFields, 'paidAt' | 'sentAt' | 'deliveredAt' | 'cancel'>
  & { paidAt: Date | null; sentAt: Date | null; deliveredAt: Date | null; cancel: { at: Date | null; reason: CancelReason } | null } {
  const { stage, lastPayment } = customerStageFields(order, now)
  return {
    stage, lastPayment,
    account: { uid: order.customer.firebaseUid, name: order.customer.name, email: order.customer.email },
    paidAt: order.paidAt, sentAt: order.dispatchedAt, deliveredAt: order.deliveredAt,
    cancel: order.cancelledAt ? { at: order.cancelledAt, reason: order.cancelReason as CancelReason }
      : order.quoteState === 'CANCELLED' ? { at: null, reason: oldCancelReason(order.quoteEndReason) } : null,
  }
}

// The admin list's stage filter as a database condition, so paging stays right. It must pick exactly the orders
// orderStage names at `now` (server/orderStages.test.mjs checks the two against each other).
export function stageWhere(stage: OrderStage, now: number): Prisma.CommerceOrderWhereInput {
  const at = new Date(now)
  // quoteState is NULL on direct orders, and in SQL NULL = 'X' is unknown, which NOT keeps unknown: so every state test
  // also says IS NOT NULL, making it plainly false for direct orders inside the NOT lists below.
  const state = (value: 'CANCELLED' | 'AWAITING_QUOTE' | 'QUOTED'): Prisma.CommerceOrderWhereInput =>
    ({ AND: [{ quoteState: { not: null } }, { quoteState: value }] })
  const reported: Prisma.CommerceOrderWhereInput = { payment: { is: { reportedAt: { not: null } } } }
  const liveLink: Prisma.CommerceOrderWhereInput = { quotes: { some: { state: 'ACTIVE', expireBy: { gt: at } } } }
  const cancelled: Prisma.CommerceOrderWhereInput = { OR: [state('CANCELLED'), { cancelledAt: { not: null } }] }
  const waiting: Prisma.CommerceOrderWhereInput = { AND: [{ NOT: liveLink }, { OR: [
    { AND: [state('AWAITING_QUOTE'), { heldUntil: { gt: at } }] },
    { AND: [state('QUOTED'), { heldUntil: { gt: new Date(now + PAY_GRACE) } }] },
  ] }] }
  const payable: Prisma.CommerceOrderWhereInput = { OR: [
    { quoteState: null, cancelledAt: null, heldUntil: { gt: at }, expiresAt: { gt: at } },
    { AND: [{ quoteState: { not: null } }, { quoteState: { notIn: ['CANCELLED', 'EXPIRED'] } }, liveLink] },
  ] }
  // An unpaid order that has ended (cancelled or timed out), and one of those with money recorded on it.
  const ended: Prisma.CommerceOrderWhereInput = { AND: [{ paymentState: 'UNPAID' }, { NOT: [waiting, payable] }] }
  const late: Prisma.CommerceOrderWhereInput = { AND: [ended, { captures: { some: {} } }] }
  const open: Prisma.CommerceOrderWhereInput = { AND: [{ paymentState: 'UNPAID' }, { NOT: [reported, late] }] }
  switch (stage) {
    case 'delivered': return { paymentState: 'PAID', cancelledAt: null, deliveredAt: { not: null } }
    case 'sent': return { paymentState: 'PAID', cancelledAt: null, dispatchedAt: { not: null }, deliveredAt: null }
    case 'confirmed': return { paymentState: 'PAID', cancelledAt: null, dispatchedAt: null }
    case 'review': return { OR: [{ paymentState: 'PAYMENT_REVIEW' }, late] }
    case 'processing': return { AND: [{ paymentState: 'UNPAID' }, reported, { NOT: late }] }
    case 'cancelled': return { OR: [{ paymentState: 'PAID', cancelledAt: { not: null } }, { AND: [open, cancelled] }] }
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
