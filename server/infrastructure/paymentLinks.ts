import { z } from 'zod'
import { requestRazorpay } from '../razorpayTest.js'

// Razorpay Payment Links (docs/delivery-quotes-spec.md §3, §4). Every answer is strict on the fields we rely on and ignores
// the rest; a malformed or partial answer throws, which every caller treats as "try again later", never as a review.
export const linkId = z.string().regex(/^plink_[A-Za-z0-9]{1,64}$/)
export const paymentId = z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/)
const linkPayment = z.object({ payment_id: paymentId, plink_id: linkId, status: z.string().max(24) })
export const providerLink = z.object({
  id: linkId, amount: z.number().int().positive(), amount_paid: z.number().int().min(0), currency: z.string().length(3),
  status: z.enum(['created', 'partially_paid', 'expired', 'cancelled', 'paid']), reference_id: z.string().min(1).max(40),
  short_url: z.string().max(255), expire_by: z.number().int().positive(),
  // Razorpay sends null until a payment reaches the link.
  payments: z.array(linkPayment).max(100).nullable(),
})
export type ProviderLink = z.infer<typeof providerLink>
export const linkedPayment = z.object({
  id: paymentId, order_id: z.string().regex(/^order_[A-Za-z0-9]{1,64}$/).nullish(), amount: z.number().int().positive(),
  currency: z.string().length(3), status: z.string().max(24), created_at: z.number().int().positive(),
})
export type LinkedPayment = z.infer<typeof linkedPayment>
// receipt is null on a refund made by hand in Razorpay (https://razorpay.com/docs/api/refunds/fetch-multiple-refund-payment.md).
const linkRefund = z.object({
  id: z.string().regex(/^rfnd_[A-Za-z0-9]{1,64}$/), payment_id: paymentId, amount: z.number().int().positive(), currency: z.string().length(3),
  receipt: z.string().nullish(), status: z.enum(['pending', 'processed', 'failed']),
})
const linkList = z.object({ payment_links: z.array(providerLink).max(20) })

// Only Razorpay's own short-link hosts are ever shown to a buyer or an admin (§3 step 3).
export const trustedShortUrl = (value: string) => {
  try {
    const url = new URL(value)
    // `host` carries any port, so only these two exact hosts on the default port pass.
    return url.protocol === 'https:' && (url.host === 'rzp.io' || url.host === 'razorpay.com') && !url.username && !url.password
  } catch {
    return false
  }
}

// The thrown error's status, when Razorpay answered at all; undefined for a timeout, a network error or a malformed body.
export const providerStatus = (error: unknown) => (error as { status?: unknown } | null)?.status as number | undefined
export const providerWords = (error: unknown) => (error as { words?: unknown } | null)?.words as string | undefined

// Razorpay refuses a link without a customer name (400 "customer name is a mandatory field").
export type LinkCustomer = { name: string, contact?: string, email?: string }
export type LinkRequest = { amountPaise: number, referenceId: string, expireBy: Date, orderId: string, version: number,
  description: string, customer: LinkCustomer }

// Each call has its own timeout (2 s by default, §4); `deadline` (Date.now() ms) caps it inside a webhook's budget.
export function paymentLinkClient(request: typeof fetch, keyId: string, keySecret: string, timeoutMs = 2000) {
  const call = (path: string, body?: object, deadline?: number, limitMs = timeoutMs, headers?: Record<string, string>) => {
    const left = deadline === undefined ? limitMs : Math.min(limitMs, deadline - Date.now())
    if (left < 50) return Promise.reject(new Error('Provider budget spent'))
    return requestRazorpay(request, keyId, keySecret, path, body, headers, left)
  }
  return {
    // notify false and no reminders: nothing reaches the buyer before transaction B commits (§3 steps 3, 5).
    // `limitMs` replaces the 2 s where a person waits for the new link.
    async create(link: LinkRequest, deadline?: number, limitMs?: number) {
      return providerLink.parse(await call('payment_links', {
        amount: link.amountPaise, currency: 'INR', accept_partial: false, reference_id: link.referenceId,
        expire_by: Math.floor(link.expireBy.getTime() / 1000), description: link.description,
        customer: link.customer, notify: { sms: false, email: false }, reminder_enable: false,
        notes: { order_id: link.orderId, version: String(link.version) },
      }, deadline, limitMs))
    },
    async fetch(id: string, deadline?: number) {
      return providerLink.parse(await call('payment_links/' + linkId.parse(id), undefined, deadline))
    },
    async byReference(referenceId: string, deadline?: number) {
      const links = linkList.parse(await call('payment_links?reference_id=' + encodeURIComponent(referenceId), undefined, deadline))
        .payment_links.filter(link => link.reference_id === referenceId)
      if (links.length > 1) throw new Error('More than one link carries this reference.')
      return links[0]
    },
    // https://razorpay.com/docs/api/payments/payment-links/fetch-all/ (the payment_id filter).
    async byPayment(id: string, deadline?: number) {
      const links = linkList.parse(await call('payment_links?payment_id=' + paymentId.parse(id), undefined, deadline)).payment_links
      if (links.length > 1) throw new Error('More than one link carries this payment.')
      return links[0]
    },
    async cancel(id: string, deadline?: number) {
      return providerLink.parse(await call('payment_links/' + linkId.parse(id) + '/cancel', {}, deadline))
    },
    async notify(id: string, medium: 'sms' | 'email') {
      await call('payment_links/' + linkId.parse(id) + '/notify_by/' + medium, {})
    },
    // shortcut: the payment's latest 100 refunds; a payment with more needs skip paging.
    async refunds(id: string, deadline?: number) {
      return z.object({ items: z.array(linkRefund) }).parse(await call('payments/' + paymentId.parse(id) + '/refunds?count=100', undefined, deadline)).items
    },
    // Razorpay takes the receipt as an idempotency key of the payment too, so neither key can send the money twice.
    async refund(id: string, amountPaise: number, receipt: string, deadline?: number) {
      return linkRefund.parse(await call('payments/' + paymentId.parse(id) + '/refund', { amount: amountPaise, receipt }, deadline, 8_000,
        { 'X-Refund-Idempotency': receipt }))
    },
    async payment(id: string, deadline?: number) {
      return linkedPayment.parse(await call('payments/' + paymentId.parse(id), undefined, deadline))
    },
  }
}
export type PaymentLinkClient = ReturnType<typeof paymentLinkClient>
