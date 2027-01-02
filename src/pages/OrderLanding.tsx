import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { forgetCode } from '../data/giftCode'
import { formatPrice } from '../data/storefront'
import {
  AFTER_CLOSE_LINE, bagClearedOnce, clearsBag, keepChecking, landingOf, orderLabel, PAYMENT_FAILED_LINE, POLL_EVERY_MS, timeLeft,
} from '../data/orderStage'
import { ServerMessage } from '../data/serverMessage'
import { openPayment } from './openPayment'
import { CancelFeeLine, OrderCancelInfo, type CancelInfoOrder } from './OrderCancelInfo'
import { COURIER_NOTE, paidToCourier } from '../data/courier'
import { authWrite } from './PostgresCheckoutPayment'
import { readCheckout } from './TestPayment'

export type LandingOrder = Pick<CancelInfoOrder, 'money' | 'cancelledAt'> & {
  deliveryPaise?: number
  id: string; stage?: string; status?: string; lastPayment?: 'failed' | null; afterClose?: boolean; totalPaise: number; heldUntil?: string
  deliveryAddress?: { recipient?: string; contact?: string; email?: string }
}
export const ACTION_FAILED = 'Something went wrong. Please try again.'
// Only text the server (or this page) chose is shown; a browser's "Failed to fetch" or a proxy's error page never is.
export const actionMessage = (error: unknown) => (error instanceof ServerMessage ? error.message : ACTION_FAILED)
export const orderNumber = (id: string) => id.slice(0, 8).toUpperCase()

// A panel whose heading takes focus when the view changes, so a screen reader hears what the order became.
function Panel({ title, children }: { title: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [title])
  return <section className="cc-panel"><h2 ref={heading} tabIndex={-1}>{title}</h2>{children}</section>
}
const ShopAgain = () => <Link className="button button-primary" to="/shop-all#catalog">Shop again</Link>

/** The shop mails the verified address of the sign-in, never the order's Email box, so no address is shown. */
export const ConfirmationMailLine = () => <p>We send your order confirmation and updates by email to the Google address you signed in with. Please look in Spam too.</p>

// One view per server stage. Nothing here reads the browser's own idea of the outcome.
export function OrderLandingView({ order, now, stalled, busy, error, pay, cancel, refresh, details }: {
  order: LandingOrder; now: number; stalled: boolean; busy: boolean; error: string
  pay: () => void; cancel: () => void; refresh: () => void; details?: ReactNode
}) {
  const reference = <p className="cc-reference">Order {orderNumber(order.id)}</p>
  const problem = error && <p role="alert">{error}</p>
  switch (landingOf(order.stage)) {
    case 'confirmed': return <Panel title="Order confirmed">
      {reference}
      <p>Amount {formatPrice(order.totalPaise / 100)}</p>
      <ConfirmationMailLine />
      {paidToCourier(order.deliveryPaise) && <p>{COURIER_NOTE}</p>}
      {details}
      <p><Link className="cc-link" to={'/account/orders/' + order.id}>View this order in your account</Link></p>
      <Link className="button button-primary" to="/shop-all#catalog">Continue shopping</Link>
    </Panel>
    case 'checking': return <Panel title="We are checking your payment">
      {reference}
      <p role="status">This usually takes a few seconds. Please do not pay again.</p>
      {order.afterClose && <p>{AFTER_CLOSE_LINE}</p>}
      {stalled && <><p>This is taking longer than usual.</p><button type="button" className="button button-primary" onClick={refresh}>Refresh</button></>}
    </Panel>
    case 'pending': {
      const left = timeLeft(order.heldUntil, now)
      return <Panel title="Payment not completed">
        {reference}
        <p><strong>Order not confirmed yet.</strong> {left ? `Your sweets are held for ${left}.` : 'Your hold is about to end.'}</p>
        {order.lastPayment === 'failed' && <p role="status">{PAYMENT_FAILED_LINE}</p>}
        {problem}
        <div className="cc-stack ks-pay-actions">
          <CancelFeeLine />
          <button type="button" className="button button-primary" disabled={busy} onClick={pay}>Pay now</button>
          <button type="button" className="cc-link" disabled={busy} onClick={cancel}>Remove this unpaid order</button>
        </div>
      </Panel>
    }
    case 'timed_out': return <Panel title="Time ran out and your sweets were released">
      {reference}
      <p>Order not confirmed. No payment was taken for it. You can order again.</p>
      <ShopAgain />
    </Panel>
    case 'cancelled': return <Panel title="Order cancelled">
      {reference}
      {order.money ? <OrderCancelInfo order={order} /> : <p>Order not confirmed. This order was cancelled.</p>}
      <ShopAgain />
    </Panel>
    case 'waiting': return <Panel title="Waiting for the delivery charge">
      {reference}
      <p>The shop will set your delivery charge and send you a payment link.</p>
      <Link className="cc-link" to={'/account/orders/' + order.id}>View this order in your account</Link>
    </Panel>
    default: return <Panel title="We could not read this order’s status">
      {reference}
      <p role="status">{order.status ? `The shop’s record says: ${orderLabel({ status: order.status })}.` : 'Please try again in a moment.'}</p>
      <button type="button" className="button button-primary" onClick={refresh}>Refresh</button>
      <Link className="cc-link" to="/account/orders">Your orders</Link>
    </Panel>
  }
}

