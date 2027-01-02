import type { OrderMail, OrderMailName } from '../../shared/orderMails.js'
import { LINK_DAYS, mailable, mailLinkChannel, PAY_FAILED_WAIT_MINUTES } from './customerEmail.js'
import { courierBackPaise, orderMoney } from './orderStage.js'
import { trustedShortUrl } from './paymentLinks.js'
import { payButtonSuffix, SEND_WINDOW_HOURS } from './whatsapp.js'

const reasons: Record<string, OrderMail['reason']> = { TIMEOUT: 'NO_ANSWER', PROVIDER_ERROR: 'NO_ANSWER', RATE_LIMITED: 'DAY_LIMIT', AUTH_ERROR: 'KEY_REFUSED', GAVE_UP: 'GAVE_UP' }
const day = 86_400_000

type MailOrder = Parameters<typeof orderMoney>[0] & Parameters<typeof courierBackPaise>[0] & {
  paidAt: Date | null, quoteState: string | null, captures: unknown[], payment: { failedAt: Date | null, reportedAt: Date | null } | null, adminArchivedAt: Date | null, deliveryAddress: unknown, deliveryPaise: number, deliveryRefundedAt: Date | null
  deliveryLinkId: string | null, deliveryLinkUrl: string | null, customer: { email: string | null }
  notifications: { channel: string, state: string, lastError: string | null, sentAt: Date | null }[]
}
export const mailChannels = (order: { deliveryLinkId: string | null }) => ({
  order_confirmed: 'MAIL_CONFIRMED', payment_failed: 'MAIL_PAY_FAILED', order_cancelled: 'MAIL_CANCELLED', delivery_charge: order.deliveryLinkId ? mailLinkChannel(order.deliveryLinkId) : '',
  order_on_its_way: 'MAIL_DISPATCH', shop_new_order: 'MAIL_SHOP_ORDER', shop_charge_paid: 'MAIL_SHOP_DC' } satisfies Record<OrderMailName, string>)

// Every email of an order with its state, and whether the admin may send it now: the senders' own rules (customerEmail.ts, orderEmail.ts).
// `linkMadeAt`: when the open courier link was made, from the audit log. `paidAnother`: the customer paid another order after this one's failure.
export function orderMails(order: MailOrder, { linkMadeAt, paidAnother }: { linkMadeAt?: Date, paidAnother?: boolean } = {}, now = Date.now()): OrderMail[] {
  const rows = new Map(order.notifications.map(row => [row.channel, row]))
  const channels = mailChannels(order)
  const back = orderMoney(order)?.refundPaise ?? 0
  const paid = order.paymentState === 'PAID'
  const open = paid && !order.cancelledAt && back < order.totalPaise
  const closed = order.adminArchivedAt !== null || (order.deliveryAddress as { erased?: unknown } | null)?.erased === true
  const courier = open && (order.deliveryPaise === 0 || order.deliveryLinkId !== null)
  const moneyBack = paid && order.cancelledAt !== null && back + courierBackPaise(order, back) > 0
  const failed = order.paymentState === 'UNPAID' && order.payment?.failedAt != null && !order.payment.reportedAt && order.quoteState === null
    && !order.cancelledAt && !order.captures.length && !paidAnother
  // The customer may still try again: this email waits.
  const anotherTry = failed && order.payment!.failedAt!.getTime() > now - PAY_FAILED_WAIT_MINUTES * 60_000
  // [mail, belongs to this order, may go now, when its event was]
  const list: [OrderMailName, boolean, boolean, (Date | null)?][] = [
    ['order_confirmed', open, open, order.paidAt],
    ['payment_failed', failed, failed && !anotherTry, order.payment?.failedAt],
    ['order_cancelled', moneyBack, moneyBack, order.cancelledAt],
    ['delivery_charge', courier, open && order.deliveryChargeStatus === 'SENT' && order.deliveryLinkUrl !== null && trustedShortUrl(order.deliveryLinkUrl)
      && Boolean(payButtonSuffix(order.deliveryLinkUrl)) && linkMadeAt !== undefined && linkMadeAt.getTime() > now - LINK_DAYS * day, linkMadeAt],
    ['order_on_its_way', open, open && order.dispatchedAt !== null, order.dispatchedAt],
    ['shop_new_order', open, open, order.paidAt],
    ['shop_charge_paid', courier, order.deliveryChargeStatus === 'PAID' && !order.deliveryRefundedAt, order.deliveryPaidAt],
  ]
  return list.filter(([mail, belongs]) => belongs || (!open && rows.has(channels[mail]))).map(([mail, , fits, since]) => {
    const to = mail.startsWith('shop_') ? 'shop' as const : 'customer' as const
    const noAddress = to === 'customer' && !mailable.test(order.customer.email ?? '')
    const row = rows.get(channels[mail])
    const may = fits && !closed && !noAddress
    if (!row && mail === 'payment_failed' && anotherTry && !closed && !noAddress) return { mail, to, state: 'waiting', at: null, reason: 'ANOTHER_TRY', canSend: false }
    if (!row) {
      // Within 24 hours of its event the sender makes the row by itself.
      const coming = may && since != null && since.getTime() > now - SEND_WINDOW_HOURS * 3_600_000
      const missing = fits && !closed && noAddress
      return { mail, to, state: missing ? 'failed' : coming ? 'waiting' : 'not_yet', at: null, reason: missing ? 'NO_EMAIL' : null, canSend: may && !coming }
    }
    const state = row.state === 'SENT' ? 'sent' : row.state === 'FAILED' ? 'failed' : 'waiting'
    const reason = state === 'sent' || (state === 'waiting' && !row.lastError) ? null
      : noAddress && !closed ? 'NO_EMAIL' : reasons[row.lastError ?? ''] ?? 'NOT_FITTING'
    return { mail, to, state, at: state === 'sent' ? row.sentAt?.toISOString() ?? null : null, reason,
      canSend: may && (state !== 'waiting' || (row.state === 'QUEUED' && row.lastError !== null)) }
  })
}
