import { useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { formatPrice } from '../data/storefront'
import { storePhone, storePhoneHref } from '../data/storeContact'
import { loadCheckout, readCheckout } from './TestPayment'
import { COUPON_REFUSALS, CouponLine, type OrderCoupon } from './CouponCheckout'

export const postgresCheckoutEnabled = import.meta.env.VITE_POSTGRES_CHECKOUT === '1'
export type OrderInput = {
  address: { recipient: string; contact: string; email?: string; street: string; city: string; state: string; country?: 'India'; pincode: string; giftMessage?: string }
  date: string; slotId: string; items: { sku: string; quantity: number }[]; whatsappOptIn: boolean
  /** R17: only the code; the server reads its percent and computes every amount. */
  couponCode?: string
}
type Order = { id: string; status: string; subtotalPaise: number; deliveryPaise: number; totalPaise: number; heldUntil: string; discountPaise?: number; coupon?: OrderCoupon }
type Attempt = { orderId: string; providerOrderId: string | null; keyId: string; currency: string; amountPaise: number; status: string }
// A PIN code with no zone, or a zone the shop hasn't opened: no paid order, a phone call instead.
export const DeliveryClosed = () => <>Delivery to this PIN code isn’t open yet. Please call the shop on <a href={storePhoneHref}>{storePhone}</a> to order.</>

export const authWrite = (csrfToken: string, extra?: Record<string, string>) => ({
  'Content-Type': 'application/json', 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken, ...extra,
})

export function PostgresCheckoutPayment({ input, reserve, csrfToken, couponProblem = '', couponRefused }: {
  csrfToken: string; input: OrderInput; reserve: (locked: boolean) => void
  /** A typed code that can't be sent, and where a coupon refusal is shown (by the coupon box). */
  couponProblem?: string; couponRefused?: (message: string) => void
}) {
  const navigate = useNavigate()
  const [order, setOrder] = useState<Order | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [closed, setClosed] = useState(false)
  const key = useRef<string | null>(null)
  const orderStatus = order ? '/payment/status?order=' + encodeURIComponent(order.id) : ''

  async function reserveOrder() {
    if (busy || order) return
    if (couponProblem && couponRefused) return couponRefused(couponProblem)
    setBusy(true)
    reserve(true)
    setError('')
    try {
      key.current ??= crypto.randomUUID()
      const saved = await readCheckout<Order>('/orders', {
        method: 'POST', headers: authWrite(csrfToken, { 'Idempotency-Key': key.current }), body: JSON.stringify(input),
      })
      setOrder(saved)
    } catch (err) {
      reserve(false)
      const { code } = err as { code?: string }
      // A refused code reserved nothing: it shows by the box, and a new code gets a new key.
      if (code && COUPON_REFUSALS.includes(code) && couponRefused) {
        key.current = null
        couponRefused(err instanceof Error ? err.message : 'This coupon code doesn’t work for this order.')
        return
      }
      setClosed((err as { code?: string }).code === 'DELIVERY_UNAVAILABLE')
      setError(err instanceof Error ? err.message : 'Could not reserve this order.')
    }
    finally { setBusy(false) }
  }

  async function pay() {
    if (!order || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const headers = authWrite(csrfToken)
      const attempt = await readCheckout<Attempt>('/payments/attempts', {
        method: 'POST', headers, body: JSON.stringify({ orderId: order.id }),
      })
      if (attempt.status === 'PAID') { navigate(orderStatus, { replace: true }); return }
      if (attempt.status !== 'PENDING' || !attempt.providerOrderId || attempt.amountPaise !== order.totalPaise) {
        throw new Error('This order is unavailable for payment. Check its status.')
      }
      const Checkout = await loadCheckout()
      new Checkout({
        key: attempt.keyId, order_id: attempt.providerOrderId, amount: attempt.amountPaise, currency: attempt.currency,
        name: 'Kanagadhara Sweets', description: 'Test payment', prefill: { contact: input.address.contact, name: input.address.recipient, email: input.address.email },
        handler: async result => {
          try {
            await readCheckout('/payments/verify', { method: 'POST', headers, body: JSON.stringify({ ...result, orderId: order.id }) })
            navigate(orderStatus, { replace: true })
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not confirm payment.')
          } finally { setBusy(false) }
        },
        modal: { ondismiss: () => { setBusy(false); setMessage('Checkout closed. Your stock hold still has its original expiry.') } },
      }).open()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open payment.')
      setBusy(false)
    }
  }

  return <div className="cc-stack">
    {!order ? <button className="button button-primary" type="button" disabled={busy} onClick={() => void reserveOrder()}>
          {busy ? 'Reserving stock…' : 'Reserve stock and calculate total'}
        </button>
      : <>
        <div className="cc-total"><span>Items</span><strong>{formatPrice(order.subtotalPaise / 100)}</strong></div>
        <CouponLine coupon={order.coupon} discountPaise={order.discountPaise} />
        <div className="cc-total"><span>Delivery</span><strong>{formatPrice(order.deliveryPaise / 100)}</strong></div>
        <div className="cc-total"><span>Test total</span><strong>{formatPrice(order.totalPaise / 100)}</strong></div>
        <p>Stock held until {new Date(order.heldUntil).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })} IST.</p>
        <button className="button button-primary" type="button" disabled={busy || order.status !== 'AWAITING_PAYMENT'} onClick={() => void pay()}>
          {busy ? 'Processing…' : 'Pay with Razorpay'}
        </button>
        <Link className="cc-link" to={orderStatus}>Check order status</Link>
      </>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{closed ? <DeliveryClosed /> : error}</p>}
  </div>
}
