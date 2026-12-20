import { loadCheckout, readCheckout } from './TestPayment'
import { authWrite } from './PostgresCheckoutPayment'
import { ServerMessage } from '../data/serverMessage'

type Attempt = { orderId: string; providerOrderId: string | null; keyId: string; currency: string; amountPaise: number; status: string }
type PaymentResult = { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string }
type Window = { open(): void; on?: (event: string, handler: () => void) => void }

// Opens Razorpay's payment window for an unpaid order. Whatever happens in that window (paid, closed, failed) only calls `done`:
// the caller goes to the order page, which reads the real outcome from the server. A problem before the window opens throws.
export async function openPayment({ orderId, totalPaise, prefill, csrfToken, done }: {
  orderId: string; totalPaise: number; csrfToken: string; done: () => void
  prefill: { contact: string; name?: string; email?: string }
}) {
  const headers = authWrite(csrfToken)
  const attempt = await readCheckout<Attempt>('/payments/attempts', { method: 'POST', headers, body: JSON.stringify({ orderId }) })
  if (attempt.status === 'PAID') return done()
  if (attempt.status !== 'PENDING' || !attempt.providerOrderId || attempt.amountPaise !== totalPaise) {
    throw new ServerMessage('This order is unavailable for payment. Check its status.')
  }
  const Checkout = await loadCheckout()
  const options = {
    key: attempt.keyId, order_id: attempt.providerOrderId, amount: attempt.amountPaise, currency: attempt.currency,
    name: 'Kanagadhara Sweets', description: 'Sri Kanagadhara Sweets order', prefill,
    handler: async (result: PaymentResult) => {
      // Tell the server what the window returned, then look at its answer; a failed call is not a failed payment.
      await readCheckout('/payments/verify', { method: 'POST', headers, body: JSON.stringify({ ...result, orderId }) }).catch(() => undefined)
      done()
    },
    modal: { ondismiss: done },
  }
  const window: Window = new Checkout(options)
  window.on?.('payment.failed', done)
  window.open()
}
