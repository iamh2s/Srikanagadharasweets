import { useEffect, useRef, useState, type ReactNode } from 'react'
import { MissingSweets, stockProblem, type StockProblem } from '../components/MissingSweets'
import { Link } from 'react-router-dom'
import { formatPrice } from '../data/storefront'
import { CouponLine, type OrderCoupon } from './CouponCheckout'
import { CancelFeeLine } from './OrderCancelInfo'
import { OFFER_UNAVAILABLE, OfferUnavailable } from './OfferCheckout'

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
export function QuoteCheckout({ subtotalPaise, email, whatsApp, whatsAppBox, couponBox, place, offerBox = false }: {
  subtotalPaise: number; email: boolean; whatsApp: boolean; whatsAppBox: ReactNode; couponBox?: ReactNode; place: () => Promise<void>
  /** The bag holds an offer box, so the line is not only sweets. */
  offerBox?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [offerGone, setOfferGone] = useState(false)
  const [stock, setStock] = useState<StockProblem | null>(null)
  const errorLine = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (error) errorLine.current?.focus() }, [error])
  async function submit() {
    if (busy) return
    setBusy(true)
    setError('')
    setOfferGone(false)
    setStock(null)
    try { await place() } catch (err) {
      setStock(stockProblem(err))
      setOfferGone((err as { code?: string }).code === OFFER_UNAVAILABLE)
      setError(err instanceof Error ? err.message : 'Your order could not be placed. Try again.')
    }
    finally { setBusy(false) }
  }
  return <div className="cc-stack">
    <div className="cc-total"><span>{offerBox ? 'Items' : 'Sweets'} (estimate)</span><strong>{rupees(subtotalPaise)}</strong></div>
    <p className="cc-total"><span>Delivery: confirmed by the shop</span></p>
    {whatsAppBox}
    {couponBox}
    <p>{quoteCopy({ email, whatsApp })}</p>
    <button className="button button-primary" type="button" disabled={busy} aria-busy={busy} onClick={() => void submit()}>
      {busy ? 'Placing your order…' : 'Place order (no payment now)'}</button>
    {error && <p role="alert" ref={errorLine} tabIndex={-1}>{offerGone ? <OfferUnavailable message={error} /> : error}</p>}
    {stock && <MissingSweets problem={stock} />}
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
  endedCharge?: EndedCharge
  cancelledAt?: string | null
}
/** A payment captured on an ended order (auditor U-2): null when nothing was charged; undefined from a server that doesn't say. */
export type EndedCharge = { amountPaise: number; refunded: boolean } | null | undefined
/** What happened to the money on an ended order. Makes no claim when the server didn't say. */
export function chargeLine(charge: EndedCharge, who: 'buyer' | 'admin' = 'buyer') {
  if (charge === undefined) return ''
  if (charge === null) return 'Nothing was charged.'
  const payment = `${who === 'admin' ? 'The customer’s' : 'Your'} payment of ${rupees(charge.amountPaise)}`
  return charge.refunded ? payment + ' has been refunded.'
    : payment + (who === 'admin' ? ' will be refunded: it is listed under To refund in Payment review.' : ' will be refunded.')
}
const endLines: Record<string, string> = {
  LINK_EXPIRED: 'The payment link expired.',
  NOT_CONFIRMED: 'The shop couldn’t confirm the delivery charge in time.',
  NOT_DELIVERABLE: 'The shop can’t deliver to this address.',
  CUSTOMER_CANCELLED: 'You cancelled this order.',
}

/** The one question before a buyer ends their order (auditor U-1): it takes focus, and "Keep the order" goes back. */
export function CancelConfirm({ id, busy, confirm, keep }: { id: string; busy: boolean; confirm: () => void; keep: () => void }) {
  const question = useRef<HTMLParagraphElement>(null)
  useEffect(() => { question.current?.focus() }, [])
  return <div className="cc-stack cc-confirm" role="group" aria-labelledby={'cancel-' + id}>
    <p id={'cancel-' + id} ref={question} tabIndex={-1}>Remove order {orderNumber(id)}? No money was paid.</p>
    <button type="button" className="button button-primary" disabled={busy} aria-busy={busy} onClick={confirm}>Remove this order</button>
    <button type="button" className="button" disabled={busy} onClick={keep}>Keep the order</button>
  </div>
}

/** The buyer's quote order: waiting, the total to pay, how it ended, or on its way. Never a dead Pay link. */
export function QuoteOrderStatus({ order, cancel }: { order: QuoteFields; cancel: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  // "Keep the order" puts focus back on the button that asked.
  const [kept, setKept] = useState(0)
  useEffect(() => { if (kept) opener.current?.focus() }, [kept])
  if (order.dispatch && !order.cancelledAt) return <section className="cc-stack"><h3>On its way</h3>
    {order.dispatch.courier && <p>Courier {order.dispatch.courier}</p>}
    {order.dispatch.tracking && <p style={{ overflowWrap: 'anywhere' }}>Tracking number {order.dispatch.tracking}</p>}
  </section>
  if (!order.quoteState) return null
  if (['EXPIRED', 'CANCELLED'].includes(order.status) && order.quoteEndReason) {
    return <p>{[endLines[order.quoteEndReason], chargeLine(order.endedCharge)].filter(Boolean).join(' ')}</p>
  }
  const unpaid = order.status === 'AWAITING_QUOTE' || order.status === 'AWAITING_PAYMENT'
  const payUrl = safePayUrl(order.quote?.payUrl)
  async function press() {
    if (busy) return
    setBusy(true)
    setError('')
    try { await cancel() } catch (err) { setError(err instanceof Error ? err.message : 'The order could not be removed. Try again.') }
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
      <CancelFeeLine />
      <a className="button button-primary" href={payUrl}>Pay {rupees(order.quote.totalPaise)}</a>
      <p>Valid until {quoteTime(order.quote.expireBy)}</p>
    </>}
    {unpaid && !asking && <button type="button" className="cc-link" ref={opener} onClick={() => setAsking(true)}>Remove this unpaid order</button>}
    {unpaid && asking && <CancelConfirm id={order.id} busy={busy} confirm={() => void press()} keep={() => { setAsking(false); setKept(value => value + 1) }} />}
    {error && <p role="alert">{error}</p>}
  </section>
}
