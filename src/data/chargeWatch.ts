// The quiet refresh of the admin's order list while a delivery charge waits to be paid (owner, 31 Dec).
import type { ChargeStatus, OrderEmails } from '../pages/AdminCourierCharge'

type Charged = {
  reference: string; stage?: string; emails?: OrderEmails
  deliveryChargeStatus?: ChargeStatus; deliveryPaidAt?: string | null; deliveryLinkUrl?: string | null; deliveryChargePaise?: number | null
}

export const waitingForCharge = (items: Charged[]) =>
  new Set(items.filter(item => item.deliveryChargeStatus === 'SENT' && item.stage !== 'cancelled').map(item => item.reference))

/** Only the charge and the emails, and only into the cards that were waiting when the read began: an answer can be older than what was just done here. */
export function mergeCharges<T extends Charged>(items: T[], fresh: Charged[], waiting: Set<string>): T[] {
  const answers = new Map(fresh.map(order => [order.reference, order]))
  return items.map(item => {
    const answer = waiting.has(item.reference) && answers.get(item.reference)
    if (!answer) return item
    const { deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise, emails } = answer
    return { ...item, deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise, emails }
  })
}

// A read renews the admin's 15-minute sign-in (until the server honours X-SKS-Quiet), so an untouched page stops reading.
const IDLE_MS = 10 * 60_000

/** Calls read every 20 seconds while the page is visible and in use, and at once when it comes back. Returns the stop. */
export function watchCharges(read: () => void, page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> = document) {
  let used = Date.now()
  const touch = () => { used = Date.now() }
  const tick = () => { if (page.visibilityState === 'visible' && Date.now() - used < IDLE_MS) read() }
  const back = () => { if (page.visibilityState === 'visible') { touch(); read() } }
  const timer = setInterval(tick, 20_000)
  const listeners = [['visibilitychange', back], ['pointerdown', touch], ['keydown', touch]] as const
  for (const [name, listener] of listeners) page.addEventListener(name, listener)
  return () => {
    clearInterval(timer)
    for (const [name, listener] of listeners) page.removeEventListener(name, listener)
  }
}
