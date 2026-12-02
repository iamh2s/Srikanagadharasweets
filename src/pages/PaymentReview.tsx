import { useEffect, useState } from 'react'
import { formatPrice } from '../data/storefront'
import { authWrite } from './PostgresCheckoutPayment'
import { readCheckout } from './TestPayment'

type Payment = { orderId: string; state: string; reviewReason: string | null; providerOrderId: string | null; reconcileChecks: number
  order: { totalPaise: number; paymentState: string } }

export default function PaymentReview({ csrfToken }: { csrfToken: string }) {
  const [payments, setPayments] = useState<Payment[] | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [checking, setChecking] = useState(false)
  const [notice, setNotice] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    readCheckout<Payment[]>('/admin/payment-review', { signal: controller.signal }).then(setPayments).catch(() => {
      if (!controller.signal.aborted) { console.error('Could not load payments for review.'); setLoadFailed(true) }
    })
    return () => controller.abort()
  }, [refresh])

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
  return <div className="cc-stack">
    <h3>Payments to review</h3>
    <button type="button" className="cc-link" disabled={checking} onClick={() => { setLoadFailed(false); setRefresh(value => value + 1) }}>Refresh queue</button>
    {payments === null && !loadFailed && <p role="status">Loading payments…</p>}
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
    {notice && <p role="status">{notice}</p>}
  </div>
}
