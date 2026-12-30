import { useEffect, useRef, useState } from 'react'
import { VERIFY_LINE } from '../data/whatsappVerify'
import { Link, useNavigate } from 'react-router-dom'
import { formatPrice } from '../data/storefront'
import { storePhone, storePhoneHref } from '../data/storeContact'
import { COURIER_TICK, COURIER_TICK_HINT, paidToCourier } from '../data/courier'
import { readCheckout } from './TestPayment'
import { COUPON_REFUSALS, CouponLine, intentKey, type OrderCoupon } from './CouponCheckout'
import { OFFER_UNAVAILABLE, OfferUnavailable, isOfferSku } from './OfferCheckout'
import { openPayment } from './openPayment'
import { CancelFeeLine } from './OrderCancelInfo'
import { MissingSweets, stockProblem, type StockProblem } from '../components/MissingSweets'

export const postgresCheckoutEnabled = import.meta.env.VITE_POSTGRES_CHECKOUT === '1'
export type OrderInput = {
  address: { recipient: string; contact: string; email?: string; street: string; city: string; state: string; country?: 'India'; pincode: string; giftMessage?: string }
  date: string; slotId: string; items: { sku: string; quantity: number }[]; whatsappOptIn: boolean
  /** R17: only the code; the server reads its percent and computes every amount. */
  couponCode?: string
}
type Order = { id: string; status: string; subtotalPaise: number; deliveryPaise: number; totalPaise: number; heldUntil: string; discountPaise?: number; coupon?: OrderCoupon }
// A PIN code with no zone, or a zone the shop hasn't opened: no paid order, a phone call instead.
export const DeliveryClosed = () => <>Delivery to this PIN code isn’t open yet. Please call the shop on <a href={storePhoneHref}>{storePhone}</a> to order.</>

export const authWrite = (csrfToken: string, extra?: Record<string, string>) => ({
  'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken, ...extra,
})

export function PostgresCheckoutPayment({ input, reserve, csrfToken, couponProblem = '', couponRefused, courier = false, whatsAppBlock = '', whatsAppRefused, paying }: {
  csrfToken: string; input: OrderInput; reserve: (locked: boolean) => void
  /** The delivery charge is 0: the courier is paid on arrival, so the customer must tick that they understand before reserving or paying. */
  courier?: boolean
  /** The WhatsApp box is ticked but the number is not verified: the line that says why Pay is off, or '' when nothing blocks it. */
  whatsAppBlock?: string
  /** The server no longer counts the number as verified. */
  whatsAppRefused?: () => void
  /** A typed code that can't be sent, and where a coupon refusal is shown (by the coupon box). */
  couponProblem?: string; couponRefused?: (message: string) => void
  /** The customer started paying for the reserved order. */
  paying?: () => void
}) {
  const navigate = useNavigate()
  const [order, setOrder] = useState<Order | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [closed, setClosed] = useState(false)
  const [offerGone, setOfferGone] = useState(false)
  const [stock, setStock] = useState<StockProblem | null>(null)
  const [understood, setUnderstood] = useState(false)
  const blocked = (courier && !understood) || Boolean(whatsAppBlock)
  const errorLine = useRef<HTMLParagraphElement>(null)
  // The error appears after a button press, so it takes focus and is read. reserveOrder() and pay() clear it first, so the same text again still moves focus.
  useEffect(() => { if (error) errorLine.current?.focus() }, [error])
  // An offer box holds no stock (spec §2), so a bag of offers only is reserved, not "stock held".
  const offerOnly = input.items.every(item => isOfferSku(item.sku))
  const key = useRef<{ text: string; key: string } | null>(null)
  const orderStatus = order ? '/payment/status?order=' + encodeURIComponent(order.id) : ''

  async function reserveOrder() {
    if (busy || order) return
    if (couponProblem && couponRefused) return couponRefused(couponProblem)
    setBusy(true)
    reserve(true)
    setError('')
    setOfferGone(false)
    setStock(null)
    try {
      const saved = await readCheckout<Order>('/orders', {
        method: 'POST', headers: authWrite(csrfToken, { 'Idempotency-Key': intentKey(key, input) }), body: JSON.stringify(input),
      })
      setOrder(saved)
    } catch (err) {
      reserve(false)
      const { code } = err as { code?: string }
      // A refused code reserved nothing: it shows by the box (a new code gets a new key).
      if (code && COUPON_REFUSALS.includes(code) && couponRefused) {
        couponRefused(err instanceof Error ? err.message : 'This coupon code doesn’t work for this order.')
        return
      }
      if (code === 'WHATSAPP_NOT_VERIFIED') whatsAppRefused?.()
      setClosed((err as { code?: string }).code === 'DELIVERY_UNAVAILABLE')
      setOfferGone(code === OFFER_UNAVAILABLE)
      setStock(stockProblem(err))
      setError(code === 'WHATSAPP_NOT_VERIFIED' ? VERIFY_LINE : err instanceof Error ? err.message : 'Could not reserve this order.')
    }
    finally { setBusy(false) }
  }

  // The payment window's own results (paid, closed, failed) only send the customer to the order page, which shows what the server recorded.
  async function pay() {
    if (!order || busy) return
    setBusy(true)
    setError('')
    paying?.()
    try {
      await openPayment({
        orderId: order.id, totalPaise: order.totalPaise, csrfToken,
        prefill: { contact: input.address.contact, name: input.address.recipient, email: input.address.email },
        done: () => navigate(orderStatus, { replace: true }),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open payment.')
      setBusy(false)
    }
  }

  return <div className="cc-stack">
    {courier && <div className="cc-courier">
      <label className="cc-check"><input name="courier-delivery" type="checkbox" required checked={understood} aria-describedby="courier-hint"
        onChange={event => setUnderstood(event.target.checked)} />{COURIER_TICK}</label>
      {blocked && <p id="courier-hint" className="ks-field-hint">{COURIER_TICK_HINT}</p>}
    </div>}
    {whatsAppBlock && <p role="status" className="ks-field-hint">{whatsAppBlock}</p>}
    {!order ? <button className="button button-primary" type="button" disabled={busy || blocked} onClick={() => void reserveOrder()}>
          {busy ? (offerOnly ? 'Reserving your order…' : 'Reserving stock…') : (offerOnly ? 'Reserve your order and calculate total' : 'Reserve stock and calculate total')}
        </button>
      : <>
        <div className="cc-total"><span>Items</span><strong>{formatPrice(order.subtotalPaise / 100)}</strong></div>
        <CouponLine coupon={order.coupon} discountPaise={order.discountPaise} />
        <div className="cc-total"><span>Delivery</span><strong>{paidToCourier(order.deliveryPaise) ? 'Not included (WhatsApp link)' : formatPrice(order.deliveryPaise / 100)}</strong></div>
        <div className="cc-total"><span>Total</span><strong>{formatPrice(order.totalPaise / 100)}</strong></div>
        <p>{offerOnly ? 'Order' : 'Stock'} held until {new Date(order.heldUntil).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} IST.</p>
        <CancelFeeLine />
        <button className="button button-primary" type="button" disabled={busy || blocked || order.status !== 'AWAITING_PAYMENT'} onClick={() => void pay()}>
          {busy ? 'Processing…' : 'Pay with Razorpay'}
        </button>
        <Link className="cc-link" to={orderStatus}>Check order status</Link>
      </>}
    {error && <p role="alert" ref={errorLine} tabIndex={-1}>{closed ? <DeliveryClosed /> : offerGone ? <OfferUnavailable message={error} /> : error}</p>}
    {stock && <MissingSweets problem={stock} />}
  </div>
}
