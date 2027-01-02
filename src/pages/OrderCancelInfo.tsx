import { Link } from 'react-router-dom'
import { CANCEL_FEE_PERCENT, REFUND_BUSINESS_DAYS } from '../../shared/cancelRule'
import type { OrderMoney } from '../../shared/orderStages'
import { storePhoneHref } from '../data/storeContact'
import { formatPrice } from '../data/storefront'

// What the buyer reads about cancelling a paid order, and about the money of a cancelled one.

/** Near every Pay button, so nobody learns the fee after paying. A new tab: the checkout stays as it is. */
export const CancelFeeLine = () => <p>If you cancel after paying, we keep {CANCEL_FEE_PERCENT}% of the price of the sweets.{' '}
  <Link className="cc-link cc-tap" to="/returns" target="_blank">Cancellation rules<span className="sr-only"> (opens in a new tab)</span></Link></p>

// deliveryBack…: only when the delivery charge, paid apart from the order, goes back too.
export type CancelInfoOrder = { id: string; stage?: string; money?: (OrderMoney & { deliveryBackPaise?: number; deliveryBackAt?: string | null }) | null; cancelledAt?: string | null }

const rupees = (paise: number) => formatPrice(paise / 100)
const day = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })

export function OrderCancelInfo({ order }: { order: CancelInfoOrder }) {
  const { money, stage, cancelledAt } = order
  const sent = money?.refundState === 'done'
  const charge = money?.deliveryBackPaise ? <p><strong>{money.deliveryBackAt
    ? `We have sent the delivery charge of ${rupees(money.deliveryBackPaise)} back to you.`
    : `The delivery charge of ${rupees(money.deliveryBackPaise)} goes back to you too, all of it.`}</strong></p> : null
  if (money && money.keptPaise !== null) return <div className="cc-stack">
    {cancelledAt && <p>Cancelled on {day.format(new Date(cancelledAt))}.</p>}
    <p>You paid {rupees(money.paidPaise)}.</p>
    {money.keptPaise > 0 && <p>Cancellation fee {rupees(money.keptPaise)}.</p>}
    {money.refundPaise > 0 && <p><strong>{sent ? `We have sent ${rupees(money.refundPaise)} back to you.`
      : `We send ${rupees(money.refundPaise)} back within ${REFUND_BUSINESS_DAYS} business days, to the account or card you paid with.`}</strong></p>}
    {charge}
  </div>
  return <>
    {money && <p>{sent ? `We have sent ${rupees(money.refundPaise)} back to you.`
      : `${rupees(money.refundPaise)} is on its way back to you, within ${REFUND_BUSINESS_DAYS} business days.`}</p>}
    {charge}
    {stage === 'sent' && <p>This order is on its way, so it can’t be cancelled.</p>}
    {stage === 'delivered' && <p>This order was delivered, so it can’t be cancelled.</p>}
    {stage === 'confirmed' && <div className="cc-stack">
      <p><strong>Need to cancel?</strong> Please call us or send us a message.</p>
      <p>If we approve it, we keep {CANCEL_FEE_PERCENT}% of the price of the sweets as a fee and send the rest back.{' '}
        <Link className="cc-link cc-tap" to="/returns">Cancellation rules</Link></p>
      <div className="cc-buttons">
        <a className="button button-primary" href={storePhoneHref}>Call the shop</a>
        <Link className="button button-outline" to="/returns" state={{ order: order.id.slice(0, 8).toUpperCase() }}>Send a message</Link>
      </div>
    </div>}
  </>
}