type Failure = 'unavailable' | 'signin' | 'failed'

// The page itself: reads the order from the server, asks again every 3 s for up to a minute while the server is checking a
// payment, and shows the view for the stage it gets. Paying and cancelling only ask the server; the next read decides.
export function OrderLanding({ orderId, details, bagCleared }: { orderId: string; details?: (order: LandingOrder) => ReactNode; bagCleared?: () => void }) {
  const [order, setOrder] = useState<LandingOrder | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [stalled, setStalled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [read, setRead] = useState(0)
  const [now, setNow] = useState(Date.now())
  const startedAt = useRef(Date.now())

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    fetch('/api/v1/orders/' + encodeURIComponent(orderId), { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (controller.signal.aborted) return
      if (!response.ok) return setFailure(response.status === 401 ? 'signin' : response.status === 404 ? 'unavailable' : 'failed')
      const body = await response.json().catch(() => null)
      if (controller.signal.aborted) return
      if (!body?.data || typeof body.data.id !== 'string') return setFailure('failed')
      setFailure(null)
      setOrder(body.data)
      setNow(Date.now())
      const elapsed = Date.now() - startedAt.current
      setStalled(landingOf(body.data.stage) === 'checking' && !keepChecking(body.data.stage, elapsed))
      if (keepChecking(body.data.stage, elapsed)) timer = setTimeout(() => setRead(value => value + 1), POLL_EVERY_MS)
    }).catch(() => { if (!controller.signal.aborted) setFailure('failed') })
    return () => { controller.abort(); clearTimeout(timer) }
  }, [orderId, read])

  // The bag is emptied once, for a confirmed order, and only because the server said so.
  const cleared = useRef(false)
  useEffect(() => {
    if (!order || cleared.current || !clearsBag(order.stage)) return
    cleared.current = true
    forgetCode() // The link's code has been used.
    try { if (bagClearedOnce(localStorage, order.id)) { bagCleared?.(); window.dispatchEvent(new Event('sks-order-placed')) } } catch { /* storage blocked: the bag stays */ }
  }, [order, bagCleared])

  function again() { startedAt.current = Date.now(); setStalled(false); setRead(value => value + 1) }

  async function csrf() {
    const profile = await fetch('/api/v1/auth/checkout-profile', { cache: 'no-store' }).then(response => response.ok ? response.json() : null).catch(() => null)
    if (!profile?.data?.csrfToken) throw new ServerMessage('Sign in again to continue.')
    return profile.data.csrfToken as string
  }
  async function act(run: (csrfToken: string) => Promise<void>) {
    if (busy) return
    setBusy(true); setError('')
    try { await run(await csrf()) } catch (err) { setError(actionMessage(err)) }
    finally { setBusy(false); again() }
  }
  const pay = () => act(csrfToken => order ? openPayment({
    orderId: order.id, totalPaise: order.totalPaise, csrfToken, done: again,
    prefill: { contact: order.deliveryAddress?.contact ?? '', name: order.deliveryAddress?.recipient, email: order.deliveryAddress?.email },
  }) : Promise.resolve())
  const cancel = () => act(async csrfToken => { await readCheckout('/orders/' + encodeURIComponent(orderId) + '/cancel', { method: 'POST', headers: authWrite(csrfToken) }) })

  if (failure && !order) return <Panel title={failure === 'unavailable' ? 'This order is unavailable' : failure === 'signin' ? 'Sign in to see this order' : 'We could not check this order'}>
    {failure === 'signin' && <Link className="cc-link" to="/account?next=orders">Sign in with Google to view your orders</Link>}
    {failure === 'unavailable' && <Link className="cc-link" to="/account/orders">Your orders</Link>}
    {failure === 'failed' && <button type="button" className="button button-primary" onClick={again}>Try again</button>}
  </Panel>
  if (!order) return <Panel title="Checking your order"><p role="status">Reading your order from the shop’s server.</p></Panel>
  return <OrderLandingView order={order} now={now} stalled={stalled} busy={busy} error={error} pay={() => void pay()} cancel={() => void cancel()}
    refresh={again} details={details?.(order)} />
}
