import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { formatPrice } from '../data/storefront'
import { CouponLine, type OrderCoupon } from './CouponCheckout'

// R16 (docs/delivery-quotes-spec.md §9): a "Shop confirms" zone's checkout and the buyer's view of a quote order.

/** The order number the shop and Razorpay use: the first 8 characters of its id. */
export const orderNumber = (id: string) => id.slice(0, 8).toUpperCase()
const istTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })
/** A time in IST, like "13 Dec, 3:40 pm". */
export const quoteTime = (iso: string) => istTime.format(new Date(iso)).replace(/\s?([ap])\.?m\.?$/i, (_, half: string) => ` ${half.toLowerCase()}m`)
/** A payment link is shown only when it is https (§9); anything else is never rendered. */
export const safePayUrl = (url: unknown) => typeof url === 'string' && url.startsWith('https://') ? url : null
const rupees = (paise: number) => formatPrice(paise / 100)

/** The label the buyer ticks in a "Shop confirms" zone (wa-v2); the server records which label was shown. */
export const QUOTE_WHATSAPP_LABEL = 'Send me the delivery charge, payment link and order updates on WhatsApp.'

/** §2: how the charge reaches the buyer follows their contacts. SMS always; email when given; WhatsApp when ticked. */
export const quoteCopy = ({ email, whatsApp }: { email: boolean; whatsApp: boolean }) =>
  `The shop will send you the delivery charge and the total by SMS${email ? ', by email' : ''}${whatsApp ? ' and on WhatsApp' : ''}.`
  + ' You pay once, by a Razorpay link. Nothing is charged now. You can also pay from My orders.'

export type PlacedQuote = { id: string; quoteDeadline: string }

/** The review step in a "Shop confirms" zone: no total yet, and no Razorpay checkout. */
export function QuoteCheckout({ subtotalPaise, email, whatsApp, whatsAppBox, couponBox, place }: {
  subtotalPaise: number; email: boolean; whatsApp: boolean; whatsAppBox: ReactNode; couponBox?: ReactNode; place: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const errorLine = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (error) errorLine.current?.focus() }, [error])
  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    try { await place() } catch (err) { setError(err instanceof Error ? err.message : 'Your order could not be placed. Try again.') }
    finally { setBusy(false) }
  }
  return <div className="cc-stack">
    <div className="cc-total"><span>Sweets</span><strong>{rupees(subtotalPaise)}</strong></div>
    <p className="cc-total"><span>Delivery: confirmed by the shop</span></p>
    {whatsAppBox}
    {couponBox}
    <p>{quoteCopy({ email, whatsApp })}</p>
    <button className="button button-primary" type="button" disabled={busy} aria-busy={busy} onClick={() => void submit()}>
      {busy ? 'Placing your order…' : 'Place order (no payment now)'}</button>
    {error && <p role="alert" ref={errorLine} tabIndex={-1}>{error}</p>}
  </div>
}

/** After a 201: the order and its deadline, with focus on the heading. */
export function QuotePlaced({ order }: { order: PlacedQuote }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  return <section className="cc-panel cc-stack">
    <h2 ref={heading} tabIndex={-1}>Order {orderNumber(order.id)} placed. Waiting for the shop’s delivery charge (by {quoteTime(order.quoteDeadline)})</h2>
    <p>Nothing is charged now. When the shop sends the total, you can pay it from the link or from My orders.</p>
    <Link className="cc-link" to={'/account/orders/' + order.id}>View this order</Link>
  </section>
}

export type QuoteFields = {
  id: string; status: string; subtotalPaise?: number; discountPaise?: number; coupon?: OrderCoupon
  quoteState?: string | null; quoteDeadline?: string | null; quoteEndReason?: string | null
  quote?: { deliveryPaise: number; totalPaise: number; payUrl: string; expireBy: string; sendText: string } | null
  dispatch?: { at: string; courier: string | null; tracking: string | null } | null
}
const endLines: Record<string, string> = {
  LINK_EXPIRED: 'The payment link expired. Nothing was charged.',
  NOT_CONFIRMED: 'The shop couldn’t confirm the delivery charge in time. Nothing was charged.',
  NOT_DELIVERABLE: 'The shop can’t deliver to this address. Nothing was charged.',
  CUSTOMER_CANCELLED: 'You cancelled this order. Nothing was charged.',
}

/** The buyer's quote order: waiting, the total to pay, how it ended, or on its way. Never a dead Pay link. */
export function QuoteOrderStatus({ order, cancel }: { order: QuoteFields; cancel: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (order.dispatch) return <section className="cc-stack"><h3>On its way</h3>
    {order.dispatch.courier && <p>Courier {order.dispatch.courier}</p>}
    {order.dispatch.tracking && <p style={{ overflowWrap: 'anywhere' }}>Tracking number {order.dispatch.tracking}</p>}
  </section>
  if (!order.quoteState) return null
  if (['EXPIRED', 'CANCELLED'].includes(order.status) && order.quoteEndReason) return <p>{endLines[order.quoteEndReason]}</p>
  const unpaid = order.status === 'AWAITING_QUOTE' || order.status === 'AWAITING_PAYMENT'
  const payUrl = safePayUrl(order.quote?.payUrl)
  async function press() {
    if (busy) return
    setBusy(true)
    setError('')
    try { await cancel() } catch (err) { setError(err instanceof Error ? err.message : 'The order could not be cancelled. Try again.') }
    finally { setBusy(false) }
  }
  return <section className="cc-stack">
    {order.status === 'AWAITING_QUOTE' && order.quoteDeadline &&
      <p>Waiting for the shop’s delivery charge, by {quoteTime(order.quoteDeadline)}</p>}
    {order.status === 'AWAITING_PAYMENT' && order.quote && payUrl && <>
      <div className="cc-total"><span>Sweets</span><strong>{rupees(order.subtotalPaise ?? order.quote.totalPaise - order.quote.deliveryPaise + (order.discountPaise ?? 0))}</strong></div>
      <CouponLine coupon={order.coupon} discountPaise={order.discountPaise} />
      <div className="cc-total"><span>Delivery</span><strong>{rupees(order.quote.deliveryPaise)}</strong></div>
      <div className="cc-total"><span>Total</span><strong>{rupees(order.quote.totalPaise)}</strong></div>
      <p>We will send it {order.quote.sendText}.</p>
      <a className="button button-primary" href={payUrl}>Pay {rupees(order.quote.totalPaise)}</a>
      <p>Valid until {quoteTime(order.quote.expireBy)}</p>
    </>}
    {unpaid && <button type="button" className="cc-link" disabled={busy} aria-busy={busy} onClick={() => void press()}>Cancel order</button>}
    {error && <p role="alert">{error}</p>}
  </section>
}
