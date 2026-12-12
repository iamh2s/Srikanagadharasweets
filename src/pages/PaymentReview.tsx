import { useEffect, useRef, useState } from 'react'
import { formatPrice } from '../data/storefront'
import { authWrite } from './PostgresCheckoutPayment'
import { readCheckout } from './TestPayment'

type Payment = { orderId: string; state: string; reviewReason: string | null; providerOrderId: string | null; reconcileChecks: number
  order: { totalPaise: number; paymentState: string } }
// Extra captures (R16 §4, §9): refunded only by an admin, one press each.
export type CaptureToRefund = { providerPaymentId: string; orderId: string; reason: string; amountPaise: number; refundablePaise: number; recordedAt: string }
export type CaptureNotVerified = { providerPaymentId: string; orderId: string; amountPaise: number; recordedAt: string }
type Counts = { toRefund: number; notVerified: number }
type Review = { queue: Payment[]; toRefund: CaptureToRefund[]; notVerified: CaptureNotVerified[]; counts: Counts }

const reasons: Record<string, string> = {
  DUPLICATE_CAPTURE: 'Paid twice', QUOTE_SUPERSEDED: 'Paid on a replaced or closed link', MULTIPLE_CAPTURES: 'Several payments on one link',
}
const rupees = (paise: number) => formatPrice(paise / 100)
const orderNumber = (id: string) => id.slice(0, 8).toUpperCase()

async function loadReview(signal: AbortSignal): Promise<Review> {
  const response = await fetch('/api/v1/admin/payment-review', { cache: 'no-store', signal })
  const body = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(body?.data)) throw new Error(body?.error?.message ?? 'Payments could not be loaded.')
  return { queue: body.data, toRefund: body.toRefund ?? [], notVerified: body.notVerified ?? [],
    counts: { toRefund: body.counts?.toRefund ?? 0, notVerified: body.counts?.notVerified ?? 0 } }
}

