// The quiet refresh of the admin's order list while a payment or a delivery charge is waited for, or an e-mail waits to go.
import type { ChargeStatus, OrderEmails } from '../pages/AdminCourierCharge'

type Charged = {
  reference: string; stage?: string; emails?: OrderEmails
  deliveryChargeStatus?: ChargeStatus; deliveryPaidAt?: string | null; deliveryLinkUrl?: string | null; deliveryChargePaise?: number | null
  mails?: { state: string }[]
  orderStatus?: string; paidAt?: string | null; paymentFailed?: object | null
}
const chargeWaits = (item: Charged) => item.deliveryChargeStatus === 'SENT' && item.stage !== 'cancelled'
const payWaits = (item: Charged) => item.orderStatus === 'Awaiting payment' && item.stage !== 'cancelled'

/** The waiting cards, each as it was when the read began: what it waits for, its payment link and its e-mails. */
export const waitingForCharge = (items: Charged[]) =>
  new Map(items.filter(item => chargeWaits(item) || payWaits(item) || item.mails?.some(mail => mail.state === 'waiting'))
    .map(item => [item.reference, { charge: chargeWaits(item), pay: payWaits(item), link: item.deliveryLinkUrl, mails: item.mails }]))

/** Only the payment, the charge and the emails, and only into a card that was waiting when the read began, where nothing was sent since:
 *  an answer can be older than a charge or an e-mail just sent here. */
export function mergeCharges<T extends Charged>(items: T[], fresh: Charged[], waiting: ReturnType<typeof waitingForCharge>): T[] {
  const answers = new Map(fresh.map(order => [order.reference, order]))
  return items.map(item => {
    const before = waiting.get(item.reference)
    const answer = before && answers.get(item.reference)
    if (!answer || (before.charge && before.link !== item.deliveryLinkUrl) || before.mails !== item.mails) return item
    const { deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise, emails, mails, orderStatus, stage, paidAt, paymentFailed } = answer
    return { ...item, ...(before.charge && { deliveryChargeStatus, deliveryPaidAt, deliveryLinkUrl, deliveryChargePaise }),
      ...(before.pay && { orderStatus, stage, paidAt, paymentFailed }), emails, ...(mails && { mails }) }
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
