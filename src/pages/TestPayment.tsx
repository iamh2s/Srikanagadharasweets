import { paidToCourier } from '../data/courier'
import { useEffect, useRef, useState } from 'react'
import { orderSku } from './OfferCheckout'
import { useNavigate } from 'react-router-dom'
import type { CartLine } from '../components/ShoppingOverlays'
import { formatOfferPrice } from '../data/specialOfferClient'
import { ServerMessage, serverMessage } from '../data/serverMessage'

type PaymentResult = { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string }
type PaymentOptions = {
  key: string; order_id: string; amount: number; currency: string; name: string; description: string
  prefill: { contact: string; name?: string; email?: string }
  handler: (result: PaymentResult) => void
  modal: { ondismiss: () => void }
}
type Preview = { pincode: string; date: string; slotId: string; items: { sku: string; quantity: number }[] }
type Attempt = { keyId: string; orderId: string; amount: number; currency: string; status: string; reference: string }
const sdk = 'https://checkout.razorpay.com/v1/checkout.js'
type CheckoutWindow = Window & { Razorpay?: new (options: PaymentOptions) => { open(): void } }

export async function readCheckout<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/v1' + url, init)
  const body = await response.json().catch(() => null)
  if (response.status === 401 || body?.error?.code === 'CSRF_DENIED') window.dispatchEvent(new Event('sks-refresh-checkout'))
  // The error keeps the server's code, such as DELIVERY_UNAVAILABLE, for callers that answer it differently.
  // The server's own short text is a ServerMessage, which screens may show as it is; anything else is not.
  if (!response.ok) {
    const message = serverMessage(body)
    // STOCK_UNAVAILABLE also names the missing sweets, and the customer's own unpaid order that holds them.
    // COUPON_MINIMUM also says where the gift starts and how much sweets the order has.
    const { code, items, heldByOrder, fromPaise, sweetsPaise } = body?.error ?? {}
    throw Object.assign(message ? new ServerMessage(message) : new Error('Checkout is unavailable.'),
      { code: code as string | undefined, items: items as unknown, heldByOrder: heldByOrder as unknown, fromPaise: fromPaise as unknown, sweetsPaise: sweetsPaise as unknown })
  }
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'data')) throw new Error('Checkout could not connect to the payment server.')
  return body.data
}

export function loadCheckout() {
  const get = () => (window as CheckoutWindow).Razorpay
  if (get()) return Promise.resolve(get()!)
  return new Promise<NonNullable<CheckoutWindow['Razorpay']>>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = sdk
    script.onload = () => {
      const checkout = get()
      if (checkout) resolve(checkout)
      else reject(new Error('Razorpay Checkout is unavailable.'))
    }
    script.onerror = () => { script.remove(); reject(new Error('Razorpay Checkout could not load.')) }
    document.head.append(script)
  })
}

type Quote = { subtotalPaise: number; deliveryPaise: number; totalPaise: number }
type Customer = { recipient: string; email?: string; contact: string; street: string; country: 'India'; city: string; state: string; giftMessage?: string }