/** Refunds what is left of one extra capture through the admin refund flow; the key is one per press, reused on a retry. */
export async function refundCapture(item: CaptureToRefund, key: string, csrfToken: string) {
  const response = await fetch('/api/v1/admin/refunds', {
    method: 'POST', headers: authWrite(csrfToken, { 'Idempotency-Key': key }),
    body: JSON.stringify({ orderId: item.orderId, providerPaymentId: item.providerPaymentId, amountPaise: item.refundablePaise, reason: 'DUPLICATE_CHARGE' }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error?.message ?? 'The refund could not be started. Try again.')
  return body?.data
}

export function CaptureGroups({ toRefund, notVerified, counts, busy, refund }: {
  toRefund: CaptureToRefund[]; notVerified: CaptureNotVerified[]; counts: Counts; busy: string | null; refund: (item: CaptureToRefund) => void
}) {
  return <>
    <section className="cc-stack" aria-labelledby="review-to-refund">
      <h4 id="review-to-refund">To refund ({counts.toRefund})</h4>
      {!toRefund.length && <p>Nothing to refund.</p>}
      {toRefund.map(item => <article className="cc-panel" key={item.providerPaymentId}>
        <p><b>{reasons[item.reason] ?? 'Extra payment'}</b> · {rupees(item.amountPaise)}</p>
        <p style={{ overflowWrap: 'anywhere' }}>Order {orderNumber(item.orderId)} · Razorpay payment {item.providerPaymentId}</p>
        <button type="button" className="cc-link" disabled={busy !== null} aria-busy={busy === item.providerPaymentId}
          onClick={() => refund(item)}>Refund {rupees(item.refundablePaise)}<span className="sr-only">: {item.providerPaymentId}</span></button>
      </article>)}
    </section>
    {notVerified.length > 0 && <section className="cc-stack" aria-labelledby="review-not-verified">
      <h4 id="review-not-verified">Not verified yet ({counts.notVerified})</h4>
      <p>The shop keeps checking these with Razorpay. On a quote order you can also press Check payment in Delivery quotes.</p>
      {notVerified.map(item => <article className="cc-panel" key={item.providerPaymentId}>
        <p>Order {orderNumber(item.orderId)} · {rupees(item.amountPaise)}</p>
        <p style={{ overflowWrap: 'anywhere' }}>Razorpay payment {item.providerPaymentId}</p>
      </article>)}
    </section>}
  </>
}

export default function PaymentReview({ csrfToken }: { csrfToken: string }) {
  const [review, setReview] = useState<Review | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [checking, setChecking] = useState(false)
  const [notice, setNotice] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)
  const [refunding, setRefunding] = useState<string | null>(null)
  // One Idempotency-Key per capture press, kept until that refund succeeds, so a retry after an error reuses it.
  const keys = useRef(new Map<string, string>())
  useEffect(() => {
    const controller = new AbortController()
    loadReview(controller.signal).then(setReview).catch(() => {
      if (!controller.signal.aborted) { console.error('Could not load payments for review.'); setLoadFailed(true) }
    })
    return () => controller.abort()
  }, [refresh])

  async function refund(item: CaptureToRefund) {
    if (refunding) return
    setRefunding(item.providerPaymentId)
    setNotice('')
    const key = keys.current.get(item.providerPaymentId) ?? crypto.randomUUID()
    keys.current.set(item.providerPaymentId, key)
    try {
      await refundCapture(item, key, csrfToken)
      keys.current.delete(item.providerPaymentId)
      setNotice(`Refund of ${rupees(item.refundablePaise)} started for payment ${item.providerPaymentId}.`)
      setRefresh(value => value + 1)
    } catch (err) { setNotice(err instanceof Error ? err.message : 'The refund could not be started. Try again.') }
    finally { setRefunding(null) }
  }

  async function reconcile(id: string) {
    if (checking) return
    setChecking(true)
    setNotice('')
    try {
      const { outcome } = await readCheckout<{ outcome: string }>(`/admin/payment-review/${id}/reconcile`, {
        method: 'POST', headers: authWrite(csrfToken),
      })
      setNotice(outcome === 'paid' ? 'Payment confirmed and stock updated.'
        : outcome === 'pending' ? 'Razorpay has no captured payment for this order.'
          : outcome === 'review' ? 'The capture needs manual review.' : 'The capture was already recorded.')
      setRefresh(value => value + 1)
    } catch (err) { console.error(err instanceof Error ? err.message : 'Could not check Razorpay.') }
    finally { setChecking(false) }
  }
  const payments = review?.queue ?? null
  return <div className="cc-stack">
    <h3>Payments to review</h3>
    <button type="button" className="cc-link" disabled={checking} onClick={() => { setLoadFailed(false); setRefresh(value => value + 1) }}>Refresh queue</button>
    {review === null && !loadFailed && <p role="status">Loading payments…</p>}
    {loadFailed && <p role="alert">Payments could not be loaded. Refresh the queue to try again.</p>}
    {review && <CaptureGroups toRefund={review.toRefund} notVerified={review.notVerified} counts={review.counts} busy={refunding}
      refund={item => void refund(item)} />}
    {payments?.length === 0 && <p>No unresolved test payments.</p>}
    {payments?.map(payment => <article className="cc-panel" key={payment.orderId}>
      <p>{formatPrice(payment.order.totalPaise / 100)} · {payment.order.paymentState === 'UNPAID' ? payment.state : payment.order.paymentState}</p>
      <p style={{ overflowWrap: 'anywhere' }}>{payment.orderId}</p>
      {payment.reconcileChecks > 0 && <p>Scheduled checks {payment.reconcileChecks}</p>}
      {payment.reviewReason && <p>{payment.reviewReason.replace(/_/g, ' ').toLowerCase()}</p>}
      {payment.providerOrderId
        ? <button type="button" className="cc-link" disabled={checking} onClick={() => void reconcile(payment.orderId)}>Check Razorpay</button>
        : <p>Waiting for a provider order ID.</p>}
    </article>)}
    <p role="status">{notice}</p>
  </div>
}
