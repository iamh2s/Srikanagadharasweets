import { customerStageLabels, type OrderStage } from '../../shared/orderStages'

// What the order page and the account show for an order. The stage is the server's alone (contract C): a callback from the
// payment window, a URL or anything kept in the browser is only a hint to look again, never a reason to say "confirmed".

export type Landing = 'confirmed' | 'checking' | 'pending' | 'timed_out' | 'cancelled' | 'waiting' | 'unknown'
const landings: Record<OrderStage, Landing> = {
  delivered: 'confirmed', sent: 'confirmed', confirmed: 'confirmed', review: 'checking', processing: 'checking',
  cancelled: 'cancelled', timed_out: 'timed_out', awaiting_quote: 'waiting', pending: 'pending',
}
// A stage this build does not know (an older server, a typo) is 'unknown': never confirmed.
export const landingOf = (stage: unknown): Landing => (typeof stage === 'string' && Object.prototype.hasOwnProperty.call(landings, stage) ? landings[stage as OrderStage] : 'unknown')

// The bag empties for a confirmed order only.
export const clearsBag = (stage: unknown) => landingOf(stage) === 'confirmed'

// While the server is checking a payment the page asks again at most every 3 s, for 60 s (spec M3); then it offers Refresh.
export const POLL_EVERY_MS = 3000
export const POLL_FOR_MS = 60000
export const keepChecking = (stage: unknown, elapsedMs: number) => landingOf(stage) === 'checking' && elapsedMs < POLL_FOR_MS

export const PAYMENT_FAILED_LINE = 'Your payment did not go through. If your bank shows a debit, contact the shop with this reference.'
export const AFTER_CLOSE_LINE = 'This payment arrived after the order closed. The shop will refund it.'

// "12 min 30 s" until the hold ends; null once it has passed or when the time is missing.
export function timeLeft(until: string | undefined, now: number) {
  const seconds = Math.floor((Date.parse(until ?? '') - now) / 1000)
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`
}

// The bag is emptied once per confirmed order: a later visit to the same page must not empty a new bag. Storage that cannot be
// used answers false, so a bag is never emptied twice.
export function bagClearedOnce(storage: Pick<Storage, 'getItem' | 'setItem'>, orderId: string) {
  const key = 'ks-bag-cleared:' + orderId
  try {
    if (storage.getItem(key)) return false
    storage.setItem(key, '1')
    return true
  } catch { return false }
}

// The customer's label for an order: the stage's, else (an older server without a stage) the status text as before.
export const orderLabel = (order: { stage?: unknown; status: string }) =>
  landingOf(order.stage) !== 'unknown' ? customerStageLabels[order.stage as OrderStage] : order.status.replace(/_/g, ' ').toLowerCase()

// GET /api/v1/checkout/status answers { data: { open } }. Anything else, a missing route included, is closed.
export const checkoutIsOpen = (body: unknown) => (body as { data?: { open?: unknown } } | null | undefined)?.data?.open === true

// The old demo order pages: a confirmation link opens the order page, the order-status and track-an-order pages open the account's
// orders (guest look-ups are dropped on purpose: every real order belongs to an account). null for any other page.
export function oldOrderPageTarget(pathname: string) {
  const path = pathname.replace(/\/+$/, '')
  const confirmation = /^\/orders\/([^/]+)\/confirmation$/.exec(path)
  if (confirmation) return /^[a-f0-9-]{36}$/i.test(confirmation[1]) ? '/payment/status?order=' + confirmation[1] : '/account/orders'
  return path === '/order-status' || path === '/track-order' ? '/account/orders' : null
}