export default function TestPayment({ pincode, cart, date, slotId, customer, csrfToken }: { csrfToken: string; pincode: string; cart: CartLine[]; date: string; slotId: string; customer: Customer }) {
  const navigate = useNavigate()
  const [available, setAvailable] = useState<boolean | null>(null)
  const [preview, setPreview] = useState<Quote | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [reference, setReference] = useState('')
  const [retry, setRetry] = useState(0)
  const token = useRef(crypto.randomUUID())
  const requestHeaders = () => ({ 'Content-Type': 'application/json', 'Idempotency-Key': token.current })
  const request: Preview = {
    pincode, date, slotId,
    items: cart.map(({ product, weight, quantity }) => ({ sku: orderSku(product, weight), quantity })),
  }
  const checkoutBody = JSON.stringify(request)

  useEffect(() => {
    const controller = new AbortController()
    readCheckout<{ enabled: boolean }>('/payments/test/status', { signal: controller.signal })
      .then(status => setAvailable(status.enabled))
      .catch(() => { if (!controller.signal.aborted) setAvailable(false) })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!available) return
    const controller = new AbortController()
    setPreview(null)
    setError('')
    readCheckout<Quote>('/checkout/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: checkoutBody, signal: controller.signal,
    }).then(quote => {
      if (!controller.signal.aborted) setPreview(quote)
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Could not calculate the total.')
    })
    return () => controller.abort()
  }, [available, checkoutBody, retry])

  async function checkPayment(result?: PaymentResult) {
    setBusy(true)
    setError('')
    try {
      const attempt = result
        ? await readCheckout<Attempt>('/payments/verify', {
          method: 'POST', headers: requestHeaders(), body: JSON.stringify(result),
        })
        : await readCheckout<Attempt>(`/payments/attempts/${reference}/status`, { headers: requestHeaders() })
      if (attempt.status === 'captured') {
        const ownerToken = token.current
        try { sessionStorage.setItem('ks-payment:' + attempt.reference, ownerToken) } catch { /* Use navigation state for this visit. */ }
        navigate('/payment/status?reference=' + encodeURIComponent(attempt.reference), { replace: true, state: { ownerToken } })
      } else {
        setMessage('Test payment status: ' + attempt.status + '. Reference ' + attempt.reference)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test payment verification failed.')
    } finally { setBusy(false) }
  }

  async function pay() {
    if (!preview || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const attempt = await readCheckout<Attempt>('/payments/attempts', {
        method: 'POST', headers: { ...requestHeaders(), 'X-SKS-Auth': '1', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ ...request, customer }),
      })
      if (attempt.amount !== preview.totalPaise) {
        token.current = crypto.randomUUID()
        setRetry(value => value + 1)
        setMessage('The total changed. Review the updated price before paying.')
        setBusy(false)
        return
      }
      if (attempt.status !== 'pending') throw new Error('This test payment is already ' + attempt.status + '.')
      setReference(attempt.reference)
      const Checkout = await loadCheckout()
      const instance = new Checkout({
        key: attempt.keyId, order_id: attempt.orderId, amount: attempt.amount, currency: attempt.currency,
        prefill: { contact: customer.contact, name: customer.recipient, email: customer.email },
        name: 'Kanagadhara Sweets', description: 'Test payment',
        handler: result => { setSubmitted(true); void checkPayment(result) },
        modal: { ondismiss: () => { setBusy(false); setMessage('Test checkout closed.') } },
      })
      instance.open()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open test checkout.')
      setBusy(false)
    }
  }

  if (available === null) return <p role="status">Checking payment availability…</p>
  if (!available) return <p role="alert">Online test payment is currently unavailable.</p>
  return <div className="cc-stack">
    {preview
      ? <><div className="cc-total"><span>Items</span><strong>{formatOfferPrice(preview.subtotalPaise)}</strong></div>
        <div className="cc-total"><span>Delivery</span><strong>{paidToCourier(preview.deliveryPaise) ? 'Not included (WhatsApp link)' : formatOfferPrice(preview.deliveryPaise)}</strong></div>
        <div className="cc-total"><span>Test total</span><strong>{formatOfferPrice(preview.totalPaise)}</strong></div>
        <button className="button button-primary" type="button" disabled={busy || submitted} onClick={pay}>{busy ? 'Processing…' : 'Pay with Razorpay'}</button>
        <p>If UPI is unavailable in this test window, choose a Razorpay test card or netbanking.</p></>
      : error ? <button className="cc-link" type="button" onClick={() => setRetry(value => value + 1)}>Retry order total</button>
        : <p role="status">Calculating order total…</p>}
    {message && <p role="status">{message}</p>}
    {reference && <button className="cc-link" type="button" disabled={busy} onClick={() => void checkPayment()}>Check test payment status</button>}
    {error && <p role="alert">{error}</p>}
  </div>
}
