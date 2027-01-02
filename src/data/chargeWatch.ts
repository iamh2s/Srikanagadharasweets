// The quiet refresh of the admin's order list while a delivery charge waits to be paid (owner, 31 Dec).
import type { ChargeStatus, OrderEmails } from '../pages/AdminCourierCharge'

type Charged = {
  reference: string; stage?: string; emails?: OrderEmails
  deliveryChargeStatus?: ChargeStatus; deliveryPaidAt?: string | null; deliveryLinkUrl?: string | null; deliveryChargePaise?: number | null
}

/** The waiting cards, each with its payment link. */
export const waitingForCharge = (items: Charged[]) =>
  new Map(items.filter(item => item.deliveryChargeStatus === 'SENT' && item.stage !== 'cancelled').map(item => [item.reference, item.deliveryLinkUrl]))

/** Only the charge and the emails, and only into a card that was waiting when the read began and still has that link:
 *  an answer can be older than a charge just sent here. */
export function mergeCharges<T extends Charged>(items: T[], fresh: Charged[], waiting: ReturnType<typeof waitingForCharge>): T[] {
  const answers = new Map(fresh.map(order => [order.reference, order]))
  return items.map(item => {
    const answer = waiting.has(item.reference) && waiting.get(item.reference) === item.deliveryLinkUrl && answers.get(item.reference)
    if (!answer) return item
    const { deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise, emails } = answer
    return { ...item, deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise, emails }
  })
}

/** Calls read at once and then every 20 seconds while the page is visible, and again when it comes back. Returns the stop.
 *  read answers with the HTTP status: a refused sign-in ends it. The server does not renew the sign-in for these reads. */
export function watchCharges(read: () => Promise<number>, page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> = document) {
  const tick = () => {
    if (page.visibilityState !== 'visible') return
    read().then(status => { if (status === 401 || status === 403) stop() }, () => { /* the next one tries again */ })
  }
  const timer = setInterval(tick, 20_000)
  page.addEventListener('visibilitychange', tick)
  function stop() {
    clearInterval(timer)
    page.removeEventListener('visibilitychange', tick)
  }
  tick()
  return stop
}
